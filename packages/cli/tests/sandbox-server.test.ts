import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { LLMProvider, LLMStreamEvent, LLMStreamParams } from "@tau/ai";
import {
  AttachmentStore,
  DefaultSecurityPolicy,
  ExtensionRegistry,
  SessionCompactor,
  TauAgent,
  TauError,
} from "@tau/core";
import {
  ApprovalCoordinator,
  AskUserCoordinator,
  buildDockerRunArgs,
  createAskUserTool,
  createDefaultCommandExecutor,
  createTodoWriteTool,
  DockerExecutor,
  isValidSessionId,
  loadTauConfig,
  ModelRegistry,
  readTool,
  SessionManager,
  TodoStore,
  writeTool,
} from "@tau/agent";
import {
  createTauApp,
  createTauRequestHandler,
  SessionEventBus,
  type SessionSseEnvelope,
} from "@tau/cli";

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

type HttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

interface SimulatedResponse {
  readonly statusPromise: Promise<number>;
  readonly stream: PassThrough;
  readonly done: Promise<{ status: number; text: string; json: () => unknown }>;
}

/**
 * Invokes an HTTP handler directly in-process using PassThrough streams so full SSE
 * streaming + concurrent /approve POST tests run reliably even in zero-network sandboxes.
 */
function invokeInProcess(
  handler: HttpHandler,
  params: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  }
): SimulatedResponse {
  const reqStream = new PassThrough() as PassThrough & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  reqStream.method = params.method;
  reqStream.url = params.url;
  reqStream.headers = params.headers ?? {};
  if (params.body !== undefined) {
    reqStream.end(typeof params.body === "string" ? params.body : JSON.stringify(params.body));
  } else {
    reqStream.end();
  }

  let statusCode = 200;
  let resolveStatus!: (code: number) => void;
  const statusPromise = new Promise<number>((r) => {
    resolveStatus = r;
  });

  const resStream = new PassThrough() as PassThrough & {
    headersSent: boolean;
    writeHead: (code: number, headers?: Record<string, string>) => unknown;
    flushHeaders: () => void;
  };
  resStream.headersSent = false;
  resStream.writeHead = (code: number) => {
    statusCode = code;
    resStream.headersSent = true;
    resolveStatus(code);
    return resStream;
  };
  resStream.flushHeaders = () => {
    if (!resStream.headersSent) {
      resStream.headersSent = true;
      resolveStatus(statusCode);
    }
  };

  const chunks: Buffer[] = [];
  resStream.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  });

  const done = new Promise<{ status: number; text: string; json: () => unknown }>((resolveDone) => {
    resStream.on("finish", () => {
      resolveStatus(statusCode);
      const text = Buffer.concat(chunks).toString("utf8");
      resolveDone({
        status: statusCode,
        text,
        json: () => JSON.parse(text),
      });
    });
  });

  void handler(
    reqStream as unknown as IncomingMessage,
    resStream as unknown as ServerResponse
  );

  return { statusPromise, stream: resStream, done };
}

describe("DockerExecutor & sandbox mode selection", () => {
  it("builds confined docker run args with network isolation and resource caps", () => {
    const cwd = makeTempDir("tau-docker-args-");
    const realCwd = realpathSync(cwd);

    const confined = buildDockerRunArgs(
      { command: "echo hi", cwd, containerName: "tau-exec-test1234" },
      { image: "node:24-alpine", memory: "256m", cpus: "0.5", pidsLimit: 64 }
    );
    expect(confined).toEqual([
      "run",
      "--rm",
      "--init",
      "--name",
      "tau-exec-test1234",
      "--memory",
      "256m",
      "--cpus",
      "0.5",
      "--pids-limit",
      "64",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--network=none",
      "-v",
      `${realCwd}:/workspace`,
      "-w",
      "/workspace",
      "node:24-alpine",
      "bash",
      "-c",
      "echo hi",
    ]);

    const networked = buildDockerRunArgs(
      { command: "curl example.com", cwd, containerName: "tau-exec-net" },
      { allowNetwork: true }
    );
    expect(networked).not.toContain("--network=none");

    const factoryExec = createDefaultCommandExecutor({ mode: "docker" });
    expect(factoryExec.name).toBe("docker");
    expect(factoryExec).toBeInstanceOf(DockerExecutor);
  });

  it("executes via custom docker binary and issues docker rm -f on abort", async () => {
    const cwd = makeTempDir("tau-docker-bin-");
    const logFile = join(cwd, "docker-invocations.log");
    const fakeDocker = join(cwd, "fake-docker.sh");
    writeFileSync(
      fakeDocker,
      `#!/bin/sh
echo "$@" >> "${logFile}"
if [ "$1" = "rm" ]; then
  exit 0
fi
if echo "$@" | grep -q "SLEEP_TEST"; then
  sleep 5
  exit 0
fi
echo "DOCKER_MOCK_OK"
`,
      "utf8"
    );
    chmodSync(fakeDocker, 0o755);

    const executor = new DockerExecutor({
      dockerBinary: fakeDocker,
      image: "node:24-slim",
    });

    const ok = await executor.exec({
      command: "echo hello",
      cwd,
      timeoutMs: 3000,
      signal: new AbortController().signal,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.output).toContain("DOCKER_MOCK_OK");

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const aborted = await executor.exec({
      command: "SLEEP_TEST",
      cwd,
      timeoutMs: 5000,
      signal: ac.signal,
    });
    expect(aborted.aborted).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    const logged = readFileSync(logFile, "utf8");
    expect(logged).toContain("--network=none");
    expect(logged).toContain("rm -f tau-exec-");
  });
});

describe("ApprovalCoordinator timeout & AbortSignal leak protection", () => {
  it("auto-denies on timeout and AbortSignal without leaking pending map entries", async () => {
    const events: string[] = [];
    const coordinator = new ApprovalCoordinator({ timeoutMs: 80 });
    coordinator.subscribe((ev) => events.push(`${ev.type}:${ev.approvalId}`));

    const timedOut = await coordinator.requestApproval(
      {
        toolName: "bash",
        riskLevel: "exec",
        summary: "bash: echo 1",
        reason: "test timeout",
        details: "echo 1",
      },
      new AbortController().signal
    );
    expect(timedOut).toBe("deny");
    expect(coordinator.pendingCount).toBe(0);

    const ac = new AbortController();
    const pendingPromise = coordinator.requestApproval(
      {
        toolName: "write",
        riskLevel: "write",
        summary: "write a.txt",
        reason: "test abort",
        details: "a.txt",
      },
      ac.signal
    );
    expect(coordinator.pendingCount).toBe(1);
    ac.abort();
    expect(await pendingPromise).toBe("deny");
    expect(coordinator.pendingCount).toBe(0);
    expect(events.filter((e) => e.startsWith("approval_required:"))).toHaveLength(2);
    expect(events.filter((e) => e.startsWith("approval_resolved:"))).toHaveLength(2);
  });
});

describe("Multi-session Headless Control Plane & SSE Async HITL Approval", () => {
  it("isolates sessions, supports tree/checkout/compact, and completes SSE approval suspend-resume", async () => {
    const cwd = makeTempDir("tau-server-cp-");
    expect(isValidSessionId("sess_valid-1")).toBe(true);
    expect(isValidSessionId("../escape")).toBe(false);

    const turnCounterBySession = new Map<string, number>();

    const makeProviderForSession = (sessionId: string): LLMProvider => ({
      name: `mock-${sessionId}`,
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        if (params.systemPrompt.includes("summarizing a coding agent conversation")) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock",
              timestamp: Date.now(),
              content: [{ type: "text", text: `Compacted summary for ${sessionId}` }],
            },
          };
          return;
        }

        const lastUserText =
          params.messages
            .at(-1)
            ?.content.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join(" ") ?? "";

        if (lastUserText.includes("WRITE_FILE")) {
          const count = (turnCounterBySession.get(sessionId) ?? 0) + 1;
          turnCounterBySession.set(sessionId, count);
          const targetName = lastUserText.includes("DENY_ME") ? "denied.txt" : "approved.txt";
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock",
              timestamp: Date.now(),
              content: [
                {
                  type: "tool_use",
                  id: `write_${sessionId}_${count}`,
                  name: "write",
                  input: { path: targetName, content: `written by ${sessionId}` },
                },
              ],
            },
          };
          return;
        }

        const hasToolResult = params.messages.at(-1)?.content.some((b) => b.type === "tool_result");
        if (hasToolResult) {
          const toolBlock = params.messages
            .at(-1)
            ?.content.find(
              (b): b is Extract<typeof b, { type: "tool_result" }> => b.type === "tool_result"
            );
          const reply = toolBlock?.isError
            ? `Tool rejected: ${toolBlock.content}`
            : `Tool succeeded: ${toolBlock?.content ?? ""}`;
          yield { type: "text_delta", delta: reply };
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock",
              timestamp: Date.now(),
              content: [{ type: "text", text: reply }],
            },
          };
          return;
        }

        const reply = `[${sessionId}] echo: ${lastUserText}`;
        yield { type: "text_delta", delta: reply };
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock",
            timestamp: Date.now(),
            content: [{ type: "text", text: reply }],
          },
        };
      },
    });

    const sessionManager = new SessionManager({
      cwd,
      approvalOptions: { timeoutMs: 5000 },
      createAgent: ({ sessionId, sessionStore, onApproval }) => {
        const provider = makeProviderForSession(sessionId);
        return new TauAgent({
          provider,
          model: "mock",
          cwd,
          tools: [readTool, writeTool],
          sessionStore,
          compactor: new SessionCompactor({ provider, model: "mock" }),
          security: { onApproval },
          systemPrompt: `Session ${sessionId}`,
        });
      },
    });

    const handler = createTauRequestHandler({ sessionManager });

    try {
      // 1. Create two isolated sessions + reject invalid ID
      const createA = await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions",
        body: { id: "sess_alpha" },
      }).done;
      expect(createA.status).toBe(201);

      const createB = await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions",
        body: { id: "sess_beta" },
      }).done;
      expect(createB.status).toBe(201);

      const badCreate = await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions",
        body: { id: "../evil" },
      }).done;
      expect(badCreate.status).toBe(400);

      // Run simple prompts in alpha and beta -> strict isolation
      const sseA = await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions/sess_alpha/run",
        body: { prompt: "hello alpha" },
      }).done;
      const sseB = await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions/sess_beta/run",
        body: { prompt: "hello beta" },
      }).done;
      expect(sseA.text).toContain("[sess_alpha] echo: hello alpha");
      expect(sseB.text).toContain("[sess_beta] echo: hello beta");

      // Tree, checkout & compact on sess_alpha
      await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions/sess_alpha/run",
        body: { prompt: "second turn alpha" },
      }).done;

      const treeRes = await invokeInProcess(handler, {
        method: "GET",
        url: "/sessions/sess_alpha/tree",
      }).done;
      const treeJson = treeRes.json() as {
        leafId: string;
        entries: Array<{ id: string; type: string }>;
      };
      expect(treeJson.entries.length).toBe(4);
      const firstAssistantId = treeJson.entries[1]!.id;

      const checkoutRes = await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions/sess_alpha/checkout",
        body: { entryId: firstAssistantId },
      }).done;
      expect(checkoutRes.status).toBe(200);
      expect(checkoutRes.json()).toMatchObject({
        leafId: firstAssistantId,
        messageCount: 2,
      });

      const compactRes = await invokeInProcess(handler, {
        method: "POST",
        url: "/sessions/sess_alpha/compact",
      }).done;
      expect(compactRes.status).toBe(200);
      expect(compactRes.json()).toMatchObject({ compacted: true, messageCount: 1 });

      // 2. Live SSE Async HITL Approval: suspend -> POST /approve -> resume & write file
      const runWithLiveApproval = async (
        sid: string,
        prompt: string,
        decisionBody: Record<string, unknown>
      ): Promise<Array<{ type: string; [key: string]: unknown }>> => {
        const sim = invokeInProcess(handler, {
          method: "POST",
          url: `/sessions/${sid}/run`,
          body: { prompt },
        });
        expect(await sim.statusPromise).toBe(200);

        const events: Array<{ type: string; [key: string]: unknown }> = [];
        let buf = "";
        sim.stream.on("data", (chunk: Buffer | string) => {
          buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
            if (!dataLine) continue;
            const ev = JSON.parse(dataLine.slice(6)) as { type: string; [key: string]: unknown };
            events.push(ev);

            if (ev.type === "approval_required" && typeof ev["approvalId"] === "string") {
              void invokeInProcess(handler, {
                method: "POST",
                url: `/sessions/${sid}/approve`,
                body: { approvalId: ev["approvalId"], ...decisionBody },
              }).done.then((approveRes) => {
                expect(approveRes.status).toBe(200);
              });
            }
          }
        });

        await sim.done;
        return events;
      };

      const approvedEvents = await runWithLiveApproval("sess_beta", "WRITE_FILE", {
        outcome: "allow_once",
      });
      expect(approvedEvents.some((e) => e.type === "approval_required")).toBe(true);
      expect(
        approvedEvents.some((e) => e.type === "approval_resolved" && e["approved"] === true)
      ).toBe(true);
      expect(approvedEvents.at(-1)).toMatchObject({ type: "turn_end", reason: "completed" });
      expect(readFileSync(join(cwd, "approved.txt"), "utf8")).toBe("written by sess_beta");

      // 3. Denied approval path: file must NOT be written
      const deniedEvents = await runWithLiveApproval("sess_beta", "WRITE_FILE DENY_ME", {
        approved: false,
      });
      expect(
        deniedEvents.some((e) => e.type === "approval_resolved" && e["approved"] === false)
      ).toBe(true);
      expect(existsSync(join(cwd, "denied.txt"))).toBe(false);
      const toolEnd = deniedEvents.find((e) => e.type === "tool_end");
      expect((toolEnd?.["result"] as { isError?: boolean })?.isError).toBe(true);
      expect((toolEnd?.["result"] as { content?: string })?.content).toContain("APPROVAL DENIED");
    } finally {
      sessionManager.disposeAll();
    }
  });
});

describe("Unified Diff approval preview & Snapshot-First Hono Control Plane", () => {
  it("generates concise unified diffs for write (create/overwrite) and edit approvals", async () => {
    const cwd = makeTempDir("tau-policy-diff-");
    const policy = new DefaultSecurityPolicy();

    // 1. New file write
    const createDecision = await policy.evaluate({
      toolName: "write",
      input: { path: "hello.ts", content: "export const x = 1;\n" },
      cwd,
    });
    expect(createDecision.action).toBe("ask");
    if (createDecision.action === "ask") {
      expect(createDecision.request.diff).toContain("--- /dev/null");
      expect(createDecision.request.diff).toContain("+++ b/hello.ts");
      expect(createDecision.request.diff).toContain("+export const x = 1;");
    }

    // 2. Overwrite existing file
    writeFileSync(join(cwd, "hello.ts"), "export const x = 1;\nexport const y = 2;\n", "utf8");
    const overwriteDecision = await policy.evaluate({
      toolName: "write",
      input: { path: "hello.ts", content: "export const x = 42;\nexport const y = 2;\n" },
      cwd,
    });
    expect(overwriteDecision.action).toBe("ask");
    if (overwriteDecision.action === "ask") {
      expect(overwriteDecision.request.diff).toContain("-export const x = 1;");
      expect(overwriteDecision.request.diff).toContain("+export const x = 42;");
    }

    // 3. Edit existing file with surrounding context
    const editDecision = await policy.evaluate({
      toolName: "edit",
      input: { path: "hello.ts", oldText: "x = 1", newText: "x = 99" },
      cwd,
    });
    expect(editDecision.action).toBe("ask");
    if (editDecision.action === "ask") {
      expect(editDecision.request.diff).toContain("@@");
      expect(editDecision.request.diff).toContain("-export const x = 1;");
      expect(editDecision.request.diff).toContain("+export const x = 99;");
    }
  });

  it("streams Snapshot-First SSE to multiple subscribers, survives client refresh during approval, and serves followup/stats/static UI", async () => {
    const cwd = makeTempDir("tau-hono-sse-");
    const fakeDist = makeTempDir("tau-web-dist-");
    writeFileSync(join(fakeDist, "index.html"), "<!doctype html><html><body>TAU_WEB_SPA</body></html>", "utf8");
    writeFileSync(join(cwd, "note.txt"), "old line\n", "utf8");

    let runCalls = 0;
    const provider: LLMProvider = {
      name: "mock-sse",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        const lastMsg = params.messages.at(-1);
        const lastText =
          lastMsg?.content
            .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join(" ") ?? "";

        if (lastText.includes("UPDATE_NOTE")) {
          runCalls += 1;
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock-model",
              timestamp: Date.now(),
              usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 60 },
              content: [
                {
                  type: "tool_use",
                  id: `write_note_${runCalls}`,
                  name: "write",
                  input: { path: "note.txt", content: "new line\n" },
                },
              ],
            },
          };
          return;
        }

        if (lastMsg?.content.some((b) => b.type === "tool_result")) {
          const reply = "Updated note.txt successfully.";
          yield { type: "text_delta", delta: reply };
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock-model",
              timestamp: Date.now(),
              usage: { inputTokens: 180, outputTokens: 20, cacheReadTokens: 120 },
              content: [{ type: "text", text: reply }],
            },
          };
          return;
        }

        if (lastText.includes("TRIGGER_LLM_ERROR")) {
          yield { type: "error", error: new Error("upstream network unreachable") };
          return;
        }

        const reply = `Handled: ${lastText}`;
        yield { type: "text_delta", delta: reply };
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock-model",
            timestamp: Date.now(),
            usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 25 },
            content: [{ type: "text", text: reply }],
          },
        };
      },
    };

    const sessionManager = new SessionManager({
      cwd,
      model: "mock-model",
      provider: "mock-provider",
      approvalOptions: { timeoutMs: 10_000 },
      createAgent: ({ sessionStore, onApproval }) =>
        new TauAgent({
          provider,
          model: "mock-model",
          cwd,
          tools: [readTool, writeTool],
          sessionStore,
          security: { onApproval },
          systemPrompt: "Test control plane",
        }),
    });

    await sessionManager.createSession("sess_live");
    const app = createTauApp({ sessionManager, webDistDir: fakeDist, keepAliveMs: 0 });

    const openSse = async (sessionId: string) => {
      const ac = new AbortController();
      const res = await app.fetch(
        new Request(`http://127.0.0.1/sessions/${sessionId}/events`, { signal: ac.signal })
      );
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const received: SessionSseEnvelope[] = [];
      const waiters: Array<() => void> = [];

      const pump = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf("\n\n")) !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
              if (!dataLine) continue;
              received.push(JSON.parse(dataLine.slice(6)) as SessionSseEnvelope);
              while (waiters.length > 0) waiters.shift()?.();
            }
          }
        } catch {
          // Aborted stream
        }
      })();

      const waitFor = async (
        predicate: (env: SessionSseEnvelope) => boolean,
        timeoutMs = 3000
      ): Promise<SessionSseEnvelope> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = received.find(predicate);
          if (found) return found;
          await new Promise<void>((r) => {
            const timer = setTimeout(r, 25);
            waiters.push(() => {
              clearTimeout(timer);
              r();
            });
          });
        }
        throw new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(received)}`);
      };

      return {
        received,
        waitFor,
        close: async () => {
          ac.abort();
          await reader.cancel().catch(() => {});
          await pump;
        },
      };
    };

    try {
      // Static WebUI serving & fallback guide
      const spaRes = await app.request("/");
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain("TAU_WEB_SPA");

      const unbuiltApp = createTauApp({
        sessionManager,
        webDistDir: join(cwd, "missing-dist"),
        keepAliveMs: 0,
      });
      const guideRes = await unbuiltApp.request("/");
      expect(guideRes.status).toBe(200);
      expect(await guideRes.text()).toContain("pnpm web:build");

      // Open two concurrent Snapshot-First SSE subscribers
      const sub1 = await openSse("sess_live");
      const sub2 = await openSse("sess_live");

      const snap1 = await sub1.waitFor((e) => e.type === "snapshot");
      expect(snap1.type).toBe("snapshot");
      if (snap1.type === "snapshot") {
        expect(snap1.data.sessionId).toBe("sess_live");
        expect(snap1.data.model).toBe("mock-model");
        expect(snap1.data.running).toBe(false);
      }

      // Trigger async run -> 202 Accepted
      const runRes = await app.request("/sessions/sess_live/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "UPDATE_NOTE", async: true }),
      });
      expect(runRes.status).toBe(202);

      // Queue a follow-up while running
      const followRes = await app.request("/sessions/sess_live/followup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "FOLLOWUP_CHECK" }),
      });
      expect(followRes.status).toBe(200);

      // Both subscribers receive approval_required with unified diff
      const apprEnv = await sub2.waitFor(
        (e) => e.type === "agent_event" && e.event.type === "approval_required"
      );
      expect(apprEnv.type).toBe("agent_event");
      let approvalId = "";
      if (apprEnv.type === "agent_event" && apprEnv.event.type === "approval_required") {
        approvalId = apprEnv.event.approvalId;
        expect(apprEnv.event.diff).toContain("-old line");
        expect(apprEnv.event.diff).toContain("+new line");
        expect(typeof apprEnv.event.expiresAt).toBe("number");
      }

      // Simulate browser refresh: close sub1 and open fresh sub3 while approval is pending
      await sub1.close();
      const sub3 = await openSse("sess_live");
      const snap3 = await sub3.waitFor((e) => e.type === "snapshot");
      if (snap3.type === "snapshot") {
        expect(snap3.data.running).toBe(true);
        expect(snap3.data.pendingApprovals).toHaveLength(1);
        expect(snap3.data.pendingApprovals[0]?.approvalId).toBe(approvalId);
        expect(snap3.data.pendingApprovals[0]?.diff).toContain("+new line");
      }

      // Approve with allow_session -> both sub2 and sub3 receive approval_resolved, grants update, and final session_updated
      const approveRes = await app.request("/sessions/sess_live/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId, outcome: "allow_session" }),
      });
      expect(approveRes.status).toBe(200);

      await sub3.waitFor((e) => e.type === "agent_event" && e.event.type === "approval_resolved");
      const finalUpdate = await sub3.waitFor(
        (e) => e.type === "session_updated" && e.data.running === false
      );
      if (finalUpdate.type === "session_updated") {
        expect(finalUpdate.data.grants).toContain("workspace:write");
        const allText = finalUpdate.data.messages
          .flatMap((m) => m.content)
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        expect(allText).toContain("Updated note.txt successfully.");
        expect(allText).toContain("Handled: FOLLOWUP_CHECK");
      }

      // Verify /sessions summary carries title & updatedAt
      const listRes = await app.request("/sessions");
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        sessions: Array<{ id: string; title?: string; updatedAt?: number }>;
      };
      const liveSummary = listJson.sessions.find((s) => s.id === "sess_live");
      expect(liveSummary?.title).toContain("UPDATE_NOTE");
      expect(typeof liveSummary?.updatedAt).toBe("number");

      // Verify /grants read and DELETE revocation
      const grantsRes = await app.request("/sessions/sess_live/grants");
      expect(grantsRes.status).toBe(200);
      expect(await grantsRes.json()).toEqual({
        sessionId: "sess_live",
        grants: ["workspace:write"],
      });

      const revokeRes = await app.request(
        "/sessions/sess_live/grants/workspace%3Awrite",
        { method: "DELETE" }
      );
      expect(revokeRes.status).toBe(200);
      expect(await revokeRes.json()).toEqual({
        sessionId: "sess_live",
        key: "workspace:write",
        revoked: true,
        grants: [],
      });

      // Verify SessionEventBus resets per-turn tools on subsequent turn_start without resetting run startedAt
      const bus = new SessionEventBus();
      bus.trackAgentEvent("s1", { type: "turn_start", turnId: "t1" });
      const firstStartedAt = bus.getLiveActivity("s1")?.startedAt;
      bus.trackAgentEvent("s1", {
        type: "tool_start",
        toolUseId: "u1",
        name: "read",
        input: { path: "a.txt" },
      });
      expect(bus.getLiveActivity("s1")?.tools).toHaveLength(1);
      bus.trackAgentEvent("s1", { type: "turn_start", turnId: "t2" });
      expect(bus.getLiveActivity("s1")?.startedAt).toBe(firstStartedAt);
      expect(bus.getLiveActivity("s1")?.tools).toHaveLength(0);

      // Verify SessionTracer /stats endpoint
      const statsRes = await app.request("/sessions/sess_live/stats");
      expect(statsRes.status).toBe(200);
      const statsJson = (await statsRes.json()) as {
        stats: { runCount: number; turnCount: number; toolCallCount: number; inputTokens: number; cacheReadTokens: number };
      };
      expect(statsJson.stats.runCount).toBeGreaterThanOrEqual(1);
      expect(statsJson.stats.turnCount).toBeGreaterThanOrEqual(3);
      expect(statsJson.stats.toolCallCount).toBe(1);
      expect(statsJson.stats.inputTokens).toBe(350);
      expect(statsJson.stats.cacheReadTokens).toBe(205);

      // Verify GET /sessions/:id/context budget breakdown endpoint
      const ctxRes = await app.request("/sessions/sess_live/context");
      expect(ctxRes.status).toBe(200);
      const ctxJson = (await ctxRes.json()) as {
        sessionId: string;
        contextWindow: number;
        totalEstimatedTokens: number;
        sections: Array<{ key: string; tokens: number }>;
        recentCacheTrend: Array<{ turnIndex: number; cacheHitRate: number }>;
      };
      expect(ctxJson.sessionId).toBe("sess_live");
      expect(ctxJson.contextWindow).toBe(128_000);
      expect(ctxJson.totalEstimatedTokens).toBeGreaterThan(0);
      expect(ctxJson.sections.some((s) => s.key === "systemPrompt" && s.tokens > 0)).toBe(true);
      expect(ctxJson.recentCacheTrend.length).toBeGreaterThanOrEqual(1);

      // Verify LLM stream error is serialized as SSE `error` envelope (not swallowed as `{}`)
      const errRun = await app.request("/sessions/sess_live/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "TRIGGER_LLM_ERROR", async: true }),
      });
      expect(errRun.status).toBe(202);
      const errEnvelope = await sub3.waitFor((e) => e.type === "error");
      expect(errEnvelope).toEqual({
        type: "error",
        message: "upstream network unreachable",
      });

      await sub2.close();
      await sub3.close();
    } finally {
      sessionManager.disposeAll();
    }
  });

  it("supports /models, per-session POST /sessions/:id/model switching, and image upload + /attachments/:id serving", async () => {
    const cwd = makeTempDir("tau-hono-mm-");
    const home = makeTempDir("tau-hono-home-");
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );

    const cfg = loadTauConfig({
      cwd,
      homeDir: home,
      env: { TAU_PROVIDER: "ollama-cloud", TAU_MODEL: "vision-model" },
    });
    const customConfig = {
      ...cfg,
      implicit: false,
      profiles: {
        ...cfg.profiles,
        novision: {
          name: "novision",
          adapter: "openai" as const,
          provider: "ollama-cloud",
          model: "text-only-model",
          baseUrl: "https://ollama.com/v1",
          apiKeyEnvs: ["OLLAMA_API_KEY"],
          keyOptional: false,
          vision: false,
          contextWindow: 128_000,
        },
      },
    };

    const seenImages: number[] = [];
    const models = new ModelRegistry(customConfig, {
      env: { OLLAMA_API_KEY: "test-key" },
      providerFactory: ({ profile }) => ({
        name: profile.provider,
        async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
          const imgCount = params.messages.reduce(
            (acc, m) => acc + m.content.filter((b) => b.type === "image" && b.data.length > 0).length,
            0
          );
          seenImages.push(imgCount);
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: params.model,
              timestamp: Date.now(),
              content: [{ type: "text", text: `model=${params.model},images=${imgCount}` }],
            },
          };
        },
      }),
    });

    const attachments = new AttachmentStore(join(cwd, ".tau", "attachments"));
    const defaultModel = models.resolve();

    const sessionManager = new SessionManager({
      cwd,
      model: defaultModel.model,
      provider: defaultModel.providerLabel,
      models,
      attachments,
      createAgent: ({ sessionStore, onApproval }) =>
        new TauAgent({
          ...defaultModel,
          cwd,
          sessionStore,
          security: { onApproval },
          systemPrompt: "multimodal test",
        }),
    });

    await sessionManager.createSession("mm_sess");
    const app = createTauApp({ sessionManager, keepAliveMs: 0 });

    try {
      const modelsRes = await app.request("/models");
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        defaultProfile: string;
        profiles: Array<{ name: string; ready: boolean }>;
      };
      expect(modelsJson.defaultProfile).toBe("main");
      expect(modelsJson.profiles.map((p) => p.name)).toEqual(["main", "novision"]);

      // Run with image upload
      const runRes = await app.request("/sessions/mm_sess/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Describe this",
          images: [{ data: tinyPng.toString("base64"), name: "pixel.png" }],
        }),
      });
      expect(runRes.status).toBe(200);
      expect(await runRes.text()).toContain("model=vision-model,images=1");
      expect(seenImages).toEqual([1]);

      // GET /messages strips base64 data while preserving attachmentId
      const msgsRes = await app.request("/sessions/mm_sess/messages");
      const msgsJson = (await msgsRes.json()) as {
        messages: Array<{ content: Array<{ type: string; data?: string; attachmentId?: string }> }>;
      };
      const imgBlock = msgsJson.messages[0]?.content.find((b) => b.type === "image");
      expect(imgBlock?.data).toBe("");
      expect(imgBlock?.attachmentId).toMatch(/^[a-f0-9]{64}\.png$/);

      // GET /attachments/:id serves raw PNG bytes
      const attRes = await app.request(`/attachments/${imgBlock!.attachmentId}`);
      expect(attRes.status).toBe(200);
      expect(attRes.headers.get("content-type")).toBe("image/png");
      const attBuf = Buffer.from(await attRes.arrayBuffer());
      expect(attBuf.equals(tinyPng)).toBe(true);

      // Invalid attachment id rejected
      const badAtt = await app.request("/attachments/not-a-hash.png");
      expect(badAtt.status).toBe(400);

      // Switch session model to novision
      const swRes = await app.request("/sessions/mm_sess/model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: "novision" }),
      });
      expect(swRes.status).toBe(200);
      expect(await swRes.json()).toMatchObject({
        sessionId: "mm_sess",
        profile: "novision",
        model: "text-only-model",
        supportsImages: false,
      });

      // Uploading an image when supportsImages === false fails with 400
      const rejectedRun = await app.request("/sessions/mm_sess/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Look again",
          images: [{ data: tinyPng.toString("base64"), name: "pixel.png" }],
        }),
      });
      expect(rejectedRun.status).toBe(400);
      expect(await rejectedRun.text()).toContain("vision: false");
    } finally {
      sessionManager.disposeAll();
    }
  });

  it("exposes /sessions/:id/mode toggle and /backups + /backups/undo endpoints", async () => {
    const cwd = makeTempDir("tau-server-mode-undo-");
    writeFileSync(join(cwd, "demo.txt"), "initial\n", "utf8");

    const provider: LLMProvider = {
      name: "mock-mode",
      async *stream() {
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "m",
            timestamp: 1,
            content: [{ type: "text", text: "ok" }],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "m",
      systemPrompt: "sys",
      cwd,
      tools: [readTool, writeTool],
    });
    const app = createTauApp({ agent, cwd, model: "m", provider: "mock" });

    // 1. Default mode is code; toggle to plan and back
    const getModeRes = await app.request("/sessions/default/mode");
    expect(getModeRes.status).toBe(200);
    expect(await getModeRes.json()).toEqual({ sessionId: "default", mode: "code" });

    const setPlanRes = await app.request("/sessions/default/mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "plan" }),
    });
    expect(setPlanRes.status).toBe(200);
    expect(await setPlanRes.json()).toEqual({ sessionId: "default", mode: "plan" });
    expect(agent.getMode()).toBe("plan");

    const badModeRes = await app.request("/sessions/default/mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "yolo" }),
    });
    expect(badModeRes.status).toBe(400);

    // 2. Create a backup via writeTool overwrite, list via GET /backups, restore via POST /backups/undo
    await writeTool.execute(
      { path: "demo.txt", content: "overwritten\n" },
      { cwd, signal: new AbortController().signal }
    );
    expect(readFileSync(join(cwd, "demo.txt"), "utf8")).toBe("overwritten\n");

    const backupsRes = await app.request("/backups");
    expect(backupsRes.status).toBe(200);
    const backupsJson = (await backupsRes.json()) as {
      backups: Array<{ id: string; targetPath: string }>;
    };
    expect(backupsJson.backups).toHaveLength(1);
    expect(backupsJson.backups[0]?.targetPath).toBe("demo.txt");

    const undoRes = await app.request("/backups/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(undoRes.status).toBe(200);
    const undoJson = (await undoRes.json()) as {
      restoredId: string;
      targetPath: string;
      safetyBackupId?: string;
    };
    expect(undoJson.restoredId).toBe(backupsJson.backups[0]?.id);
    expect(undoJson.targetPath).toBe("demo.txt");
    expect(undoJson.safetyBackupId).toBeTruthy();
    expect(readFileSync(join(cwd, "demo.txt"), "utf8")).toBe("initial\n");
  });

  it("coordinates async ask_user and live todo_write updates over HTTP/SSE control plane", async () => {
    const cwd = makeTempDir("tau-server-todo-ask-");
    const todos = new TodoStore();
    const askUser = new AskUserCoordinator({ timeoutMs: 5_000 });

    let turn = 0;
    let receivedAnswerText = "";
    const provider: LLMProvider = {
      name: "mock-collab-server",
      async *stream(params) {
        turn++;
        if (turn === 1) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "m",
              timestamp: 1,
              content: [
                {
                  type: "tool_use",
                  id: "todo_1",
                  name: "todo_write",
                  input: {
                    todos: [
                      { id: "p1", content: "Confirm target format", status: "in_progress" },
                      { id: "p2", content: "Generate summary", status: "pending" },
                    ],
                  },
                },
                {
                  type: "tool_use",
                  id: "ask_1",
                  name: "ask_user",
                  input: {
                    question: "Choose output format",
                    options: ["Markdown", "JSON"],
                    allowFreeText: true,
                  },
                },
              ],
            },
          };
          return;
        }
        const last = params.messages[params.messages.length - 1];
        const askResult = last?.content.find(
          (b): b is Extract<typeof b, { type: "tool_result" }> =>
            b.type === "tool_result" && b.toolUseId === "ask_1"
        );
        receivedAnswerText = askResult?.content ?? "";
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "m",
            timestamp: 2,
            content: [{ type: "text", text: `Format chosen: ${receivedAnswerText}` }],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "m",
      systemPrompt: "sys",
      cwd,
      tools: [
        createTodoWriteTool({ store: todos }),
        createAskUserTool({ onAsk: askUser.createHandler() }),
      ],
    });

    const app = createTauApp({ agent, cwd, model: "m", provider: "mock", todos, askUser });

    const runRes = await app.request("/sessions/default/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Start planning", async: true }),
    });
    expect(runRes.status).toBe(202);

    // Wait for ask_user to suspend with a pending question
    const deadline = Date.now() + 2_000;
    while (askUser.pendingCount === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(askUser.pendingCount).toBe(1);

    // GET /sessions/default/todos reflects the todo_write call
    const todosRes = await app.request("/sessions/default/todos");
    expect(todosRes.status).toBe(200);
    const todosJson = (await todosRes.json()) as {
      todos: Array<{ id: string; content: string; status: string }>;
    };
    expect(todosJson.todos).toHaveLength(2);
    expect(todosJson.todos[0]?.id).toBe("p1");

    // Answer the pending question via POST /sessions/default/ask
    const [pendingQ] = askUser.listPending();
    const askRes = await app.request("/sessions/default/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ askId: pendingQ!.askId, answer: "Markdown" }),
    });
    expect(askRes.status).toBe(200);

    // Wait for run completion
    const finishDeadline = Date.now() + 2_000;
    while (agent.isRunning() && Date.now() < finishDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(receivedAnswerText).toBe("User answer: Markdown");
    expect(askUser.pendingCount).toBe(0);
  });

  it("exposes GET/POST /sessions/:id/commands, propagates SSE error code, and marks approval timeouts as APPROVAL_TIMEOUT", async () => {
    const cwd = makeTempDir("tau-server-commands-");
    const extensions = new ExtensionRegistry();
    await extensions.useScoped((api) => {
      api.registerCommand({
        name: "status",
        description: "Print quick status",
        handler: (_args, ctx) => ({ output: `mode=${ctx.mode}, model=${ctx.model}` }),
      });
      api.registerCommand({
        name: "ask-llm",
        description: "Expand prompt and run",
        handler: (args) => ({ prompt: `Expanded: ${args}` }),
      });
    });

    const receivedPrompts: string[] = [];
    const provider: LLMProvider = {
      name: "mock-cmd-provider",
      async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
        const last = params.messages[params.messages.length - 1];
        const text =
          last?.content
            .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join("") ?? "";
        receivedPrompts.push(text);
        if (text === "trigger-rate-limit") {
          yield {
            type: "error",
            error: new TauError("PROVIDER_RATE_LIMIT", "Rate limited", { status: 429 }),
          };
          return;
        }
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "m",
            timestamp: Date.now(),
            content: [{ type: "text", text: "ok" }],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "m",
      systemPrompt: "sys",
      cwd,
      extensions,
    });
    const app = createTauApp({ agent, cwd, model: "m", provider: "mock" });

    // 1. GET /sessions/default/commands lists extension commands
    const listRes = await app.request("/sessions/default/commands");
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      commands: Array<{ name: string; description: string; source: string }>;
    };
    expect(listJson.commands.map((c) => c.name)).toEqual(["status", "ask-llm"]);

    // 2. POST /sessions/default/commands executes local output command
    const statusRes = await app.request("/sessions/default/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "status" }),
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      command: "status",
      output: "mode=code, model=m",
      dispatched: false,
    });

    // 3. POST /sessions/default/commands dispatches prompt-expansion command asynchronously
    const expandRes = await app.request("/sessions/default/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "ask-llm", args: "hello" }),
    });
    expect(expandRes.status).toBe(202);
    const expandDeadline = Date.now() + 2_000;
    while (agent.isRunning() && Date.now() < expandDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(receivedPrompts).toContain("Expanded: hello");

    // 4. Structured error code is forwarded on SSE error envelope
    const sseAc = new AbortController();
    const sseRes = await app.request("/sessions/default/events", { signal: sseAc.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    const errRunRes = await app.request("/sessions/default/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "trigger-rate-limit", async: true }),
    });
    expect(errRunRes.status).toBe(202);

    let sseBuffer = "";
    try {
      const errDeadline = Date.now() + 2_000;
      while (!sseBuffer.includes("event: error") && Date.now() < errDeadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      sseAc.abort();
      await reader.cancel().catch(() => {});
    }
    expect(sseBuffer).toContain("event: error");
    expect(sseBuffer).toContain('"code":"PROVIDER_RATE_LIMIT"');

    // 5. ApprovalCoordinator.createApprovalHandler() signals APPROVAL_TIMEOUT on timeout
    const timeoutCoordinator = new ApprovalCoordinator({ timeoutMs: 40 });
    const handler = timeoutCoordinator.createApprovalHandler();
    await expect(
      handler(
        {
          toolName: "write",
          riskLevel: "write",
          summary: "write x.txt",
          reason: "test",
          details: "x.txt",
        },
        new AbortController().signal
      )
    ).rejects.toMatchObject({
      name: "TauError",
      code: "APPROVAL_TIMEOUT",
    });
  });
});
