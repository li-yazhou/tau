import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { SdkMcpClientBase } from "./sdk-client.js";
import type { HttpMCPServerConfig, MCPInitializeResult } from "./types.js";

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
export class RemoteMcpClient extends SdkMcpClientBase {
  readonly config: HttpMCPServerConfig;
  private readonly options: RemoteMcpClientOptions;
  private activeTransportKind: "http" | "sse";

  constructor(config: HttpMCPServerConfig, options: RemoteMcpClientOptions = {}) {
    super({
      serverName: config.name,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(options.clientInfo ? { clientInfo: options.clientInfo } : {}),
    });
    this.config = config;
    this.options = options;
    this.activeTransportKind = config.type;
  }

  getActiveTransportKind(): "http" | "sse" {
    return this.activeTransportKind;
  }

  private async connectWithTransport(
    transportKind: "http" | "sse",
    url: URL,
    headers: Record<string, string>,
    signal?: AbortSignal
  ): Promise<void> {
    const requestInit: RequestInit = Object.keys(headers).length > 0 ? { headers } : {};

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

    await this.attachAndConnect(transport, signal);
    this.activeTransportKind = transportKind;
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

    return this.finalizeConnection();
  }
}
