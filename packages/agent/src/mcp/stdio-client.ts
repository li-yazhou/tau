import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { TAU_VERSION, TauError } from "@tau/core";
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  MCPCallToolResult,
  McpClient,
  MCPContentBlock,
  MCPGetPromptResult,
  MCPInitializeResult,
  MCPPromptDef,
  MCPResourceContent,
  MCPResourceDef,
  MCPServerInfo,
  MCPToolDef,
  StdioMCPServerConfig,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_PAGINATION_PAGES = 20;

export interface StdioMcpClientOptions {
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly protocolVersion?: string;
  readonly onStderr?: (line: string) => void;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort: () => void;
}

/**
 * Minimal zero-dependency stdio JSON-RPC 2.0 MCP Client.
 * - Uses newline-delimited JSON framing over child process stdin/stdout.
 * - Guarantees zero hanging Promises: any child exit, spawn error, timeout, or AbortSignal
 *   immediately rejects all affected in-flight requests.
 */
export class StdioMcpClient implements McpClient {
  readonly config: StdioMCPServerConfig;
  private readonly options: StdioMcpClientOptions;
  private readonly defaultTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private closed = false;
  private connected = false;
  private serverInfo?: MCPServerInfo;
  private capabilities?: Record<string, unknown>;

  constructor(config: StdioMCPServerConfig, options: StdioMcpClientOptions = {}) {
    this.config = config;
    this.options = options;
    this.defaultTimeoutMs =
      config.timeoutMs !== undefined && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  getServerInfo(): MCPServerInfo | undefined {
    return this.serverInfo;
  }

  getCapabilities(): Record<string, unknown> | undefined {
    return this.capabilities;
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.child !== null;
  }

  async connect(signal?: AbortSignal): Promise<MCPInitializeResult> {
    if (this.connected) {
      return {
        protocolVersion: this.options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION,
        ...(this.serverInfo ? { serverInfo: this.serverInfo } : {}),
      };
    }

    this.closed = false;
    const child = spawn(this.config.command, [...(this.config.args ?? [])], {
      cwd: this.config.cwd,
      env: this.config.env ? { ...process.env, ...this.config.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      this.handleStdoutData(chunk);
    });

    child.stderr.on("data", (chunk: string) => {
      this.handleStderrData(chunk);
    });

    child.on("error", (err) => {
      this.connected = false;
      this.rejectAllPending(
        new TauError(
          "MCP_DISCONNECTED",
          `MCP server "${this.config.name}" process error: ${err.message}`,
          { cause: err, details: { server: this.config.name } }
        )
      );
    });

    child.on("exit", (code, sig) => {
      this.connected = false;
      if (this.child === child) {
        this.child = null;
      }
      const detail = sig ? `signal ${sig}` : `exit code ${code ?? "unknown"}`;
      this.rejectAllPending(
        new TauError(
          "MCP_DISCONNECTED",
          `MCP server "${this.config.name}" exited unexpectedly (${detail})`,
          { details: { server: this.config.name, code, signal: sig } }
        )
      );
    });

    try {
      const result = await this.request<MCPInitializeResult>(
        "initialize",
        {
          protocolVersion: this.options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: this.options.clientInfo ?? { name: "tau", version: TAU_VERSION },
        },
        signal
      );

      if (result && typeof result === "object") {
        if (result.serverInfo) {
          this.serverInfo = result.serverInfo;
        }
        if (result.capabilities && typeof result.capabilities === "object") {
          this.capabilities = result.capabilities;
        }
      }

      this.notify("notifications/initialized");
      this.connected = true;
      return result;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async listTools(signal?: AbortSignal): Promise<MCPToolDef[]> {
    const tools: MCPToolDef[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
      const raw = await this.request<{
        tools?: unknown[];
        nextCursor?: unknown;
      }>("tools/list", cursor ? { cursor } : {}, signal);

      const pageTools = Array.isArray(raw?.tools) ? raw.tools : [];
      for (const item of pageTools) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const name = typeof obj["name"] === "string" ? obj["name"].trim() : "";
        if (!name) continue;
        const description =
          typeof obj["description"] === "string" ? obj["description"] : undefined;
        const rawSchema = obj["inputSchema"];
        const inputSchema =
          rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema)
            ? (rawSchema as Record<string, unknown>)
            : { type: "object", properties: {} };

        tools.push({
          name,
          ...(description !== undefined ? { description } : {}),
          inputSchema,
        });
      }

      if (typeof raw?.nextCursor === "string" && raw.nextCursor.length > 0) {
        cursor = raw.nextCursor;
      } else {
        break;
      }
    }

    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<MCPCallToolResult> {
    const raw = await this.request<Record<string, unknown>>(
      "tools/call",
      { name, arguments: args },
      signal
    );

    const rawContent = Array.isArray(raw?.["content"]) ? raw["content"] : [];
    const content: MCPContentBlock[] = rawContent
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
      .map((item) => ({
        type: typeof item["type"] === "string" ? item["type"] : "text",
        ...(typeof item["text"] === "string" ? { text: item["text"] } : {}),
        ...(typeof item["mimeType"] === "string" ? { mimeType: item["mimeType"] } : {}),
        ...(typeof item["data"] === "string" ? { data: item["data"] } : {}),
        ...(typeof item["uri"] === "string" ? { uri: item["uri"] } : {}),
        ...(item["resource"] && typeof item["resource"] === "object"
          ? { resource: item["resource"] as NonNullable<MCPContentBlock["resource"]> }
          : {}),
      }));

    return {
      content,
      ...(typeof raw?.["isError"] === "boolean" ? { isError: raw["isError"] } : {}),
      ...(raw && "structuredContent" in raw
        ? { structuredContent: raw["structuredContent"] }
        : {}),
    };
  }

  async listResources(signal?: AbortSignal): Promise<MCPResourceDef[]> {
    const resources: MCPResourceDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
      const raw = await this.request<{ resources?: unknown[]; nextCursor?: unknown }>(
        "resources/list",
        cursor ? { cursor } : {},
        signal
      );
      const items = Array.isArray(raw?.resources) ? raw.resources : [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const uri = typeof obj["uri"] === "string" ? obj["uri"].trim() : "";
        if (!uri) continue;
        resources.push({
          uri,
          name: typeof obj["name"] === "string" && obj["name"].trim() ? obj["name"].trim() : uri,
          ...(typeof obj["description"] === "string" ? { description: obj["description"] } : {}),
          ...(typeof obj["mimeType"] === "string" ? { mimeType: obj["mimeType"] } : {}),
        });
      }
      if (typeof raw?.nextCursor === "string" && raw.nextCursor.length > 0) {
        cursor = raw.nextCursor;
      } else {
        break;
      }
    }
    return resources;
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<MCPResourceContent[]> {
    const raw = await this.request<{ contents?: unknown[] }>("resources/read", { uri }, signal);
    const items = Array.isArray(raw?.contents) ? raw.contents : [];
    const results: MCPResourceContent[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      results.push({
        uri: typeof obj["uri"] === "string" ? obj["uri"] : uri,
        ...(typeof obj["mimeType"] === "string" ? { mimeType: obj["mimeType"] } : {}),
        ...(typeof obj["text"] === "string" ? { text: obj["text"] } : {}),
        ...(typeof obj["blob"] === "string" ? { blob: obj["blob"] } : {}),
      });
    }
    return results;
  }

  async listPrompts(signal?: AbortSignal): Promise<MCPPromptDef[]> {
    const prompts: MCPPromptDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
      const raw = await this.request<{ prompts?: unknown[]; nextCursor?: unknown }>(
        "prompts/list",
        cursor ? { cursor } : {},
        signal
      );
      const items = Array.isArray(raw?.prompts) ? raw.prompts : [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const name = typeof obj["name"] === "string" ? obj["name"].trim() : "";
        if (!name) continue;
        const rawArgs = Array.isArray(obj["arguments"]) ? obj["arguments"] : undefined;
        prompts.push({
          name,
          ...(typeof obj["description"] === "string" ? { description: obj["description"] } : {}),
          ...(rawArgs
            ? {
                arguments: rawArgs
                  .filter((a): a is Record<string, unknown> => a !== null && typeof a === "object")
                  .filter((a) => typeof a["name"] === "string")
                  .map((a) => ({
                    name: a["name"] as string,
                    ...(typeof a["description"] === "string" ? { description: a["description"] } : {}),
                    ...(typeof a["required"] === "boolean" ? { required: a["required"] } : {}),
                  })),
              }
            : {}),
        });
      }
      if (typeof raw?.nextCursor === "string" && raw.nextCursor.length > 0) {
        cursor = raw.nextCursor;
      } else {
        break;
      }
    }
    return prompts;
  }

  async getPrompt(
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal
  ): Promise<MCPGetPromptResult> {
    const raw = await this.request<{ description?: unknown; messages?: unknown[] }>(
      "prompts/get",
      { name, ...(args ? { arguments: args } : {}) },
      signal
    );
    const rawMsgs = Array.isArray(raw?.messages) ? raw.messages : [];
    const messages = rawMsgs
      .filter((m): m is Record<string, unknown> => m !== null && typeof m === "object")
      .map((m) => ({
        role: (m["role"] === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: (m["content"] && typeof m["content"] === "object"
          ? m["content"]
          : { type: "text", text: "" }) as MCPContentBlock,
      }));
    return {
      ...(typeof raw?.description === "string" ? { description: raw.description } : {}),
      messages,
    };
  }

  request<T>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const child = this.child;
    if (this.closed || !child || child.killed || child.exitCode !== null) {
      return Promise.reject(
        new TauError("MCP_DISCONNECTED", `MCP server "${this.config.name}" is not running`, {
          details: { server: this.config.name },
        })
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new TauError("ABORTED", `MCP request "${method}" to "${this.config.name}" was aborted`, {
          details: { server: this.config.name, method },
        })
      );
    }

    const id = this.nextRequestId++;
    const frame: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort();
        this.sendCancelNotification(id, "Request timed out");
        rejectPromise(
          new Error(
            `MCP request "${method}" to "${this.config.name}" timed out after ${this.defaultTimeoutMs}ms`
          )
        );
      }, this.defaultTimeoutMs);
      timer.unref();

      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort();
        this.sendCancelNotification(id, "Aborted by caller");
        rejectPromise(
          new TauError("ABORTED", `MCP request "${method}" to "${this.config.name}" was aborted`, {
            details: { server: this.config.name, method },
          })
        );
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanupAbort = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };

      this.pending.set(id, {
        method,
        resolve: (value) => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
        cleanupAbort,
      });

      try {
        child.stdin.write(`${JSON.stringify(frame)}\n`, (err) => {
          if (err) {
            const entry = this.pending.get(id);
            if (!entry) return;
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.cleanupAbort();
            rejectPromise(
              new TauError(
                "MCP_DISCONNECTED",
                `Failed to write to MCP server "${this.config.name}": ${err.message}`,
                { cause: err, details: { server: this.config.name } }
              )
            );
          }
        });
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanupAbort();
        }
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const child = this.child;
    if (this.closed || !child || child.killed || child.exitCode !== null) {
      return;
    }
    const frame: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    try {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // Ignore write errors on notifications
    }
  }

  async close(): Promise<void> {
    if (this.closed && !this.child) {
      return;
    }
    this.closed = true;
    this.connected = false;
    this.rejectAllPending(
      new TauError("MCP_DISCONNECTED", `MCP client "${this.config.name}" closed`, {
        details: { server: this.config.name },
      })
    );

    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolveClose) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolveClose();
      };

      child.once("exit", finish);
      child.once("close", finish);

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited
        }
        finish();
      }, 1500);
      killTimer.unref();

      try {
        child.stdin.end();
      } catch {
        // Ignore stdin close errors
      }
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  }

  private sendCancelNotification(requestId: number, reason: string): void {
    this.notify("notifications/cancelled", { requestId, reason });
  }

  private handleStdoutData(chunk: string): void {
    this.stdoutBuffer += chunk;
    let nlIndex: number;
    while ((nlIndex = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = this.stdoutBuffer.slice(0, nlIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nlIndex + 1);
      if (line.length === 0) continue;
      this.handleRawFrame(line);
    }
  }

  private handleStderrData(chunk: string): void {
    if (!this.options.onStderr) return;
    this.stderrBuffer += chunk;
    let nlIndex: number;
    while ((nlIndex = this.stderrBuffer.indexOf("\n")) !== -1) {
      const line = this.stderrBuffer.slice(0, nlIndex).trimEnd();
      this.stderrBuffer = this.stderrBuffer.slice(nlIndex + 1);
      if (line.length > 0) {
        this.options.onStderr(line);
      }
    }
  }

  private handleRawFrame(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.options.onStderr?.(`[non-json stdout] ${line.slice(0, 200)}`);
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const msg = parsed as Partial<JsonRpcResponse> & { method?: unknown };

    // Ignore server-initiated notifications or requests we don't implement yet
    if (typeof msg.method === "string") {
      return;
    }

    if (typeof msg.id !== "number") {
      return;
    }

    const entry = this.pending.get(msg.id);
    if (!entry) {
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort();

    if (msg.error) {
      const code = typeof msg.error.code === "number" ? msg.error.code : -32603;
      const message =
        typeof msg.error.message === "string"
          ? msg.error.message
          : `JSON-RPC error (${code})`;
      entry.reject(
        new Error(`MCP "${this.config.name}" ${entry.method} failed (${code}): ${message}`)
      );
      return;
    }

    entry.resolve(msg.result);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort();
      entry.reject(error);
    }
  }
}
