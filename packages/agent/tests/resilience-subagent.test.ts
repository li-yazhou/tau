import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  isDefaultRetryableError,
  RetryingProvider,
  type LLMProvider,
  type LLMStreamEvent,
  type LLMStreamParams,
  type Message,
} from "@tau/ai";
import {
  canonicalizeToolArgs,
  defineTool,
  DoomLoopDetector,
  executeToolSafely,
  TauAgent,
} from "@tau/core";
import {
  bashTool,
  createGrepTool,
  createSubagentTool,
  externalizeLargeOutput,
  globTool,
  grepTool,
  readTool,
  writeTool,
} from "@tau/agent";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Read-only retrieval (glob, grep) and output externalization", () => {
  it("glob finds matching files, ignores .git/node_modules/.env, and blocks traversal", async () => {
    const cwd = makeTempDir("tau-glob-");
    mkdirSync(join(cwd, "src", "nested"), { recursive: true });
    mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(cwd, ".git"), { recursive: true });

    writeFileSync(join(cwd, "src", "alpha.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(cwd, "src", "nested", "beta.ts"), "export const b = 2;\n", "utf8");
    writeFileSync(join(cwd, "README.md"), "# readme\n", "utf8");
    writeFileSync(join(cwd, ".env"), "SECRET=123\n", "utf8");
    writeFileSync(join(cwd, "node_modules", "pkg", "dep.ts"), "export const dep = 1;\n", "utf8");
    writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    const signal = new AbortController().signal;
    const tsRes = await executeToolSafely(globTool, { pattern: "**/*.ts" }, { cwd, signal });
    expect(tsRes.isError).toBeFalsy();
    expect(tsRes.content).toContain("src/alpha.ts");
    expect(tsRes.content).toContain("src/nested/beta.ts");
    expect(tsRes.content).not.toContain("node_modules");

    const allRes = await executeToolSafely(globTool, { pattern: "**/*" }, { cwd, signal });
    expect(allRes.content).not.toContain(".env");
    expect(allRes.content).not.toContain(".git/HEAD");

    const escapeRes = await executeToolSafely(
      globTool,
      { pattern: "*", path: "../../" },
      { cwd, signal }
    );
    expect(escapeRes.isError).toBe(true);
    expect(escapeRes.content).toContain("escapes workspace root");
  });

  it("glob and grep respect nested .gitignore rules, !negation, and .git/info/exclude", async () => {
    const cwd = makeTempDir("tau-gitignore-");
    mkdirSync(join(cwd, ".git", "info"), { recursive: true });
    mkdirSync(join(cwd, "generated", "deep"), { recursive: true });
    mkdirSync(join(cwd, "packages", "sub"), { recursive: true });
    mkdirSync(join(cwd, ".tau", "attachments"), { recursive: true });
    mkdirSync(join(cwd, ".tau", "backups"), { recursive: true });

    // Root .gitignore + .git/info/exclude
    writeFileSync(
      join(cwd, ".gitignore"),
      ["generated/", "*.log", "!important.log"].join("\n") + "\n",
      "utf8"
    );
    writeFileSync(join(cwd, ".git", "info", "exclude"), "local-only.txt\n", "utf8");

    // Nested subdirectory .gitignore with local negation
    writeFileSync(
      join(cwd, "packages", "sub", ".gitignore"),
      ["*.tmp", "!keep.tmp"].join("\n") + "\n",
      "utf8"
    );

    writeFileSync(join(cwd, "keep.ts"), "const FINDME = 'root-keep';\n", "utf8");
    writeFileSync(join(cwd, "debug.log"), "const FINDME = 'ignored-log';\n", "utf8");
    writeFileSync(join(cwd, "important.log"), "const FINDME = 'unignored-log';\n", "utf8");
    writeFileSync(join(cwd, "local-only.txt"), "const FINDME = 'git-info-excluded';\n", "utf8");
    writeFileSync(join(cwd, "generated", "deep", "gen.ts"), "const FINDME = 'gen-dir';\n", "utf8");
    writeFileSync(join(cwd, "packages", "sub", "drop.tmp"), "const FINDME = 'sub-drop';\n", "utf8");
    writeFileSync(join(cwd, "packages", "sub", "keep.tmp"), "const FINDME = 'sub-keep';\n", "utf8");
    writeFileSync(join(cwd, "packages", "sub", "index.ts"), "const FINDME = 'sub-index';\n", "utf8");
    writeFileSync(join(cwd, ".tau", "attachments", "cached.png"), "FINDME", "utf8");
    writeFileSync(join(cwd, ".tau", "backups", "snap.txt"), "FINDME", "utf8");

    const signal = new AbortController().signal;
    const globAll = await executeToolSafely(globTool, { pattern: "**/*" }, { cwd, signal });
    expect(globAll.isError).toBeFalsy();
    expect(globAll.content).toContain("keep.ts");
    expect(globAll.content).toContain("important.log");
    expect(globAll.content).toContain("packages/sub/keep.tmp");
    expect(globAll.content).toContain("packages/sub/index.ts");
    expect(globAll.content).not.toContain("debug.log");
    expect(globAll.content).not.toContain("local-only.txt");
    expect(globAll.content).not.toContain("generated/deep/gen.ts");
    expect(globAll.content).not.toContain("packages/sub/drop.tmp");
    expect(globAll.content).not.toContain(".tau/attachments/cached.png");
    expect(globAll.content).not.toContain(".tau/backups/snap.txt");

    // Explicit subdirectory targeting into an ignored folder still works
    const explicitIgnored = await executeToolSafely(
      globTool,
      { pattern: "**/*.ts", path: "generated" },
      { cwd, signal }
    );
    expect(explicitIgnored.content).toContain("generated/deep/gen.ts");

    // Both default grep and pure-Node grep honor the exact same nested .gitignore rules
    const nodeGrep = createGrepTool({ forceNodeFallback: true });
    for (const tool of [grepTool, nodeGrep]) {
      const res = await executeToolSafely(tool, { pattern: "FINDME" }, { cwd, signal });
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("keep.ts:1:");
      expect(res.content).toContain("important.log:1:");
      expect(res.content).toContain("packages/sub/keep.tmp:1:");
      expect(res.content).toContain("packages/sub/index.ts:1:");
      expect(res.content).not.toContain("debug.log");
      expect(res.content).not.toContain("local-only.txt");
      expect(res.content).not.toContain("generated/deep/gen.ts");
      expect(res.content).not.toContain("packages/sub/drop.tmp");
      expect(res.content).not.toContain(".tau/attachments/cached.png");
      expect(res.content).not.toContain(".tau/backups/snap.txt");
    }
  });

  it("grep searches via default engine and pure-Node fallback, skipping secrets and binaries", async () => {
    const cwd = makeTempDir("tau-grep-");
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "app.ts"), "const greeting = 'HelloTau';\nconst count = 42;\n", "utf8");
    writeFileSync(join(cwd, "src", "notes.md"), "hellotau in lowercase\n", "utf8");
    writeFileSync(join(cwd, ".env"), "API_KEY=HelloTauSecret\n", "utf8");
    writeFileSync(join(cwd, "src", "bin.dat"), Buffer.from([0x00, 0x48, 0x65, 0x6c, 0x6c, 0x6f]));

    const signal = new AbortController().signal;
    const nodeGrep = createGrepTool({ forceNodeFallback: true });

    for (const tool of [grepTool, nodeGrep]) {
      const res = await executeToolSafely(
        tool,
        { pattern: "HelloTau", caseSensitive: false },
        { cwd, signal }
      );
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("src/app.ts:1:");
      expect(res.content).toContain("src/notes.md:1:");
      expect(res.content).not.toContain(".env");
      expect(res.content).not.toContain("bin.dat");

      const globbed = await executeToolSafely(
        tool,
        { pattern: "HelloTau", caseSensitive: false, glob: "*.ts" },
        { cwd, signal }
      );
      expect(globbed.content).toContain("src/app.ts:1:");
      expect(globbed.content).not.toContain("src/notes.md");

      const badRegex = await executeToolSafely(
        tool,
        { pattern: "[unclosed" },
        { cwd, signal }
      );
      expect(badRegex.isError).toBe(true);
      expect(badRegex.content).toContain("Invalid regex");
    }
  });

  it("glob and grep skip .tau runtime artifacts by default but allow explicit path targeting", async () => {
    const cwd = makeTempDir("tau-runtime-filter-");
    mkdirSync(join(cwd, "src"), { recursive: true });
    mkdirSync(join(cwd, ".tau", "outputs"), { recursive: true });
    mkdirSync(join(cwd, ".tau", "sessions"), { recursive: true });
    mkdirSync(join(cwd, ".tau", "acp-sessions"), { recursive: true });
    mkdirSync(join(cwd, ".tau", "skills", "demo"), { recursive: true });

    writeFileSync(join(cwd, "src", "main.ts"), "const marker = 'UNIQUE_TOKEN_42';\n", "utf8");
    writeFileSync(join(cwd, ".tau", "memory.md"), "- remembers UNIQUE_TOKEN_42\n", "utf8");
    writeFileSync(join(cwd, ".tau", "skills", "demo", "SKILL.md"), "UNIQUE_TOKEN_42 skill\n", "utf8");
    writeFileSync(join(cwd, ".tau", "session.jsonl"), "{\"msg\":\"UNIQUE_TOKEN_42\"}\n", "utf8");
    writeFileSync(join(cwd, ".tau", "traces.jsonl"), "{\"trace\":\"UNIQUE_TOKEN_42\"}\n", "utf8");
    writeFileSync(join(cwd, ".tau", "outputs", "2026-bash-abc.txt"), "UNIQUE_TOKEN_42 output\n", "utf8");
    writeFileSync(join(cwd, ".tau", "sessions", "s1.jsonl"), "UNIQUE_TOKEN_42 session\n", "utf8");
    writeFileSync(join(cwd, ".tau", "acp-sessions", "a1.jsonl"), "UNIQUE_TOKEN_42 acp\n", "utf8");

    const signal = new AbortController().signal;
    const nodeGrep = createGrepTool({ forceNodeFallback: true });

    const globAll = await executeToolSafely(globTool, { pattern: "**/*" }, { cwd, signal });
    expect(globAll.content).toContain("src/main.ts");
    expect(globAll.content).toContain(".tau/memory.md");
    expect(globAll.content).toContain(".tau/skills/demo/SKILL.md");
    expect(globAll.content).not.toContain(".tau/outputs/");
    expect(globAll.content).not.toContain(".tau/session.jsonl");
    expect(globAll.content).not.toContain(".tau/traces.jsonl");
    expect(globAll.content).not.toContain(".tau/sessions/");
    expect(globAll.content).not.toContain(".tau/acp-sessions/");

    const globExplicit = await executeToolSafely(
      globTool,
      { pattern: "*.txt", path: ".tau/outputs" },
      { cwd, signal }
    );
    expect(globExplicit.content).toContain(".tau/outputs/2026-bash-abc.txt");

    for (const tool of [grepTool, nodeGrep]) {
      const repoRes = await executeToolSafely(tool, { pattern: "UNIQUE_TOKEN_42" }, { cwd, signal });
      expect(repoRes.content).toContain("src/main.ts:1:");
      expect(repoRes.content).toContain(".tau/memory.md:1:");
      expect(repoRes.content).toContain(".tau/skills/demo/SKILL.md:1:");
      expect(repoRes.content).not.toContain(".tau/outputs/");
      expect(repoRes.content).not.toContain(".tau/session.jsonl");
      expect(repoRes.content).not.toContain(".tau/traces.jsonl");
      expect(repoRes.content).not.toContain(".tau/sessions/");
      expect(repoRes.content).not.toContain(".tau/acp-sessions/");

      const explicitRes = await executeToolSafely(
        tool,
        { pattern: "UNIQUE_TOKEN_42", path: ".tau/outputs/2026-bash-abc.txt" },
        { cwd, signal }
      );
      expect(explicitRes.content).toContain(".tau/outputs/2026-bash-abc.txt:1:");
    }
  });

  it("read truncates oversized single lines (e.g. minified files) to protect context budget", async () => {
    const cwd = makeTempDir("tau-read-longline-");
    const longLine = "a".repeat(64 * 1024);
    writeFileSync(join(cwd, "bundle.min.js"), `${longLine}\nsecond line\n`, "utf8");

    const res = await executeToolSafely(
      readTool,
      { path: "bundle.min.js", offset: 1, limit: 5 },
      { cwd, signal: new AbortController().signal }
    );
    expect(res.isError).toBeFalsy();
    expect(Buffer.byteLength(res.content, "utf8")).toBeLessThan(32 * 1024);
    expect(res.content).toContain("[line truncated: 65536 chars total]");
    expect(res.content).toContain("2 | second line");
  });

  it("externalizes oversized tool output to .tau/outputs/ and keeps full content readable", async () => {
    const cwd = makeTempDir("tau-out-");
    const small = await externalizeLargeOutput({
      cwd,
      toolName: "demo",
      content: "short output",
      maxBytes: 1024,
    });
    expect(small.externalized).toBe(false);
    expect(small.content).toBe("short output");

    const bigLines = Array.from({ length: 400 }, (_, i) => `LINE_${String(i + 1).padStart(4, "0")}_PAYLOAD_DATA`).join("\n");
    const stored = await externalizeLargeOutput({
      cwd,
      toolName: "demo",
      content: bigLines,
      maxBytes: 1024,
    });
    expect(stored.externalized).toBe(true);
    expect(stored.filePath).toMatch(/^\.tau\/outputs\/.*-demo-.*\.txt$/);
    expect(stored.content).toContain("LINE_0001_PAYLOAD_DATA");
    expect(stored.content).toContain("LINE_0400_PAYLOAD_DATA");
    expect(stored.content).toContain("Output externalized:");

    // Verify full file exists on disk and is readable via readTool
    const onDisk = readFileSync(join(cwd, stored.filePath!), "utf8");
    expect(onDisk).toBe(bigLines);
    const readRes = await executeToolSafely(
      readTool,
      { path: stored.filePath!, offset: 200, limit: 3 },
      { cwd, signal: new AbortController().signal }
    );
    expect(readRes.isError).toBeFalsy();
    expect(readRes.content).toContain("200 | LINE_0200_PAYLOAD_DATA");

    // Verify bashTool automatically externalizes >32KB output
    const bashRes = await executeToolSafely(
      bashTool,
      { command: "node -e 'for (let i = 1; i <= 1200; i++) console.log(\"BASH_ROW_\" + i + \"_\" + \"x\".repeat(35))'" },
      { cwd, signal: new AbortController().signal }
    );
    expect(bashRes.isError).toBe(false);
    expect(bashRes.details?.["externalized"]).toBe(true);
    expect(typeof bashRes.details?.["outputFile"]).toBe("string");
    expect(bashRes.content).toContain("BASH_ROW_1_");
    expect(bashRes.content).toContain("BASH_ROW_1200_");
  });
});

describe("RetryingProvider exponential backoff and abort handling", () => {
  it("retries transient 429/503 errors with backoff and never retries 401 or post-delta failures", async () => {
    expect(isDefaultRetryableError(new Error("OpenAI API error (429): rate limit"))).toBe(true);
    expect(isDefaultRetryableError(new Error("OpenAI API error (503): service unavailable"))).toBe(true);
    expect(isDefaultRetryableError(new Error("fetch failed: ECONNRESET"))).toBe(true);
    expect(isDefaultRetryableError(new Error("OpenAI API error (401): invalid api key"))).toBe(false);
    expect(isDefaultRetryableError(new Error("OpenAI API error (400): bad request"))).toBe(false);

    let calls = 0;
    const retries: number[] = [];
    const flaky: LLMProvider = {
      name: "flaky",
      async *stream(): AsyncGenerator<LLMStreamEvent, void, void> {
        calls++;
        if (calls === 1) {
          yield { type: "error", error: new Error("OpenAI API error (429): too many requests") };
          return;
        }
        if (calls === 2) {
          yield { type: "error", error: new Error("OpenAI API error (503): overloaded") };
          return;
        }
        yield { type: "text_delta", delta: "recovered!" };
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock",
            timestamp: Date.now(),
            content: [{ type: "text", text: "recovered!" }],
          },
        };
      },
    };

    const provider = new RetryingProvider(flaky, {
      maxRetries: 3,
      baseDelayMs: 15,
      maxDelayMs: 100,
      jitterRatio: 0,
      onRetry: (info) => retries.push(info.delayMs),
    });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "mock",
      systemPrompt: "",
      messages: [],
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(calls).toBe(3);
    expect(retries).toEqual([15, 30]);
    expect(events.some((e) => e.type === "text_delta" && e.delta === "recovered!")).toBe(true);

    // Mid-stream error after delta emitted must NOT retry
    let midCalls = 0;
    const midFail: LLMProvider = {
      name: "mid-fail",
      async *stream(): AsyncGenerator<LLMStreamEvent, void, void> {
        midCalls++;
        yield { type: "text_delta", delta: "partial" };
        yield { type: "error", error: new Error("OpenAI API error (503): dropped") };
      },
    };
    const midRetrier = new RetryingProvider(midFail, { maxRetries: 3, baseDelayMs: 5, jitterRatio: 0 });
    const midEvents: LLMStreamEvent[] = [];
    for await (const ev of midRetrier.stream({
      model: "mock",
      systemPrompt: "",
      messages: [],
      tools: [],
      signal: new AbortController().signal,
    })) {
      midEvents.push(ev);
    }
    expect(midCalls).toBe(1);
    expect(midEvents.at(-1)?.type).toBe("error");
  });

  it("cancels retry sleep immediately when AbortSignal fires", async () => {
    const always503: LLMProvider = {
      name: "always-503",
      async *stream(): AsyncGenerator<LLMStreamEvent, void, void> {
        yield { type: "error", error: new Error("OpenAI API error (503): unavailable") };
      },
    };
    const retrier = new RetryingProvider(always503, {
      maxRetries: 3,
      baseDelayMs: 5000,
      jitterRatio: 0,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);

    const start = Date.now();
    for await (const _ev of retrier.stream({
      model: "mock",
      systemPrompt: "",
      messages: [],
      tools: [],
      signal: ac.signal,
    })) {
      // consume
    }
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("Doom-Loop circuit breaker & read-only concurrent batch scheduling", () => {
  it("warns on consecutive identical failures and halts the loop via doom_loop reason", async () => {
    expect(canonicalizeToolArgs({ b: 2, a: 1 })).toBe(canonicalizeToolArgs({ a: 1, b: 2 }));

    const detector = new DoomLoopDetector({ warnThreshold: 2, haltThreshold: 3 });
    expect(detector.observe({ toolName: "x", input: { k: 1 }, isError: true }).action).toBe("ok");
    expect(detector.observe({ toolName: "x", input: { k: 1 }, isError: true }).action).toBe("warn");
    expect(detector.observe({ toolName: "x", input: { k: 1 }, isError: true }).action).toBe("halt");

    const failingReadTool = defineTool({
      name: "always_fail_read",
      description: "Always fails",
      readOnly: true,
      parameters: z.object({ id: z.string() }),
      execute: async () => ({ content: "boom", isError: true }),
    });

    const seenMessagesPerTurn: Message[][] = [];
    const provider: LLMProvider = {
      name: "doom-loop-mock",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        seenMessagesPerTurn.push(params.messages.map((m) => ({ ...m })));
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock",
            timestamp: Date.now(),
            content: [
              {
                type: "tool_use",
                id: `fail_${seenMessagesPerTurn.length}`,
                name: "always_fail_read",
                input: { id: "same" },
              },
            ],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "mock",
      tools: [failingReadTool],
      maxTurns: 15,
      doomLoop: { warnThreshold: 3, haltThreshold: 5 },
      systemPrompt: "test",
    });

    let endReason: string | undefined;
    for await (const ev of agent.run("loop forever")) {
      if (ev.type === "turn_end") {
        endReason = ev.reason;
      }
    }

    expect(endReason).toBe("doom_loop");
    expect(seenMessagesPerTurn).toHaveLength(5);

    // After turn 3, turn 4's input messages must include the corrective DOOM-LOOP WARNING
    const turn4UserMsg = seenMessagesPerTurn[3]?.at(-1);
    const hasWarning = turn4UserMsg?.content.some(
      (b) => b.type === "text" && b.text.includes("DOOM-LOOP WARNING")
    );
    expect(hasWarning).toBe(true);
  });

  it("executes adjacent readOnly tools concurrently, respects write barriers, and preserves tool_result order", async () => {
    const timeline: string[] = [];

    const delayTool = (name: string, delayMs: number, readOnly: boolean) =>
      defineTool({
        name,
        description: name,
        readOnly,
        parameters: z.object({ tag: z.string() }),
        async execute(args) {
          timeline.push(`start:${args.tag}`);
          await new Promise((r) => setTimeout(r, delayMs));
          timeline.push(`end:${args.tag}`);
          return { content: `result:${args.tag}` };
        },
      });

    const readSlow = delayTool("read_slow", 120, true);
    const readFast = delayTool("read_fast", 25, true);
    const mutateBarrier = delayTool("mutate_barrier", 20, false);
    const readAfter = delayTool("read_after", 10, true);

    let turn = 0;
    const provider: LLMProvider = {
      name: "batch-mock",
      async *stream(): AsyncGenerator<LLMStreamEvent, void, void> {
        turn++;
        if (turn === 1) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock",
              timestamp: Date.now(),
              content: [
                { type: "tool_use", id: "id_A", name: "read_slow", input: { tag: "A" } },
                { type: "tool_use", id: "id_B", name: "read_fast", input: { tag: "B" } },
                { type: "tool_use", id: "id_C", name: "mutate_barrier", input: { tag: "C" } },
                { type: "tool_use", id: "id_D", name: "read_after", input: { tag: "D" } },
              ],
            },
          };
          return;
        }
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock",
            timestamp: Date.now(),
            content: [{ type: "text", text: "all done" }],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "mock",
      tools: [readSlow, readFast, mutateBarrier, readAfter],
      security: {
        onApproval: async () => "allow_once" as const,
      },
      systemPrompt: "test",
    });

    for await (const _ev of agent.run("run mixed batch")) {
      // consume
    }

    // Concurrency check: A and B both started before B ended, and B ended before A ended
    expect(timeline.indexOf("start:A")).toBeLessThan(timeline.indexOf("end:B"));
    expect(timeline.indexOf("start:B")).toBeLessThan(timeline.indexOf("end:A"));
    expect(timeline.indexOf("end:B")).toBeLessThan(timeline.indexOf("end:A"));

    // Write barrier check: C started strictly after both A and B finished; D started after C finished
    expect(timeline.indexOf("start:C")).toBeGreaterThan(timeline.indexOf("end:A"));
    expect(timeline.indexOf("start:C")).toBeGreaterThan(timeline.indexOf("end:B"));
    expect(timeline.indexOf("start:D")).toBeGreaterThan(timeline.indexOf("end:C"));

    // Ordering invariant: tool_result blocks strictly match [id_A, id_B, id_C, id_D]
    const toolResultMsg = agent.getMessages().find(
      (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result")
    );
    const resultIds = toolResultMsg?.content
      .filter((b): b is Extract<typeof b, { type: "tool_result" }> => b.type === "tool_result")
      .map((b) => b.toolUseId);
    expect(resultIds).toEqual(["id_A", "id_B", "id_C", "id_D"]);
  });
});

describe("delegate_explore read-only subagent", () => {
  it("isolates context, strips non-readonly/recursive tools, streams progress, and cascades AbortSignal", async () => {
    const cwd = makeTempDir("tau-subagent-");
    writeFileSync(join(cwd, "target.ts"), "export const MAGIC_TOKEN = 777;\n", "utf8");

    const seenToolNames: string[][] = [];
    let subTurn = 0;
    const mockProvider: LLMProvider = {
      name: "subagent-mock",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        seenToolNames.push(params.tools.map((t) => t.name));
        subTurn++;
        if (subTurn === 1) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock",
              timestamp: Date.now(),
              content: [
                {
                  type: "tool_use",
                  id: "sub_grep_1",
                  name: "grep",
                  input: { pattern: "MAGIC_TOKEN" },
                },
              ],
            },
          };
          return;
        }
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock",
            timestamp: Date.now(),
            content: [{ type: "text", text: "Found MAGIC_TOKEN = 777 in target.ts:1" }],
          },
        };
      },
    };

    const recursiveSelfStub = defineTool({
      name: "delegate_explore",
      description: "stub",
      readOnly: true,
      parameters: z.object({}),
      execute: async () => ({ content: "should never be exposed" }),
    });

    const exploreTool = createSubagentTool({
      provider: mockProvider,
      model: "mock",
      // Intentionally pass writeTool and recursive stub to verify defense-in-depth filtering
      readonlyTools: [readTool, globTool, grepTool, writeTool, recursiveSelfStub],
    });
    expect(exploreTool.readOnly).toBe(true);

    const progressChunks: string[] = [];
    const res = await executeToolSafely(
      exploreTool,
      { task: "Locate MAGIC_TOKEN" },
      {
        cwd,
        signal: new AbortController().signal,
        onProgress: (chunk) => progressChunks.push(chunk),
      }
    );

    expect(res.isError).toBe(false);
    expect(res.content).toContain("Found MAGIC_TOKEN = 777 in target.ts:1");
    expect(seenToolNames[0]).toEqual(["read", "glob", "grep"]);
    expect(progressChunks.join("")).toContain("[explore] grep");

    // Verify parent AbortSignal cascades into subagent immediately
    const hangingProvider: LLMProvider = {
      name: "hanging-mock",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 5000);
          params.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
        });
      },
    };

    const abortExplore = createSubagentTool({
      provider: hangingProvider,
      model: "mock",
      readonlyTools: [readTool],
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);

    const start = Date.now();
    const abortedRes = await executeToolSafely(
      abortExplore,
      { task: "Will be aborted" },
      { cwd, signal: ac.signal }
    );
    expect(Date.now() - start).toBeLessThan(1000);
    expect(abortedRes.isError).toBe(true);
    expect(abortedRes.content).toContain("aborted");
  });
});
