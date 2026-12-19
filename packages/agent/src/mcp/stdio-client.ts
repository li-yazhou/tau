import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SdkMcpClientBase } from "./sdk-client.js";
import type { MCPInitializeResult, StdioMCPServerConfig } from "./types.js";

export interface StdioMcpClientOptions {
  /** Called for each stderr line emitted by the MCP server subprocess */
  readonly onStderr?: (line: string) => void;
  readonly clientInfo?: { readonly name: string; readonly version: string };
}

function buildSubprocessEnv(overrides?: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") {
      env[k] = v;
    }
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      env[k] = v;
    }
  }
  return env;
}

/**
 * Official `@modelcontextprotocol/sdk`-backed stdio MCP client.
 * Replaces hand-rolled JSON-RPC framing while preserving stderr line forwarding,
 * clean subprocess teardown, and unified capability/pagination handling.
 */
export class StdioMcpClient extends SdkMcpClientBase {
  readonly config: StdioMCPServerConfig;
  private readonly options: StdioMcpClientOptions;

  constructor(config: StdioMCPServerConfig, options: StdioMcpClientOptions = {}) {
    super({
      serverName: config.name,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(options.clientInfo ? { clientInfo: options.clientInfo } : {}),
    });
    this.config = config;
    this.options = options;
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
    const transport = new StdioClientTransport({
      command: this.config.command,
      args: this.config.args ? [...this.config.args] : [],
      env: buildSubprocessEnv(this.config.env),
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      stderr: "pipe",
    });

    if (this.options.onStderr && transport.stderr) {
      let stderrBuf = "";
      transport.stderr.on("data", (chunk: Buffer | string) => {
        stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        while (true) {
          const nl = stderrBuf.indexOf("\n");
          if (nl === -1) break;
          const line = stderrBuf.slice(0, nl).replace(/\r$/, "").trim();
          stderrBuf = stderrBuf.slice(nl + 1);
          if (line) {
            this.options.onStderr?.(line);
          }
        }
      });
    }

    await this.attachAndConnect(transport, signal);
    return this.finalizeConnection();
  }
}
