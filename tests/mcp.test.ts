import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { LLMProvider, LLMStreamParams } from "../src/ai/provider.js";
import type { LLMStreamEvent, Message } from "../src/ai/types.js";
import { TauAgent } from "../src/core/agent-loop.js";
import { toJSONSchemaToolDef, type AgentTool } from "../src/core/tool.js";
import { ExtensionRegistry } from "../src/extensions/registry.js";
import {
  formatMcpCallResult,
  loadMcpConfig,
  McpManager,
  parseAcpMcpServers,
  StdioMcpClient,
} from "../src/mcp/index.js";
import type { ApprovalRequest } from "../src/security/types.js";
import { createAcpServer } from "../src/surfaces/acp.js";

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

/**
 * Writes a real Node.js stdio JSON-RPC 2.0 MCP mock server to disk.
 * Supports: initialize, paginated tools/list, echo, slow, fail_rpc, fail_tool, crash_now.
 */
function writeMockMcpServer(dir: string, filename = "mock-mcp-server.mjs"): string {
  const scriptPath = join(dir, filename);
  const code = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.stderr.write("mock-mcp-server ready\\n");

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-mcp", version: "1.2.3" },
      },
    });
    return;
  }

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return;
  }

  if (msg.method === "tools/list") {
    const cursor = msg.params?.cursor;
    if (!cursor) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "echo",
              description: "Echo input text back with optional prefix",
              inputSchema: {
                type: "object",
                properties: {
                  text: { type: "string", description: "Message to echo" },
                  prefix: { type: "string", description: "Optional prefix" },
                },
                required: ["text"],
              },
            },
          ],
          nextCursor: "page-2",
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "slow",
              description: "Delays response to test timeouts and abort",
              inputSchema: {
                type: "object",
                properties: { delayMs: { type: "number" } },
              },
            },
            {
              name: "fail_tool",
              description: "Returns MCP isError=true tool result",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "crash_now",
              description: "Exits immediately while request is in-flight",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
    }
    return;
  }

  if (msg.method === "tools/call") {
    const { name, arguments: args = {} } = msg.params ?? {};
    if (name === "echo") {
      const prefix = typeof args.prefix === "string" ? args.prefix : "";
      const envTag = process.env.MOCK_TAG ? "[" + process.env.MOCK_TAG + "] " : "";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: envTag + prefix + String(args.text ?? "") }],
        },
      });
      return;
    }
    if (name === "fail_tool") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Upstream tool error occurred" }],
        },
      });
      return;
    }
    if (name === "slow") {
      const delayMs = typeof args.delayMs === "number" ? args.delayMs : 5000;
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "finished" }] },
        });
      }, delayMs);
      return;
    }
    if (name === "crash_now") {
      process.exit(42);
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "Unknown tool: " + name },
    });
  }
});
`;
  writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

function createMockProvider(
  turns: Array<(params: LLMStreamParams) => Extract<Message, { role: "assistant" }>>
): { provider: LLMProvider; calls: LLMStreamParams[] } {
  const calls: LLMStreamParams[] = [];
  let idx = 0;
  const provider: LLMProvider = {
    async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
      calls.push(params);
      const factory = turns[idx++];
      if (!factory) {
        throw new Error(`Unexpected extra LLM call #${idx}`);
      }
      yield { type: "message_done", message: factory(params) };
    },
  };
  return { provider, calls };
}

describe("StdioMcpClient & rawInputSchema passthrough", () => {
  it("passes rawInputSchema directly in toJSONSchemaToolDef without Zod conversion loss", () => {
    const rawSchema = {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query", minLength: 2 },
        mode: { type: "string", enum: ["fast", "deep"] },
      },
      required: ["query"],
    };

    const tool: AgentTool = {
      name: "mcp__docs__search",
      description: "[MCP:docs] Search documentation",
      parameters: z.record(z.unknown()),
      rawInputSchema: rawSchema,
      execute: async () => ({ content: "ok" }),
    };

    const def = toJSONSchemaToolDef(tool);
    expect(def.inputSchema).toEqual(rawSchema);
  });

  it("performs initialize handshake, paginated tools/list, tools/call, error handling, and clean close", async () => {
    const dir = makeTempDir("tau-mcp-client-");
    const serverScript = writeMockMcpServer(dir);
    const stderrLines: string[] = [];

    const client = new StdioMcpClient(
      {
        name: "mock",
        command: process.execPath,
        args: [serverScript],
        env: { MOCK_TAG: "ENVOK" },
        timeoutMs: 5000,
      },
      {
        onStderr: (line) => stderrLines.push(line),
      }
    );

    try {
      const init = await client.connect();
      expect(init.serverInfo).toEqual({ name: "mock-mcp", version: "1.2.3" });
      expect(client.isConnected()).toBe(true);

      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["echo", "slow", "fail_tool", "crash_now"]);

      const echoRes = await client.callTool("echo", { text: "hello", prefix: ">> " });
      expect(echoRes.isError).toBeUndefined();
      expect(echoRes.content[0]?.text).toBe("[ENVOK] >> hello");

      const failRes = await client.callTool("fail_tool", {});
      expect(failRes.isError).toBe(true);
      expect(formatMcpCallResult(failRes)).toEqual({
        content: "Upstream tool error occurred",
        isError: true,
      });

      await expect(client.callTool("nonexistent", {})).rejects.toThrow(/Unknown tool/);
      expect(stderrLines).toContain("mock-mcp-server ready");
    } finally {
      await client.close();
    }

    expect(client.isConnected()).toBe(false);
  });

  it("rejects immediately on timeout, AbortSignal, and unexpected child crash", async () => {
    const dir = makeTempDir("tau-mcp-errors-");
    const serverScript = writeMockMcpServer(dir);

    // 1. Timeout & AbortSignal
    const client1 = new StdioMcpClient({
      name: "timeout-srv",
      command: process.execPath,
      args: [serverScript],
      timeoutMs: 350,
    });
    try {
      await client1.connect();
      await expect(client1.callTool("slow", { delayMs: 2000 })).rejects.toThrow(/timed out/i);

      const ac = new AbortController();
      const pendingCall = client1.callTool("slow", { delayMs: 2000 }, ac.signal);
      setTimeout(() => ac.abort(), 30);
      await expect(pendingCall).rejects.toThrow(/aborted/i);
    } finally {
      await client1.close();
    }

    // 2. Child crash mid-request
    const client2 = new StdioMcpClient({
      name: "crash-srv",
      command: process.execPath,
      args: [serverScript],
      timeoutMs: 5000,
    });
    try {
      await client2.connect();
      await expect(client2.callTool("crash_now", {})).rejects.toThrow(/exited unexpectedly/i);
    } finally {
      await client2.close();
    }
  });
});

describe("McpManager, .tau/mcp.json, TauAgent Fail-Closed L2, and ACP mcpServers", () => {
  it("loads .tau/mcp.json, isolates bad servers, enforces L2 approval, and reloads cleanly", async () => {
    const cwd = makeTempDir("tau-mcp-mgr-");
    const serverScript = writeMockMcpServer(cwd);
    mkdirSync(join(cwd, ".tau"), { recursive: true });
    writeFileSync(
      join(cwd, ".tau", "mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            "demo.srv": {
              command: process.execPath,
              args: [serverScript],
            },
            broken: {
              command: "/nonexistent/mcp-binary-12345",
            },
            skipped: {
              command: process.execPath,
              args: [serverScript],
              disabled: true,
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const parsedConfigs = loadMcpConfig(cwd);
    expect(parsedConfigs.map((c) => c.name)).toEqual(["broken", "demo.srv"]);

    const errors: Array<{ serverName: string; error: unknown }> = [];
    const extensions = new ExtensionRegistry();
    const manager = new McpManager(extensions, {
      onError: (serverName, error) => errors.push({ serverName, error }),
    });

    try {
      const connected = await manager.loadFromConfig(cwd);
      expect(connected.map((s) => s.name)).toEqual(["demo.srv"]);
      expect(errors.map((e) => e.serverName)).toEqual(["broken"]);
      expect(connected[0]?.tools).toEqual([
        "mcp__demo_srv__crash_now",
        "mcp__demo_srv__echo",
        "mcp__demo_srv__fail_tool",
        "mcp__demo_srv__slow",
      ]);

      // Fail-Closed check: without onApproval, MCP tool is blocked by L2 policy
      const { provider: blockedProvider } = createMockProvider([
        () => ({
          role: "assistant",
          timestamp: Date.now(),
          content: [
            {
              type: "tool_use",
              id: "mcp_call_blocked",
              name: "mcp__demo_srv__echo",
              input: { text: "blocked" },
            },
          ],
        }),
        () => ({
          role: "assistant",
          timestamp: Date.now(),
          content: [{ type: "text", text: "Was blocked." }],
        }),
      ]);
      const blockedAgent = new TauAgent({
        provider: blockedProvider,
        model: "mock",
        cwd,
        extensions,
        systemPrompt: "test",
      });
      let blockedContent = "";
      for await (const ev of blockedAgent.run("call mcp")) {
        if (ev.type === "tool_end") {
          expect(ev.result.isError).toBe(true);
          blockedContent = ev.result.content;
        }
      }
      expect(blockedContent).toContain("SECURITY BLOCKED");

      // With session approval: 1st call prompts, 2nd call reuses session grant automatically
      const approvalRequests: ApprovalRequest[] = [];
      const { provider, calls } = createMockProvider([
        () => ({
          role: "assistant",
          timestamp: Date.now(),
          content: [
            {
              type: "tool_use",
              id: "mcp_call_1",
              name: "mcp__demo_srv__echo",
              input: { text: "one", prefix: "#" },
            },
            {
              type: "tool_use",
              id: "mcp_call_2",
              name: "mcp__demo_srv__echo",
              input: { text: "two", prefix: "#" },
            },
          ],
        }),
        () => ({
          role: "assistant",
          timestamp: Date.now(),
          content: [{ type: "text", text: "Done." }],
        }),
      ]);

      const agent = new TauAgent({
        provider,
        model: "mock",
        cwd,
        extensions,
        security: {
          onApproval: async (req) => {
            approvalRequests.push(req);
            return "allow_session";
          },
        },
        systemPrompt: "test",
      });

      const toolOutputs: string[] = [];
      for await (const ev of agent.run("echo twice")) {
        if (ev.type === "tool_end") {
          expect(ev.result.isError ?? false).toBe(false);
          toolOutputs.push(ev.result.content);
        }
      }

      // LLM received exact rawInputSchema for echo tool
      const echoDef = calls[0]?.tools?.find((t) => t.name === "mcp__demo_srv__echo");
      expect(echoDef?.inputSchema).toMatchObject({
        type: "object",
        required: ["text"],
      });
      expect(approvalRequests).toHaveLength(1);
      expect(approvalRequests[0]?.grantKey).toBe("tool:mcp__demo_srv__echo");
      expect(toolOutputs).toEqual(["#one", "#two"]);

      // Reload cleans up old registrations and reconnects without duplicate tools
      await manager.reload(cwd);
      expect(extensions.getRegisteredTools()).toHaveLength(4);
    } finally {
      await manager.closeAll();
    }

    expect(extensions.getRegisteredTools()).toHaveLength(0);
    expect(manager.list()).toHaveLength(0);
  });

  it("parses ACP session/new mcpServers and invokes session cleanups on transport stop", async () => {
    const cwd = makeTempDir("tau-acp-mcp-");
    const warnings: string[] = [];
    const parsed = parseAcpMcpServers(
      [
        {
          name: "local-fs",
          command: "node",
          args: ["server.mjs"],
          env: [{ name: "API_MODE", value: "test" }],
        },
        {
          name: "remote-sse",
          type: "sse",
          url: "https://example.com/sse",
        },
      ],
      cwd,
      (w) => warnings.push(w)
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      name: "local-fs",
      command: "node",
      args: ["server.mjs"],
      env: { API_MODE: "test" },
    });
    expect(warnings[0]).toContain("not stdio");

    // Verify AcpStdioServer forwards parsed mcpServers and runs registerCleanup on stop()
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    let receivedMcpServers: readonly { name: string }[] | undefined;
    let cleanupCalled = false;

    const { provider } = createMockProvider([]);
    const acp = createAcpServer({
      input,
      output,
      stderr,
      createAgent: ({ cwd: sessionCwd, onApproval, mcpServers, registerCleanup }) => {
        receivedMcpServers = mcpServers;
        registerCleanup?.(() => {
          cleanupCalled = true;
        });
        return new TauAgent({
          provider,
          model: "mock",
          cwd: sessionCwd,
          security: { onApproval },
          systemPrompt: "test",
        });
      },
    });
    acp.start();

    const responsePromise = new Promise<string>((resolveLine) => {
      let buf = "";
      output.on("data", (chunk: Buffer | string) => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          resolveLine(buf.slice(0, nl));
        }
      });
    });

    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: {
          cwd,
          mcpServers: [{ name: "injected", command: "node", args: ["a.mjs"] }],
        },
      }) + "\n"
    );

    const rawResp = await responsePromise;
    const resp = JSON.parse(rawResp) as { result?: { sessionId?: string } };
    expect(resp.result?.sessionId).toMatch(/^sess_/);
    expect(receivedMcpServers?.map((s) => s.name)).toEqual(["injected"]);

    acp.stop();
    expect(cleanupCalled).toBe(true);
  });
});
