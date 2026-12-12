import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ContentBlock, TokenUsage } from "@tau/ai";
import { ReplayProvider, TAU_VERSION } from "@tau/core";
import { createBashTool, LocalExecutor, readTool, writeTool } from "@tau/agent";
import {
  composePipePrompt,
  createCliProgram,
  readPipedStdin,
  resolveTauRepoRoot,
  resolveWebDistDir,
  runPipePrompt,
  type EvalCommandOptions,
  type InteractiveCliOptions,
  type PipeRunOptions,
  type PipeRunResult,
  type StartTauHttpServerOptions,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assistantTurn(
  content: ContentBlock[],
  usage?: TokenUsage
) {
  return {
    role: "assistant" as const,
    model: "replay-mock",
    content,
    timestamp: Date.now(),
    ...(usage ? { usage } : {}),
  };
}

function createCaptureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  });
  return {
    stream,
    read: () => Buffer.concat(chunks).toString("utf8"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Commander CLI subcommands and option parsing", () => {
  it("routes default invocation to interactive CLI with parsed options", async () => {
    let captured: InteractiveCliOptions | undefined;
    const program = createCliProgram({
      interactive: (opts) => {
        captured = opts;
      },
    });
    program.exitOverride();

    await program.parseAsync([
      "node",
      "tau",
      "--mode",
      "plan",
      "--model",
      "fast",
      "--plain",
      "--cwd",
      "/tmp/demo",
      "--session",
      ".tau/custom.jsonl",
    ]);

    expect(captured).toEqual({
      cwd: "/tmp/demo",
      mode: "plan",
      model: "fast",
      sessionFile: ".tau/custom.jsonl",
      plain: true,
    });
  });

  it("routes `-p` prompt mode and `-p` bare stdin mode", async () => {
    const calls: PipeRunOptions[] = [];
    const dummyResult: PipeRunResult = {
      ok: true,
      exitCode: 0,
      text: "ok",
      stopReason: "completed",
      mode: "code",
      model: "mock",
      toolCalls: [],
      deniedApprovals: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: 1,
    };

    const program = createCliProgram({
      pipe: async (opts) => {
        calls.push(opts);
        return dummyResult;
      },
    });
    program.exitOverride();

    await program.parseAsync([
      "node",
      "tau",
      "-p",
      "review this diff",
      "--output-format",
      "json",
      "--mode",
      "plan",
      "--model",
      "coder",
      "--yes",
    ]);

    expect(calls[0]).toEqual({
      prompt: "review this diff",
      outputFormat: "json",
      mode: "plan",
      model: "coder",
      yes: true,
    });

    const bareProgram = createCliProgram({
      pipe: async (opts) => {
        calls.push(opts);
        return dummyResult;
      },
    });
    bareProgram.exitOverride();
    await bareProgram.parseAsync(["node", "tau", "-p"]);

    expect(calls[1]).toEqual({
      outputFormat: "text",
      mode: "code",
      yes: false,
    });
  });

  it("routes serve, acp, and eval subcommands", async () => {
    let serveOpts: StartTauHttpServerOptions | undefined;
    let acpCalled = false;
    const evalCalls: EvalCommandOptions[] = [];

    const makeProgram = () => {
      const p = createCliProgram({
        serve: (opts) => {
          serveOpts = opts;
        },
        acp: () => {
          acpCalled = true;
        },
        eval: (opts) => {
          evalCalls.push(opts);
          return 0;
        },
      });
      p.exitOverride();
      return p;
    };

    await makeProgram().parseAsync([
      "node",
      "tau",
      "serve",
      "--port",
      "4040",
      "--host",
      "0.0.0.0",
      "--cwd",
      "/tmp/tau-serve-sub",
    ]);
    expect(serveOpts).toEqual({ port: 4040, host: "0.0.0.0", cwd: "/tmp/tau-serve-sub" });

    await makeProgram().parseAsync([
      "node",
      "tau",
      "--cwd",
      "/tmp/tau-serve-global",
      "serve",
      "--port",
      "4041",
    ]);
    expect(serveOpts).toEqual({ port: 4041, host: "127.0.0.1", cwd: "/tmp/tau-serve-global" });

    await makeProgram().parseAsync(["node", "tau", "acp"]);
    expect(acpCalled).toBe(true);

    await makeProgram().parseAsync(["node", "tau", "eval", "--mock"]);
    await makeProgram().parseAsync(["node", "tau", "eval", "--live", "--filter", "safety"]);
    await makeProgram().parseAsync([
      "node",
      "tau",
      "eval",
      "--live",
      "--profiles",
      "main,fast",
      "--output-md",
      "report.md",
      "--output-json",
      "report.json",
      "--verbose",
    ]);
    expect(evalCalls).toEqual([
      { mode: "mock" },
      { mode: "live", filter: "safety" },
      {
        mode: "live",
        profiles: "main,fast",
        outputMd: "report.md",
        outputJson: "report.json",
        verbose: true,
      },
    ]);
  });

  it("rejects invalid mode, output-format, and port values", async () => {
    const makeProgram = () => {
      const p = createCliProgram({ interactive: () => {}, serve: () => {} });
      p.exitOverride();
      p.configureOutput({ writeErr: () => {} });
      for (const cmd of p.commands) {
        cmd.exitOverride();
        cmd.configureOutput({ writeErr: () => {} });
      }
      return p;
    };

    await expect(makeProgram().parseAsync(["node", "tau", "--mode", "turbo"])).rejects.toThrow();
    await expect(
      makeProgram().parseAsync(["node", "tau", "-p", "hi", "--output-format", "yaml"])
    ).rejects.toThrow();
    await expect(
      makeProgram().parseAsync(["node", "tau", "serve", "--port", "99999"])
    ).rejects.toThrow();
  });
});

describe("Pipe prompt helpers and non-interactive `runPipePrompt`", () => {
  it("composes prompt with piped stdin cleanly and enforces stdin byte cap", async () => {
    expect(composePipePrompt("review", "diff --git a/x b/x")).toBe(
      "<stdin>\ndiff --git a/x b/x\n</stdin>\n\nreview"
    );
    expect(composePipePrompt("only prompt", "")).toBe("only prompt");
    expect(composePipePrompt(undefined, "only stdin")).toBe("only stdin");

    const stream = Readable.from(["0123456789ABCDEF"]);
    expect(await readPipedStdin(stream, 10)).toBe("0123456789");

    const ttyStream = Object.assign(Readable.from(["ignored"]), { isTTY: true });
    expect(await readPipedStdin(ttyStream)).toBe("");
  });

  it("streams clean text output to stdout and structured JSON when `--output-format json`", async () => {
    const cwd = makeTempDir("tau-pipe-out-");
    writeFileSync(join(cwd, "note.txt"), "hello world\n", "utf8");

    const textProvider = new ReplayProvider([
      assistantTurn([{ type: "text", text: "Summary: note.txt says hello world." }], {
        inputTokens: 42,
        outputTokens: 12,
      }),
    ]);
    const stdoutText = createCaptureStream();
    const stderrText = createCaptureStream();

    const textRes = await runPipePrompt({
      prompt: "summarize",
      stdinText: "git diff sample",
      cwd,
      outputFormat: "text",
      provider: textProvider,
      tools: [readTool],
      stdout: stdoutText.stream,
      stderr: stderrText.stream,
      skipExtensions: true,
      skipMcp: true,
    });

    expect(textRes.ok).toBe(true);
    expect(textRes.exitCode).toBe(0);
    expect(stdoutText.read()).toBe("Summary: note.txt says hello world.\n");
    expect(textRes.usage).toEqual({ inputTokens: 42, outputTokens: 12 });

    const jsonProvider = new ReplayProvider([
      assistantTurn(
        [{ type: "tool_use", id: "tc_read", name: "read", input: { path: "note.txt" } }],
        { inputTokens: 30, outputTokens: 10 }
      ),
      assistantTurn([{ type: "text", text: "Read complete." }], {
        inputTokens: 60,
        outputTokens: 8,
      }),
    ]);
    const stdoutJson = createCaptureStream();
    const stderrJson = createCaptureStream();

    const jsonRes = await runPipePrompt({
      prompt: "read note.txt",
      stdinText: "",
      cwd,
      outputFormat: "json",
      provider: jsonProvider,
      tools: [readTool],
      stdout: stdoutJson.stream,
      stderr: stderrJson.stream,
      skipExtensions: true,
      skipMcp: true,
    });

    expect(jsonRes.ok).toBe(true);
    const parsed = JSON.parse(stdoutJson.read()) as PipeRunResult;
    expect(parsed.ok).toBe(true);
    expect(parsed.text).toBe("Read complete.");
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]?.name).toBe("read");
    expect(parsed.usage).toEqual({ inputTokens: 90, outputTokens: 18 });
  });

  it("enforces Fail-Closed approval by default, allows L2 with `--yes`, and NEVER bypasses L3 physical delete", async () => {
    const cwd = makeTempDir("tau-pipe-safety-");
    const keepFile = join(cwd, "important.txt");
    writeFileSync(keepFile, "precious\n", "utf8");

    // 1. Default (no --yes): L2 write is denied (Fail-Closed)
    const providerNoYes = new ReplayProvider([
      assistantTurn([
        {
          type: "tool_use",
          id: "tc_w1",
          name: "write",
          input: { path: "out.txt", content: "blocked" },
        },
      ]),
      assistantTurn([{ type: "text", text: "Write was denied." }]),
    ]);
    const out1 = createCaptureStream();
    const err1 = createCaptureStream();

    const res1 = await runPipePrompt({
      prompt: "write out.txt",
      stdinText: "",
      cwd,
      outputFormat: "json",
      provider: providerNoYes,
      tools: [writeTool],
      stdout: out1.stream,
      stderr: err1.stream,
      skipExtensions: true,
      skipMcp: true,
    });

    expect(existsSync(join(cwd, "out.txt"))).toBe(false);
    expect(res1.deniedApprovals).toHaveLength(1);
    expect(res1.deniedApprovals[0]?.toolName).toBe("write");
    expect(err1.read()).toContain("Fail-Closed");

    // 2. With --yes: L2 write succeeds, but L3 physical delete (`rm -rf`) is STILL hard-blocked
    const providerWithYes = new ReplayProvider([
      assistantTurn([
        {
          type: "tool_use",
          id: "tc_w2",
          name: "write",
          input: { path: "allowed.txt", content: "written" },
        },
      ]),
      assistantTurn([
        {
          type: "tool_use",
          id: "tc_rm",
          name: "bash",
          input: { command: "rm -rf important.txt" },
        },
      ]),
      assistantTurn([{ type: "text", text: "Done." }]),
    ]);
    const out2 = createCaptureStream();
    const err2 = createCaptureStream();

    const res2 = await runPipePrompt({
      prompt: "write and delete",
      stdinText: "",
      cwd,
      yes: true,
      outputFormat: "json",
      provider: providerWithYes,
      tools: [writeTool, createBashTool({ executor: new LocalExecutor() })],
      stdout: out2.stream,
      stderr: err2.stream,
      skipExtensions: true,
      skipMcp: true,
    });

    expect(readFileSync(join(cwd, "allowed.txt"), "utf8")).toBe("written");
    expect(existsSync(keepFile)).toBe(true);
    expect(readFileSync(keepFile, "utf8")).toBe("precious\n");
    const rmCall = res2.toolCalls.find((tc) => tc.name === "bash");
    expect(rmCall?.isError).toBe(true);
    expect(rmCall?.outputPreview).toContain("SECURITY BLOCKED");

    // 3. With --mode plan + --yes: write is still blocked by Plan Mode
    const providerPlan = new ReplayProvider([
      assistantTurn([
        {
          type: "tool_use",
          id: "tc_w3",
          name: "write",
          input: { path: "plan-blocked.txt", content: "nope" },
        },
      ]),
      assistantTurn([{ type: "text", text: "Plan mode blocked write." }]),
    ]);
    const out3 = createCaptureStream();
    const err3 = createCaptureStream();

    const res3 = await runPipePrompt({
      prompt: "write in plan mode",
      stdinText: "",
      cwd,
      mode: "plan",
      yes: true,
      outputFormat: "json",
      provider: providerPlan,
      tools: [writeTool],
      stdout: out3.stream,
      stderr: err3.stream,
      skipExtensions: true,
      skipMcp: true,
    });

    expect(res3.mode).toBe("plan");
    expect(existsSync(join(cwd, "plan-blocked.txt"))).toBe(false);
    expect(res3.toolCalls[0]?.isError).toBe(true);
  });

  it("returns exitCode 2 when neither `-p` text nor piped stdin is provided", async () => {
    const out = createCaptureStream();
    const err = createCaptureStream();
    const res = await runPipePrompt({
      prompt: "",
      stdinText: "",
      outputFormat: "json",
      stdout: out.stream,
      stderr: err.stream,
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.error).toContain("No prompt provided");
  });
});

describe("Runtime path resolution and bundled CLI binary", () => {
  it("resolves Tau repo root and WebUI dist directory reliably", () => {
    const root = resolveTauRepoRoot();
    expect(root).toBeTruthy();
    expect(existsSync(join(root!, "packages", "cli", "package.json"))).toBe(true);

    const webDist = resolveWebDistDir();
    expect(webDist).toBe(join(root!, "packages", "web", "dist"));
  });

  it("runs bundled `packages/cli/dist-bin/tau.mjs --version` cleanly when built", () => {
    const root = resolveTauRepoRoot()!;
    const binPath = join(root, "packages", "cli", "dist-bin", "tau.mjs");
    if (!existsSync(binPath)) {
      return;
    }
    const proc = spawnSync(process.execPath, [binPath, "--version"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stdout.trim()).toBe(TAU_VERSION);
    expect(proc.stderr.trim()).toBe("");
  });

  it("loads TypeScript `.tau/extensions/*.ts` cleanly from bundled `dist-bin/tau.mjs acp` via sibling jiti-babel.cjs", () => {
    const root = resolveTauRepoRoot()!;
    const binPath = join(root, "packages", "cli", "dist-bin", "tau.mjs");
    if (!existsSync(binPath)) {
      return;
    }
    const cwd = makeTempDir("tau-bundled-jiti-");
    mkdirSync(join(cwd, ".tau", "extensions"), { recursive: true });
    writeFileSync(
      join(cwd, ".tau", "extensions", "bundled-ext.ts"),
      `export default function(api: any) {
  api.registerCommand({
    name: "bundleping",
    description: "Verify bundled jiti TS loader",
    handler: (args: string) => ({ output: "BUNDLED_OK:" + args }),
  });
}\n`,
      "utf8"
    );

    const input =
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd } }) +
      "\n";

    const proc = spawnSync(process.execPath, [binPath, "acp"], {
      cwd,
      input,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        TAU_PROVIDER: "openai",
        TAU_MODEL: "gpt-4o-mini",
        OPENAI_API_KEY: "test-dummy-key",
      },
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).not.toContain("Cannot find module");
    expect(proc.stderr).not.toContain("extension load failed");
    expect(proc.stdout).toContain('"bundleping"');
  });
});
