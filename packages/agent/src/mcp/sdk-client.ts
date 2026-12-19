import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { TAU_VERSION, TauError } from "@tau/core";
import type {
  MCPCallToolResult,
  McpClient,
  MCPContentBlock,
  MCPGetPromptResult,
  MCPInitializeResult,
  MCPPromptDef,
  MCPPromptMessage,
  MCPResourceContent,
  MCPResourceDef,
  MCPServerConfig,
  MCPServerInfo,
  MCPToolDef,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PAGINATION_PAGES = 20;

export interface SdkMcpClientBaseOptions {
  readonly serverName: string;
  readonly timeoutMs?: number;
  readonly clientInfo?: { readonly name: string; readonly version: string };
}

/**
 * Shared `@modelcontextprotocol/sdk` `Client` adapter powering both stdio and remote HTTP/SSE
 * MCP transports so pagination, capability inspection, cancellation, and error normalization
 * live in one place.
 */
export abstract class SdkMcpClientBase implements McpClient {
  abstract readonly config: MCPServerConfig;
  protected readonly serverName: string;
  protected readonly defaultTimeoutMs: number;
  protected readonly clientInfo: { readonly name: string; readonly version: string };
  protected client: Client | null = null;
  protected transport: Transport | null = null;
  protected connected = false;
  protected closed = false;
  protected serverInfo?: MCPServerInfo;
  protected capabilities?: Record<string, unknown>;

  constructor(options: SdkMcpClientBaseOptions) {
    this.serverName = options.serverName;
    this.defaultTimeoutMs =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    this.clientInfo = options.clientInfo ?? { name: "tau", version: TAU_VERSION };
  }

  getServerInfo(): MCPServerInfo | undefined {
    return this.serverInfo;
  }

  getCapabilities(): Record<string, unknown> | undefined {
    return this.capabilities;
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.client !== null;
  }

  abstract connect(signal?: AbortSignal): Promise<MCPInitializeResult>;

  protected createSdkClient(): Client {
    return new Client(this.clientInfo, { capabilities: {} });
  }

  protected buildRequestOptions(signal?: AbortSignal): {
    signal?: AbortSignal;
    timeout: number;
  } {
    return {
      timeout: this.defaultTimeoutMs,
      ...(signal ? { signal } : {}),
    };
  }

  protected async attachAndConnect(transport: Transport, signal?: AbortSignal): Promise<void> {
    const client = this.createSdkClient();
    try {
      await client.connect(transport, this.buildRequestOptions(signal));
      this.client = client;
      this.transport = transport;
    } catch (err) {
      await Promise.allSettled([client.close(), transport.close()]);
      throw this.normalizeSdkError(err, signal);
    }
  }

  protected finalizeConnection(): MCPInitializeResult {
    const versionInfo = this.client?.getServerVersion();
    if (versionInfo && typeof versionInfo.name === "string") {
      this.serverInfo = {
        name: versionInfo.name,
        ...(typeof versionInfo.version === "string" ? { version: versionInfo.version } : {}),
      };
    }
    const caps = this.client?.getServerCapabilities();
    if (caps && typeof caps === "object") {
      this.capabilities = caps as Record<string, unknown>;
    }
    this.connected = true;

    return {
      protocolVersion: "2025-03-26",
      ...(this.capabilities ? { capabilities: this.capabilities } : {}),
      ...(this.serverInfo ? { serverInfo: this.serverInfo } : {}),
    };
  }

  protected requireClient(): Client {
    if (!this.client || !this.connected || this.closed) {
      throw new TauError(
        "MCP_DISCONNECTED",
        `MCP server "${this.serverName}" is not connected`,
        { details: { server: this.serverName } }
      );
    }
    return this.client;
  }

  protected normalizeSdkError(err: unknown, signal?: AbortSignal): Error {
    if (signal?.aborted) {
      return new Error(`MCP request to "${this.serverName}" aborted`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (!this.closed && /connection closed/i.test(msg)) {
      this.connected = false;
      return new TauError(
        "MCP_DISCONNECTED",
        `MCP server "${this.serverName}" exited unexpectedly`,
        { details: { server: this.serverName }, cause: err }
      );
    }
    return err instanceof Error ? err : new Error(msg);
  }

  protected async runSdkCall<T>(fn: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const client = this.requireClient();
    try {
      return await fn(client);
    } catch (err) {
      throw this.normalizeSdkError(err, signal);
    }
  }

  async listTools(signal?: AbortSignal): Promise<MCPToolDef[]> {
    return this.runSdkCall(async (client) => {
      const tools: MCPToolDef[] = [];
      let cursor: string | undefined;

      for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
        const res = await client.listTools(
          cursor ? { cursor } : undefined,
          this.buildRequestOptions(signal)
        );
        for (const tool of res.tools ?? []) {
          if (!tool.name?.trim()) continue;
          tools.push({
            name: tool.name.trim(),
            ...(tool.description ? { description: tool.description } : {}),
            inputSchema:
              tool.inputSchema && typeof tool.inputSchema === "object"
                ? (tool.inputSchema as Record<string, unknown>)
                : { type: "object", properties: {} },
          });
        }
        if (res.nextCursor && res.nextCursor.length > 0) {
          cursor = res.nextCursor;
        } else {
          break;
        }
      }

      return tools;
    }, signal);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<MCPCallToolResult> {
    return this.runSdkCall(async (client) => {
      const raw = await client.callTool(
        { name, arguments: args },
        undefined,
        this.buildRequestOptions(signal)
      );
      const content = Array.isArray(raw.content)
        ? (raw.content as MCPContentBlock[])
        : [];
      return {
        content,
        ...(raw.isError === true ? { isError: true } : {}),
        ...(raw.structuredContent !== undefined
          ? { structuredContent: raw.structuredContent }
          : {}),
      };
    }, signal);
  }

  async listResources(signal?: AbortSignal): Promise<MCPResourceDef[]> {
    return this.runSdkCall(async (client) => {
      const resources: MCPResourceDef[] = [];
      let cursor: string | undefined;

      for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
        const res = await client.listResources(
          cursor ? { cursor } : undefined,
          this.buildRequestOptions(signal)
        );
        for (const item of res.resources ?? []) {
          if (!item.uri?.trim()) continue;
          resources.push({
            uri: item.uri.trim(),
            name: item.name?.trim() || item.uri.trim(),
            ...(item.description ? { description: item.description } : {}),
            ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          });
        }
        if (res.nextCursor && res.nextCursor.length > 0) {
          cursor = res.nextCursor;
        } else {
          break;
        }
      }

      return resources;
    }, signal);
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<MCPResourceContent[]> {
    return this.runSdkCall(async (client) => {
      const res = await client.readResource({ uri }, this.buildRequestOptions(signal));
      const items: MCPResourceContent[] = [];
      for (const block of res.contents ?? []) {
        const obj = block as { uri?: string; mimeType?: string; text?: string; blob?: string };
        items.push({
          uri: typeof obj.uri === "string" ? obj.uri : uri,
          ...(typeof obj.mimeType === "string" ? { mimeType: obj.mimeType } : {}),
          ...(typeof obj.text === "string" ? { text: obj.text } : {}),
          ...(typeof obj.blob === "string" ? { blob: obj.blob } : {}),
        });
      }
      return items;
    }, signal);
  }

  async listPrompts(signal?: AbortSignal): Promise<MCPPromptDef[]> {
    return this.runSdkCall(async (client) => {
      const prompts: MCPPromptDef[] = [];
      let cursor: string | undefined;

      for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
        const res = await client.listPrompts(
          cursor ? { cursor } : undefined,
          this.buildRequestOptions(signal)
        );
        for (const item of res.prompts ?? []) {
          if (!item.name?.trim()) continue;
          prompts.push({
            name: item.name.trim(),
            ...(item.description ? { description: item.description } : {}),
            ...(Array.isArray(item.arguments)
              ? {
                  arguments: item.arguments.map((a) => ({
                    name: a.name,
                    ...(a.description ? { description: a.description } : {}),
                    ...(a.required !== undefined ? { required: a.required } : {}),
                  })),
                }
              : {}),
          });
        }
        if (res.nextCursor && res.nextCursor.length > 0) {
          cursor = res.nextCursor;
        } else {
          break;
        }
      }

      return prompts;
    }, signal);
  }

  async getPrompt(
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal
  ): Promise<MCPGetPromptResult> {
    return this.runSdkCall(async (client) => {
      const res = await client.getPrompt(
        { name, ...(args ? { arguments: args } : {}) },
        this.buildRequestOptions(signal)
      );
      const messages: MCPPromptMessage[] = (res.messages ?? []).map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.content as MCPContentBlock,
      }));
      return {
        ...(res.description ? { description: res.description } : {}),
        messages,
      };
    }, signal);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    await Promise.allSettled([
      ...(client ? [client.close()] : []),
      ...(transport ? [transport.close()] : []),
    ]);
  }
}
