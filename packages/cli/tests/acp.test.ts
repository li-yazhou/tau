import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ContentBlock, LLMProvider, LLMStreamEvent, LLMStreamParams, Message } from "@tau/ai";
import { defineTool, ExtensionRegistry, JsonlSessionStore, TauAgent } from "@tau/core";
import {
  createBashTool,
  editTool,
  LocalExecutor,
  ModelRegistry,
  readTool,
  writeTool,
} from "@tau/agent";
import { createAcpServer, type AcpStdioServer } from "@tau/cli";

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

  it("advertises ACP v2 capabilities, modes, models, available_commands_update, and supports set_mode/set_model + slash commands", async () => {
    const fastProvider = scriptedProvider([
      () => [
        { type: "text_delta", delta: "Fast model reply" },
        doneMsg([{ type: "text", text: "Fast model reply" }]),
      ],
    ]);
    const proProvider = scriptedProvider([
      () => [
        { type: "text_delta", delta: "Pro model reply" },
        doneMsg([{ type: "text", text: "Pro model reply" }]),
      ],
    ]);

    const models = new ModelRegistry(
      {
        defaultProfile: "fast",
        routing: {},
        sources: [],
        envOverrides: [],
        implicit: false,
        warnings: [],
        profiles: {
          fast: {
            name: "fast",
            adapter: "openai",
            provider: "openai-compatible",
            model: "model-fast",
            apiKeyEnvs: [],
            keyOptional: true,
            contextWindow: 128_000,
          },
          pro: {
            name: "pro",
            adapter: "openai",
            provider: "openai-compatible",
            model: "model-pro",
            reasoningEffort: "high",
            apiKeyEnvs: [],
            keyOptional: true,
            contextWindow: 200_000,
          },
        },
      },
      {
        providerFactory: ({ profile }) =>
          profile.model === "model-pro" ? proProvider : fastProvider,
      }
    );

    let createdAgent: TauAgent | undefined;
    const harness = new AcpTestHarness(({ cwd, onApproval }) => {
      const def = models.resolve("fast");
      createdAgent = new TauAgent({
        ...def,
        systemPrompt: "sys",
        cwd,
        tools: [writeTool],
        security: { onApproval },
      });
      return { agent: createdAgent, models };
    });

    try {
      // 1. initialize advertises loadSession, image, and remote MCP capabilities
      const initRes = await harness.request(1, "initialize", { protocolVersion: 1 });
      const caps = (initRes.result as { agentCapabilities: Record<string, unknown> })
        .agentCapabilities;
      expect(caps["loadSession"]).toBe(true);
      expect(caps["promptCapabilities"]).toMatchObject({ image: true, embeddedContext: true });
      expect(caps["mcpCapabilities"]).toMatchObject({ http: true, sse: true });

      // 2. session/new returns modes + models and pushes available_commands_update
      const newRes = await harness.request(2, "session/new", { cwd: workDir });
      const newResult = newRes.result as {
        sessionId: string;
        modes: { currentModeId: string; availableModes: Array<{ id: string }> };
        models: { currentModelId: string; availableModels: Array<{ modelId: string }> };
      };
      const sessionId = newResult.sessionId;
      expect(newResult.modes.currentModeId).toBe("code");
      expect(newResult.modes.availableModes.map((m) => m.id)).toEqual(["code", "plan"]);
      expect(newResult.models.currentModelId).toBe("fast");
      expect(newResult.models.availableModels.map((m) => m.modelId)).toEqual(["fast", "pro"]);

      const cmdFrame = await harness.waitFor(
        (f) =>
          f.method === "session/update" &&
          (f.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate ===
            "available_commands_update"
      );
      const commands = (
        cmdFrame.params as { update: { availableCommands: Array<{ name: string }> } }
      ).update.availableCommands;
      expect(commands.map((c) => c.name)).toEqual(
        expect.arrayContaining(["plan", "code", "compact", "undo", "context", "stats"])
      );

      // 3. session/set_mode toggles plan/code and emits current_mode_update
      const modeRes = await harness.request(3, "session/set_mode", {
        sessionId,
        modeId: "plan",
      });
      expect(modeRes.result).toEqual({});
      expect(createdAgent?.getMode()).toBe("plan");
      await harness.waitFor(
        (f) =>
          f.method === "session/update" &&
          (f.params as { update?: { sessionUpdate?: string; currentModeId?: string } })?.update
            ?.sessionUpdate === "current_mode_update" &&
          (f.params as { update?: { currentModeId?: string } })?.update?.currentModeId === "plan"
      );

      // Rejects invalid modeId
      const badMode = await harness.request(4, "session/set_mode", {
        sessionId,
        modeId: "yolo",
      });
      expect(badMode.error?.code).toBe(-32602);

      // 4. session/set_model switches to `pro` profile
      const modelRes = await harness.request(5, "session/set_model", {
        sessionId,
        modelId: "pro",
      });
      expect(modelRes.result).toEqual({});
      expect(createdAgent?.getModelState().model).toBe("model-pro");

      const promptRes = await harness.request(6, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "hello pro" }],
      });
      expect(promptRes.result).toEqual({ stopReason: "end_turn" });
      const proChunk = harness.received.find(
        (f) =>
          f.method === "session/update" &&
          (f.params as { update?: { content?: { text?: string } } })?.update?.content?.text ===
            "Pro model reply"
      );
      expect(proChunk).toBeDefined();

      // 5. Slash commands `/code` and `/stats` are handled natively without calling LLM
      const slashCode = await harness.request(7, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/code" }],
      });
      expect(slashCode.result).toEqual({ stopReason: "end_turn" });
      expect(createdAgent?.getMode()).toBe("code");

      const slashStats = await harness.request(8, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/stats" }],
      });
      expect(slashStats.result).toEqual({ stopReason: "end_turn" });
      const statsChunk = harness.received.find(
        (f) =>
          f.method === "session/update" &&
          String(
            (f.params as { update?: { content?: { text?: string } } })?.update?.content?.text ?? ""
          ).includes("Session stats")
      );
      expect(statsChunk).toBeDefined();
    } finally {
      harness.close();
    }
  });

  it("resumes persisted history via session/load with replay updates and forwards image prompt blocks", async () => {
    const receivedUserMessages: Message[][] = [];
    const sessionFile = (sid: string) => join(workDir, ".tau", "acp-sessions", `${sid}.jsonl`);

    // Phase 1: create session, run a turn with thinking + text, persist to JSONL, then close server
    const provider1 = scriptedProvider([
      (params) => {
        receivedUserMessages.push(params.messages);
        return [
          { type: "thinking_delta", delta: "Inspecting image." },
          { type: "text_delta", delta: "I see your PNG." },
          doneMsg([
            { type: "thinking", thinking: "Inspecting image." },
            { type: "text", text: "I see your PNG." },
          ]),
        ];
      },
    ]);

    const harness1 = new AcpTestHarness(({ sessionId, cwd, onApproval }) => {
      const store = new JsonlSessionStore(sessionFile(sessionId));
      return {
        agent: new TauAgent({
          provider: provider1,
          model: "vision-model",
          systemPrompt: "sys",
          cwd,
          sessionStore: store,
          security: { onApproval },
        }),
        persistedSessionExists: existsSync(sessionFile(sessionId)),
      };
    });

    let persistedSessionId = "";
    try {
      const newRes = await harness1.request(1, "session/new", { cwd: workDir });
      persistedSessionId = (newRes.result as { sessionId: string }).sessionId;

      const promptRes = await harness1.request(2, "session/prompt", {
        sessionId: persistedSessionId,
        prompt: [
          { type: "text", text: "Describe this" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
      });
      expect(promptRes.result).toEqual({ stopReason: "end_turn" });

      // Confirm image block reached LLM provider
      const firstUserMsg = receivedUserMessages[0]?.[0];
      expect(firstUserMsg?.role).toBe("user");
      expect(firstUserMsg?.content).toEqual(
        expect.arrayContaining([
          { type: "text", text: "Describe this" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ])
      );
    } finally {
      harness1.close();
    }

    // Phase 2: fresh AcpStdioServer loads the same sessionId and replays history to client
    const provider2 = scriptedProvider([
      (params) => {
        receivedUserMessages.push(params.messages);
        return [
          { type: "text_delta", delta: "Remembered previous turn." },
          doneMsg([{ type: "text", text: "Remembered previous turn." }]),
        ];
      },
    ]);

    const harness2 = new AcpTestHarness(({ sessionId, cwd, onApproval }) => {
      const path = sessionFile(sessionId);
      const store = new JsonlSessionStore(path);
      return {
        agent: new TauAgent({
          provider: provider2,
          model: "vision-model",
          systemPrompt: "sys",
          cwd,
          sessionStore: store,
          security: { onApproval },
        }),
        persistedSessionExists: existsSync(path),
      };
    });

    try {
      // Reject path traversal & unknown sessions
      const traversalRes = await harness2.request(1, "session/load", {
        sessionId: "../escape",
        cwd: workDir,
      });
      expect(traversalRes.error?.code).toBe(-32602);

      const missingRes = await harness2.request(2, "session/load", {
        sessionId: "sess_does_not_exist",
        cwd: workDir,
      });
      expect(missingRes.error?.code).toBe(-32602);

      // Load valid persisted session
      const loadRes = await harness2.request(3, "session/load", {
        sessionId: persistedSessionId,
        cwd: workDir,
      });
      expect(loadRes.error).toBeUndefined();

      const updates = harness2.received
        .filter((f) => f.method === "session/update")
        .map((f) => (f.params as { update: { sessionUpdate: string; content?: { text?: string } } }).update);
      expect(updates.some((u) => u.sessionUpdate === "user_message_chunk" && u.content?.text === "Describe this")).toBe(true);
      expect(updates.some((u) => u.sessionUpdate === "agent_thought_chunk" && u.content?.text === "Inspecting image.")).toBe(true);
      expect(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content?.text === "I see your PNG.")).toBe(true);

      // Follow-up turn receives restored prior conversation
      const followUp = await harness2.request(4, "session/prompt", {
        sessionId: persistedSessionId,
        prompt: [{ type: "text", text: "What did we discuss?" }],
      });
      expect(followUp.result).toEqual({ stopReason: "end_turn" });
      expect(receivedUserMessages[1]?.length).toBeGreaterThanOrEqual(3);
    } finally {
      harness2.close();
    }
  });

  it("advertises and executes extension slash commands (output and prompt expansion) over ACP", async () => {
    const receivedPrompts: string[] = [];
    const provider = scriptedProvider([
      (params) => {
        const last = params.messages[params.messages.length - 1];
        const text =
          last?.content
            .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join("") ?? "";
        receivedPrompts.push(text);
        return [
          { type: "text_delta", delta: `Expanded handled: ${text}` },
          doneMsg([{ type: "text", text: `Expanded handled: ${text}` }]),
        ];
      },
    ]);

    const extensions = new ExtensionRegistry();
    await extensions.useScoped((api) => {
      api.registerCommand({
        name: "ping",
        description: "Return immediate pong output",
        handler: (args) => ({ output: `pong:${args || "ok"}` }),
      });
      api.registerCommand({
        name: "review",
        description: "Expand into a review prompt",
        usage: "<target>",
        handler: (args) => ({ prompt: `Review target: ${args || "HEAD"}` }),
      });
    });

    const harness = new AcpTestHarness(({ cwd, onApproval }) => ({
      agent: new TauAgent({
        provider,
        model: "mock-model",
        systemPrompt: "sys",
        cwd,
        extensions,
        security: { onApproval },
      }),
    }));

    try {
      const newRes = await harness.request(1, "session/new", { cwd: workDir });
      const sessionId = (newRes.result as { sessionId: string }).sessionId;

      const cmdUpdate = harness.received.find(
        (f) =>
          f.method === "session/update" &&
          (f.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate ===
            "available_commands_update"
      );
      const available = (
        cmdUpdate?.params as {
          update: { availableCommands: Array<{ name: string; input?: { hint: string } }> };
        }
      )?.update.availableCommands;
      expect(available?.some((c) => c.name === "ping")).toBe(true);
      expect(available?.some((c) => c.name === "review" && c.input?.hint === "<target>")).toBe(true);

      // Pure output command does not hit LLM
      const pingRes = await harness.request(2, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/ping world" }],
      });
      expect(pingRes.result).toEqual({ stopReason: "end_turn" });
      expect(receivedPrompts).toHaveLength(0);
      const pingChunks = harness.received
        .filter((f) => f.method === "session/update")
        .map((f) => (f.params as { update: { sessionUpdate: string; content?: { text?: string } } }).update)
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => u.content?.text ?? "");
      expect(pingChunks.join("\n")).toContain("pong:world");

      // Prompt-expansion command dispatches expanded prompt to LLM
      const reviewRes = await harness.request(3, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/review src/index.ts" }],
      });
      expect(reviewRes.result).toEqual({ stopReason: "end_turn" });
      expect(receivedPrompts).toEqual(["Review target: src/index.ts"]);
    } finally {
      harness.close();
    }
  });
});
