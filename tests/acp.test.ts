import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { LLMProvider, LLMStreamParams } from "../src/ai/provider.js";
import type { ContentBlock, LLMStreamEvent, Message } from "../src/ai/types.js";
import { TauAgent } from "../src/core/agent-loop.js";
import { defineTool } from "../src/core/tool.js";
import { createAcpServer, type AcpStdioServer } from "../src/surfaces/acp.js";
import {
  createBashTool,
  editTool,
  LocalExecutor,
  readTool,
  writeTool,
} from "../src/tools/index.js";

interface RpcFrame {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

class AcpTestHarness {
  readonly clientToAgent = new PassThrough();
  readonly agentToClient = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received: RpcFrame[] = [];
  readonly server: AcpStdioServer;
  private outBuffer = "";
  private listeners: Array<(frame: RpcFrame) => void> = [];

  constructor(createAgent: Parameters<typeof createAcpServer>[0]["createAgent"]) {
    this.server = createAcpServer({
      input: this.clientToAgent,
      output: this.agentToClient,
      stderr: this.stderr,
      version: "0.1.0",
      createAgent,
    });

    this.agentToClient.setEncoding("utf8");
    this.agentToClient.on("data", (chunk: string) => {
      this.outBuffer += chunk;
      let idx: number;
      while ((idx = this.outBuffer.indexOf("\n")) !== -1) {
        const line = this.outBuffer.slice(0, idx).trim();
        this.outBuffer = this.outBuffer.slice(idx + 1);
        if (!line) continue;
        // Every stdout line must be strict valid JSON-RPC 2.0
        const frame = JSON.parse(line) as RpcFrame;
        expect(frame.jsonrpc).toBe("2.0");
        this.received.push(frame);
        for (const fn of [...this.listeners]) {
          fn(frame);
        }
      }
    });

    this.server.start();
  }

  send(frame: Record<string, unknown>): void {
    this.clientToAgent.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  }

  waitFor(predicate: (frame: RpcFrame) => boolean, timeoutMs = 5000): Promise<RpcFrame> {
    const existing = this.received.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.listeners = this.listeners.filter((l) => l !== onFrame);
        rejectPromise(new Error(`Timed out waiting for ACP frame after ${timeoutMs}ms`));
      }, timeoutMs);

      const onFrame = (frame: RpcFrame): void => {
        if (predicate(frame)) {
          clearTimeout(timer);
          this.listeners = this.listeners.filter((l) => l !== onFrame);
          resolvePromise(frame);
        }
      };

      this.listeners.push(onFrame);
    });
  }

  async request(id: number, method: string, params?: Record<string, unknown>): Promise<RpcFrame> {
    this.send({ id, method, ...(params ? { params } : {}) });
    return await this.waitFor((f) => f.id === id && f.method === undefined);
  }

  close(): void {
    this.server.stop();
    this.clientToAgent.end();
  }
}

function scriptedProvider(
  turns: Array<(params: LLMStreamParams) => LLMStreamEvent[]>
): LLMProvider {
  let idx = 0;
  return {
    name: "scripted-acp",
    async *stream(params: LLMStreamParams) {
      const handler = turns[idx++];
      if (!handler) {
        throw new Error(`Unexpected LLM call #${idx}`);
      }
      for (const ev of handler(params)) {
        if (params.signal.aborted) return;
        yield ev;
      }
    },
  };
}

function doneMsg(content: ContentBlock[]): LLMStreamEvent {
  const message: Extract<Message, { role: "assistant" }> = {
    role: "assistant",
    content,
    model: "test-model",
    timestamp: Date.now(),
  };
  return { type: "message_done", message };
}

describe("ACP Stdio Surface (src/surfaces/acp.ts)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "tau-acp-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("handles initialize, session/new, streaming thinking/text chunks, and L0 read tool", async () => {
    await writeFile(join(workDir, "hello.txt"), "hello from acp", "utf8");

    const provider = scriptedProvider([
      () => [
        { type: "thinking_delta", delta: "Let me read the file." },
        doneMsg([{ type: "tool_use", id: "call_r1", name: "read", input: { path: "hello.txt" } }]),
      ],
      () => [
        { type: "text_delta", delta: "File says: " },
        { type: "text_delta", delta: "hello from acp" },
        doneMsg([{ type: "text", text: "File says: hello from acp" }]),
      ],
    ]);

    const harness = new AcpTestHarness(({ cwd, onApproval }) => {
      return new TauAgent({
        provider,
        model: "test-model",
        systemPrompt: "sys",
        cwd,
        tools: [readTool],
        security: { onApproval },
      });
    });

    try {
      const initRes = await harness.request(1, "initialize", { protocolVersion: 1 });
      expect(initRes.result).toMatchObject({
        protocolVersion: 1,
        agentInfo: { name: "tau", version: "0.1.0" },
      });

      const sessRes = await harness.request(2, "session/new", { cwd: workDir });
      const sessionId = (sessRes.result as { sessionId: string }).sessionId;
      expect(sessionId).toMatch(/^sess_/);

      const promptRes = await harness.request(3, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Read hello.txt" }],
      });
      expect(promptRes.result).toEqual({ stopReason: "end_turn" });

      const updates = harness.received
        .filter((f) => f.method === "session/update")
        .map((f) => (f.params as { update: Record<string, unknown> }).update);

      expect(updates).toContainEqual({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Let me read the file." },
      });
      expect(updates).toContainEqual({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "File says: " },
      });
      expect(updates).toContainEqual({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hello from acp" },
      });

      const toolStart = updates.find((u) => u["sessionUpdate"] === "tool_call");
      expect(toolStart).toMatchObject({
        sessionUpdate: "tool_call",
        toolCallId: "call_r1",
        kind: "read",
        status: "in_progress",
      });

      const toolEnd = updates.find(
        (u) => u["sessionUpdate"] === "tool_call_update" && u["status"] === "completed"
      );
      expect(toolEnd).toMatchObject({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_r1",
        status: "completed",
      });
    } finally {
      harness.close();
    }
  });

  it("bridges ApprovalHandler to session/request_permission with allow_always session grants while hard-denying L3", async () => {
    await writeFile(join(workDir, "doc.txt"), "v1", "utf8");

    const provider = scriptedProvider([
      () => [
        doneMsg([
          // 1. write -> triggers session/request_permission -> client rejects
          { type: "tool_use", id: "w_deny", name: "write", input: { path: "doc.txt", content: "bad" } },
          // 2. write -> triggers session/request_permission -> client picks allow_always (`workspace:write`)
          { type: "tool_use", id: "w_allow", name: "write", input: { path: "doc.txt", content: "v2" } },
          // 3. edit -> auto-allowed by session grant (no 3rd permission prompt!), still creates backup
          { type: "tool_use", id: "e_auto", name: "edit", input: { path: "doc.txt", oldText: "v2", newText: "v3" } },
          // 4. L3 physical deletion -> hard-denied, NEVER sends session/request_permission!
          { type: "tool_use", id: "l3_rm", name: "bash", input: { command: "rm doc.txt" } },
        ]),
      ],
      () => [doneMsg([{ type: "text", text: "done" }])],
    ]);

    const harness = new AcpTestHarness(({ cwd, onApproval }) => {
      return new TauAgent({
        provider,
        model: "test-model",
        systemPrompt: "sys",
        cwd,
        tools: [readTool, writeTool, editTool, createBashTool({ executor: new LocalExecutor() })],
        security: { onApproval },
      });
    });

    try {
      const sessRes = await harness.request(1, "session/new", { cwd: workDir });
      const sessionId = (sessRes.result as { sessionId: string }).sessionId;

      const promptPromise = harness.request(2, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "test permissions" }],
      });

      // Wait for 1st permission request (`w_deny`) and reply `reject_once`
      const perm1 = await harness.waitFor(
        (f) =>
          f.method === "session/request_permission" &&
          ((f.params as { toolCall?: { toolCallId?: string } })?.toolCall?.toolCallId === "w_deny")
      );
      expect(perm1.id).toBeTypeOf("number");
      harness.send({
        id: perm1.id,
        result: { outcome: { outcome: "selected", optionId: "reject_once" } },
      });

      // Wait for 2nd permission request (`w_allow`) and reply `allow_always`
      const perm2 = await harness.waitFor(
        (f) =>
          f.method === "session/request_permission" &&
          ((f.params as { toolCall?: { toolCallId?: string } })?.toolCall?.toolCallId === "w_allow")
      );
      const options2 = (perm2.params as { options: Array<{ optionId: string }> }).options;
      expect(options2.map((o) => o.optionId)).toEqual(["allow_once", "allow_always", "reject_once"]);
      harness.send({
        id: perm2.id,
        result: { outcome: { outcome: "selected", optionId: "allow_always" } },
      });

      const promptRes = await promptPromise;
      expect(promptRes.result).toEqual({ stopReason: "end_turn" });

      // Only 2 permission requests were ever sent (none for e_auto, none for L3 rm!)
      const permRequests = harness.received.filter((f) => f.method === "session/request_permission");
      expect(permRequests).toHaveLength(2);

      // Final file is v3, still exists, and backups were created for both w_allow (v1) and e_auto (v2)
      expect(existsSync(join(workDir, "doc.txt"))).toBe(true);
      expect(await readFile(join(workDir, "doc.txt"), "utf8")).toBe("v3");
      const backupDirs = await readdir(join(workDir, ".tau/backups"));
      expect(backupDirs.length).toBe(2);
    } finally {
      harness.close();
    }
  });

  it("cancels an in-flight prompt via session/cancel and returns stopReason: cancelled", async () => {
    const slowReadTool = defineTool({
      name: "slow_read",
      description: "Waits until aborted",
      readOnly: true,
      parameters: z.object({}),
      execute(_args, ctx) {
        return new Promise((resolvePromise) => {
          ctx.onProgress?.("working...");
          const timer = setTimeout(() => resolvePromise({ content: "finished" }), 10_000);
          ctx.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolvePromise({ content: "aborted", isError: true });
            },
            { once: true }
          );
        });
      },
    });

    const provider = scriptedProvider([
      () => [doneMsg([{ type: "tool_use", id: "call_slow", name: "slow_read", input: {} }])],
    ]);

    const harness = new AcpTestHarness(({ cwd, onApproval }) => {
      return new TauAgent({
        provider,
        model: "test-model",
        systemPrompt: "sys",
        cwd,
        tools: [slowReadTool],
        security: { onApproval },
      });
    });

    try {
      const sessRes = await harness.request(1, "session/new", { cwd: workDir });
      const sessionId = (sessRes.result as { sessionId: string }).sessionId;

      const promptPromise = harness.request(2, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "run slow tool" }],
      });

      // Wait until tool progress arrives, then send ACP session/cancel notification
      await harness.waitFor(
        (f) =>
          f.method === "session/update" &&
          (f.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate ===
            "tool_call_update"
      );

      harness.send({ method: "session/cancel", params: { sessionId } });

      const promptRes = await promptPromise;
      expect(promptRes.result).toEqual({ stopReason: "cancelled" });
    } finally {
      harness.close();
    }
  });
});
