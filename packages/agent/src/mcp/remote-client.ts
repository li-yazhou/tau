import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { TAU_VERSION, TauError } from "@tau/core";
import type {
  HttpMCPServerConfig,
  MCPCallToolResult,
  McpClient,
  MCPContentBlock,
  MCPGetPromptResult,
  MCPInitializeResult,
  MCPPromptDef,
  MCPPromptMessage,
  MCPResourceContent,
  MCPResourceDef,
  MCPServerInfo,
  MCPToolDef,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PAGINATION_PAGES = 20;
const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface RemoteMcpClientOptions {
  readonly clientInfo?: { readonly name: string; readonly version: string };
  /** Environment variable map for `${VAR}` header interpolation (defaults to `process.env`) */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Optional warning callback (never receives secret header values) */
  readonly onWarning?: (message: string) => void;
  /** Optional custom fetch function (useful for unit tests) */
  readonly fetch?: typeof fetch;
}

/**
 * Interpolates `${ENV_VAR}` placeholders in a string without exposing secret values in warnings.
 */
export function interpolateEnvTemplate(
  template: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): { readonly value: string; readonly missingVars: readonly string[] } {
  const missing: string[] = [];
  const value = template.replace(ENV_PLACEHOLDER_RE, (_match, varName: string) => {
    const resolved = env[varName];
    if (resolved === undefined) {
      if (!missing.includes(varName)) {
        missing.push(varName);
      }
      return "";
    }
    return resolved;
  });
  return { value, missingVars: missing };
}

/**
 * Resolves HTTP headers with `${ENV_VAR}` interpolation in memory.
 */
export function resolveMcpHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  onMissingEnv?: (headerName: string, varName: string) => void
): Record<string, string> {
  if (!headers) {
    return {};
  }
  const resolved: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(headers)) {
    const { value, missingVars } = interpolateEnvTemplate(rawVal, env);
    for (const varName of missingVars) {
      onMissingEnv?.(key, varName);
    }
    resolved[key] = value;
  }
  return resolved;
}

/**
 * Strips query parameters and credentials from an MCP URL before logging or displaying.
 */
export function sanitizeMcpEndpointUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function validateRemoteMcpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid remote MCP URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported remote MCP URL protocol "${parsed.protocol}"; expected "http:" or "https:".`
    );
  }
  return parsed;
}

function shouldFallbackToSse(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "number" && (code === 404 || code === 405 || code === 400 || code === 501)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(404|405|501)\b|Method Not Allowed|Not Found|SSE/i.test(msg);
}

/**
 * Official `@modelcontextprotocol/sdk`-backed Remote MCP Client.
 * - Supports Streamable HTTP (`type: "http"`) with automatic fallback to legacy SSE (`SSEClientTransport`).
 * - Supports explicit legacy SSE (`type: "sse"`).
 * - Resolves `${ENV_VAR}` header templates strictly in memory without leaking secrets to logs.
 */
export class RemoteMcpClient implements McpClient {
  readonly config: HttpMCPServerConfig;
  private readonly options: RemoteMcpClientOptions;
  private readonly defaultTimeoutMs: number;
  private client: Client | null = null;
  private transport: Transport | null = null;
  private connected = false;
  private closed = false;
  private activeTransportKind: "http" | "sse";
  private serverInfo?: MCPServerInfo;
  private capabilities?: Record<string, unknown>;

  constructor(config: HttpMCPServerConfig, options: RemoteMcpClientOptions = {}) {
    this.config = config;
    this.options = options;
    this.activeTransportKind = config.type;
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

  getActiveTransportKind(): "http" | "sse" {
    return this.activeTransportKind;
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.client !== null;
  }

  private buildRequestOptions(signal?: AbortSignal): {
    signal?: AbortSignal;
    timeout: number;
  } {
    return {
      timeout: this.defaultTimeoutMs,
      ...(signal ? { signal } : {}),
    };
  }

  private createSdkClient(): Client {
    return new Client(
      this.options.clientInfo ?? { name: "tau", version: TAU_VERSION },
      { capabilities: {} }
    );
  }

  private async connectWithTransport(
    transportKind: "http" | "sse",
    url: URL,
    headers: Record<string, string>,
    signal?: AbortSignal
  ): Promise<void> {
    const client = this.createSdkClient();
    const requestInit: RequestInit =
      Object.keys(headers).length > 0 ? { headers } : {};

    const transport: Transport =
      transportKind === "sse"
        ? new SSEClientTransport(url, {
            requestInit,
            ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
            ...(Object.keys(headers).length > 0
              ? {
                  eventSourceInit: {
                    fetch: (input, init) => {
                      const baseFetch = this.options.fetch ?? fetch;
                      const mergedHeaders = new Headers(init?.headers);
                      for (const [k, v] of Object.entries(headers)) {
                        mergedHeaders.set(k, v);
                      }
                      return baseFetch(input, { ...init, headers: mergedHeaders });
                    },
                  },
                }
              : {}),
          })
        : new StreamableHTTPClientTransport(url, {
            requestInit,
            ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
          });

    try {
      await client.connect(transport, this.buildRequestOptions(signal));
      this.client = client;
      this.transport = transport;
      this.activeTransportKind = transportKind;
    } catch (err) {
      await Promise.allSettled([client.close(), transport.close()]);
      throw err;
    }
  }

  async connect(signal?: AbortSignal): Promise<MCPInitializeResult> {
    if (this.connected && this.client) {
      return {
        protocolVersion: "2025-03-26",
        ...(this.capabilities ? { capabilities: this.capabilities } : {}),
        ...(this.serverInfo ? { serverInfo: this.serverInfo } : {}),
      };
    }

    this.closed = false;
    const url = validateRemoteMcpUrl(this.config.url);
    const headers = resolveMcpHeaders(this.config.headers, this.options.env, (headerName, varName) => {
      this.options.onWarning?.(
        `[tau:mcp] Server "${this.config.name}" header "${headerName}" references unset env var "\${${varName}}"`
      );
    });

    if (this.config.type === "sse") {
      await this.connectWithTransport("sse", url, headers, signal);
    } else {
      try {
        await this.connectWithTransport("http", url, headers, signal);
      } catch (primaryErr) {
        if (signal?.aborted || !shouldFallbackToSse(primaryErr)) {
          throw primaryErr;
        }
        this.options.onWarning?.(
          `[tau:mcp] Streamable HTTP failed for "${this.config.name}" (${sanitizeMcpEndpointUrl(this.config.url)}); falling back to legacy SSE transport.`
        );
        await this.connectWithTransport("sse", url, headers, signal);
      }
    }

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

  private requireClient(): Client {
    if (!this.client || !this.connected || this.closed) {
      throw new TauError(
        "MCP_DISCONNECTED",
        `Remote MCP server "${this.config.name}" is not connected`,
        { details: { server: this.config.name } }
      );
    }
    return this.client;
  }

  async listTools(signal?: AbortSignal): Promise<MCPToolDef[]> {
    const client = this.requireClient();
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
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<MCPCallToolResult> {
    const client = this.requireClient();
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
      ...(raw.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}),
    };
  }

  async listResources(signal?: AbortSignal): Promise<MCPResourceDef[]> {
    const client = this.requireClient();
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
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<MCPResourceContent[]> {
    const client = this.requireClient();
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
  }

  async listPrompts(signal?: AbortSignal): Promise<MCPPromptDef[]> {
    const client = this.requireClient();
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
  }

  async getPrompt(
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal
  ): Promise<MCPGetPromptResult> {
    const client = this.requireClient();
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
