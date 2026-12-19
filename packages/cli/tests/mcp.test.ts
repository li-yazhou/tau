import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { LLMProvider, LLMStreamEvent, LLMStreamParams, Message } from "@tau/ai";
import {
  ExtensionRegistry,
  TauAgent,
  toJSONSchemaToolDef,
  type AgentTool,
  type ApprovalRequest,
} from "@tau/core";
import {
  formatMcpCallResult,
  interpolateEnvTemplate,
  loadMcpConfig,
  McpManager,
  parseAcpMcpServers,
  RemoteMcpClient,
  resolveMcpHeaders,
  sanitizeMcpEndpointUrl,
  StdioMcpClient,
} from "@tau/agent";
import { createAcpServer } from "@tau/cli";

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
    name: "mcp-mock",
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
        errorCode: "TOOL_EXECUTION",
      });

      await expect(client.callTool("nonexistent", {})).rejects.toThrow(/Unknown tool/);
      expect(stderrLines).toContain("mock-mcp-server ready");
    } finally {
      await client.close();
    }

    expect(client.isConnected()).toBe(false);
    await expect(client.callTool("echo", { text: "after-close" })).rejects.toMatchObject({
      name: "TauError",
      code: "MCP_DISCONNECTED",
    });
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
          model: "mock",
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
          model: "mock",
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
          model: "mock",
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
          model: "mock",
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
            return "allow_session" as const;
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

  it("parses ACP session/new mcpServers (stdio + http/sse) and invokes session cleanups on transport stop", async () => {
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
          name: "remote-http",
          type: "http",
          url: "https://mcp.example.com/v1",
          headers: [{ name: "Authorization", value: "Bearer ${MCP_TOKEN}" }],
        },
        {
          name: "remote-sse",
          type: "sse",
          url: "https://example.com/sse",
        },
        {
          name: "broken-ws",
          type: "websocket",
        },
      ],
      cwd,
      (w) => warnings.push(w)
    );
    expect(parsed).toHaveLength(3);
    expect(parsed.find((s) => s.name === "local-fs")).toMatchObject({
      type: "stdio",
      name: "local-fs",
      command: "node",
      args: ["server.mjs"],
      env: { API_MODE: "test" },
    });
    expect(parsed.find((s) => s.name === "remote-http")).toMatchObject({
      type: "http",
      name: "remote-http",
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer ${MCP_TOKEN}" },
    });
    expect(parsed.find((s) => s.name === "remote-sse")).toMatchObject({
      type: "sse",
      name: "remote-sse",
      url: "https://example.com/sse",
    });
    expect(warnings[0]).toContain("unsupported transport");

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

/**
 * In-memory Streamable HTTP MCP server fetch stub (compatible with `@modelcontextprotocol/sdk`
 * `StreamableHTTPClientTransport`). Runs deterministically without binding OS TCP ports.
 */
function createMockStreamableHttpFetch(options: {
  readonly expectedAuth?: string;
  readonly onToolCall?: (name: string, args: Record<string, unknown>) => void;
  readonly onDelete?: () => void;
}): {
  readonly fetch: typeof fetch;
  readonly seenAuthHeaders: string[];
} {
  const seenAuthHeaders: string[] = [];
  const sessionId = "mcp-sess-test-1";

  const mockFetch: typeof fetch = async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    if (auth) {
      seenAuthHeaders.push(auth);
    }

    if (options.expectedAuth && auth !== options.expectedAuth) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }

    if (method === "DELETE") {
      options.onDelete?.();
      return new Response(null, { status: 204 });
    }

    if (method === "GET") {
      // Optional standalone SSE stream probe: return 405 so StreamableHTTPClientTransport stays in POST mode
      return new Response("Method Not Allowed", { status: 405 });
    }

    const bodyText = typeof init?.body === "string" ? init.body : "";
    const msg = JSON.parse(bodyText) as {
      id?: number | string;
      method: string;
      params?: Record<string, unknown>;
    };

    if (msg.method === "notifications/initialized" || msg.id === undefined) {
      return new Response(null, {
        status: 202,
        headers: { "mcp-session-id": sessionId },
      });
    }

    let result: unknown;
    switch (msg.method) {
      case "initialize":
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: "remote-docs-mcp", version: "2.0.0" },
        };
        break;
      case "tools/list":
        result = {
          tools: [
            {
              name: "search_docs",
              description: "Search remote documentation",
              inputSchema: {
                type: "object",
                properties: {
                  query: { type: "string" },
                },
                required: ["query"],
              },
            },
          ],
        };
        break;
      case "tools/call": {
        const name = String(msg.params?.["name"] ?? "");
        const args = (msg.params?.["arguments"] ?? {}) as Record<string, unknown>;
        options.onToolCall?.(name, args);
        result = {
          content: [{ type: "text", text: `remote-hit:${String(args["query"] ?? "")}` }],
        };
        break;
      }
      case "resources/list":
        result = {
          resources: [
            {
              uri: "docs://guide/getting-started",
              name: "Getting Started",
              description: "Quick start guide",
              mimeType: "text/markdown",
            },
          ],
        };
        break;
      case "resources/read":
        result = {
          contents: [
            {
              uri: String(msg.params?.["uri"] ?? ""),
              mimeType: "text/markdown",
              text: "# Getting Started\nWelcome to remote MCP docs.",
            },
          ],
        };
        break;
      case "prompts/list":
        result = {
          prompts: [
            {
              name: "summarize_doc",
              description: "Summarize a remote document",
              arguments: [{ name: "topic", required: true }],
            },
          ],
        };
        break;
      case "prompts/get":
        result = {
          description: "Summarize prompt",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Please summarize topic: ${String((msg.params?.["arguments"] as Record<string, string> | undefined)?.["topic"] ?? "general")}`,
              },
            },
          ],
        };
        break;
      default:
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Unknown method: ${msg.method}` },
          }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": sessionId } }
        );
    }

    return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      },
    });
  };

  return { fetch: mockFetch, seenAuthHeaders };
}

describe("Remote MCP (Streamable HTTP, env header interpolation, resources/prompts, Fail-Closed L2)", () => {
  it("interpolates `${ENV_VAR}` headers in memory and sanitizes endpoint URLs without leaking secrets", () => {
    const res = interpolateEnvTemplate("Bearer ${SECRET_TOKEN}-${MISSING_VAR}", {
      SECRET_TOKEN: "tok_12345",
    });
    expect(res.value).toBe("Bearer tok_12345-");
    expect(res.missingVars).toEqual(["MISSING_VAR"]);

    const missingLogs: string[] = [];
    const headers = resolveMcpHeaders(
      { Authorization: "Bearer ${SECRET_TOKEN}", "X-Opt": "${UNSET_KEY}" },
      { SECRET_TOKEN: "tok_12345" },
      (headerName, varName) => missingLogs.push(`${headerName}:${varName}`)
    );
    expect(headers["Authorization"]).toBe("Bearer tok_12345");
    expect(headers["X-Opt"]).toBe("");
    expect(missingLogs).toEqual(["X-Opt:UNSET_KEY"]);
    expect(missingLogs.join(" ")).not.toContain("tok_12345");

    expect(
      sanitizeMcpEndpointUrl("https://user:pass@mcp.example.com/v1?api_key=secret#frag")
    ).toBe("https://mcp.example.com/v1");
  });

  it("loads HTTP MCP from .tau/mcp.json, enforces L2 Fail-Closed approval, reads resources & prompts, and closes cleanly", async () => {
    const cwd = makeTempDir("tau-remote-mcp-");
    mkdirSync(join(cwd, ".tau"), { recursive: true });
    writeFileSync(
      join(cwd, ".tau", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          docs: {
            type: "http",
            url: "https://mcp.example.com/mcp?token=hidden-query",
            headers: {
              Authorization: "Bearer ${MCP_DOCS_TOKEN}",
            },
          },
        },
      }),
      "utf8"
    );

    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const stub = createMockStreamableHttpFetch({
      expectedAuth: "Bearer super-secret-token",
      onToolCall: (name, args) => toolCalls.push({ name, args }),
    });

    const loadedConfigs = loadMcpConfig(cwd);
    expect(loadedConfigs).toHaveLength(1);
    expect(loadedConfigs[0]).toMatchObject({
      type: "http",
      name: "docs",
      headers: { Authorization: "Bearer ${MCP_DOCS_TOKEN}" },
    });

    const extensions = new ExtensionRegistry();
    const manager = new McpManager(extensions, {
      env: { MCP_DOCS_TOKEN: "super-secret-token" },
      fetch: stub.fetch,
    });

    const connected = await manager.loadFromConfig(cwd);
    expect(connected).toHaveLength(1);
    expect(connected[0]).toMatchObject({
      name: "docs",
      transport: "http",
      endpoint: "https://mcp.example.com/mcp",
      serverInfo: { name: "remote-docs-mcp", version: "2.0.0" },
      tools: ["mcp__docs__search_docs"],
    });
    // Ensure query secret was stripped from reported endpoint
    expect(connected[0]?.endpoint).not.toContain("hidden-query");
    expect(stub.seenAuthHeaders.every((h) => h === "Bearer super-secret-token")).toBe(true);

    // Discovered resources & prompts
    expect(manager.listResources()).toHaveLength(1);
    expect(manager.listPrompts().map((p) => p.prompt.name)).toEqual(["summarize_doc"]);
    const promptRes = await manager.getPrompt("docs", "summarize_doc", { topic: "ACP" });
    expect(promptRes.messages[0]?.content.text).toContain("ACP");

    // Bridged remote tools & mcp_read_resource default to readOnly: false (Fail-Closed L2);
    // mcp_list_resources is strictly in-memory metadata listing (readOnly: true).
    const registered = extensions.getRegisteredTools();
    expect(registered.map((t) => t.name).sort()).toEqual([
      "mcp__docs__search_docs",
      "mcp_list_resources",
      "mcp_read_resource",
    ]);
    for (const t of registered) {
      expect(t.readOnly).toBe(t.name === "mcp_list_resources");
    }

    // 1. Deny via TauAgent Fail-Closed L2: remote server must NOT be invoked
    const approvalRequests: ApprovalRequest[] = [];
    const { provider: denyProvider } = createMockProvider([
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [
          {
            type: "tool_use",
            id: "tc_remote_1",
            name: "mcp__docs__search_docs",
            input: { query: "security" },
          },
        ],
      }),
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [{ type: "text", text: "Denied remote call." }],
      }),
    ]);

    const denyAgent = new TauAgent({
      provider: denyProvider,
      model: "mock",
      cwd,
      extensions,
      security: {
        onApproval: async (req) => {
          approvalRequests.push(req);
          return "deny" as const;
        },
      },
      systemPrompt: "test",
    });

    for await (const _ev of denyAgent.run("search remote docs")) {
      // consume
    }
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]?.toolName).toBe("mcp__docs__search_docs");
    expect(toolCalls).toHaveLength(0);

    // 2. Approve via TauAgent: both remote tool AND `mcp_read_resource` succeed
    const { provider: allowProvider } = createMockProvider([
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [
          {
            type: "tool_use",
            id: "tc_remote_2",
            name: "mcp__docs__search_docs",
            input: { query: "streams" },
          },
          {
            type: "tool_use",
            id: "tc_res_1",
            name: "mcp_read_resource",
            input: { server: "docs", uri: "docs://guide/getting-started" },
          },
        ],
      }),
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [{ type: "text", text: "Remote search and resource read done." }],
      }),
    ]);

    const allowAgent = new TauAgent({
      provider: allowProvider,
      model: "mock",
      cwd,
      extensions,
      security: { onApproval: async () => "allow_once" as const },
      systemPrompt: "test",
    });

    const toolOutputs: Record<string, string> = {};
    for await (const ev of allowAgent.run("search and read resource")) {
      if (ev.type === "tool_end") {
        toolOutputs[ev.name] = ev.result.content;
      }
    }
    expect(toolCalls).toEqual([{ name: "search_docs", args: { query: "streams" } }]);
    expect(toolOutputs["mcp__docs__search_docs"]).toBe("remote-hit:streams");
    expect(toolOutputs["mcp_read_resource"]).toContain("Welcome to remote MCP docs.");

    // 3. Graceful shutdown removes all bridged + resource tools
    await manager.closeAll();
    expect(manager.list()).toHaveLength(0);
    expect(extensions.getRegisteredTools()).toHaveLength(0);
  });

  it("rejects non-HTTP remote MCP URLs cleanly", async () => {
    const client = new RemoteMcpClient({
      type: "http",
      name: "bad-proto",
      url: "file:///etc/passwd",
    });
    await expect(client.connect()).rejects.toThrow(/Unsupported remote MCP URL protocol/);
  });
});
