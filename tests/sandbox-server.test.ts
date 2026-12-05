import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { LLMProvider, LLMStreamParams } from "../src/ai/provider.js";
import type { LLMStreamEvent } from "../src/ai/types.js";
import { TauAgent } from "../src/core/agent-loop.js";
import { SessionCompactor } from "../src/session/compactor.js";
import { ApprovalCoordinator } from "../src/surfaces/approval-coordinator.js";
import { createTauRequestHandler } from "../src/surfaces/server.js";
import { isValidSessionId, SessionManager } from "../src/surfaces/session-manager.js";
import {
  buildDockerRunArgs,
  createDefaultCommandExecutor,
  DockerExecutor,
  readTool,
  writeTool,
} from "../src/tools/index.js";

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
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        if (params.systemPrompt.includes("summarizing a coding agent conversation")) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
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
