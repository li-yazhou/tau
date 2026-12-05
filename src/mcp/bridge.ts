import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { AgentTool, ToolResult } from "../core/tool.js";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { TauExtension } from "../extensions/types.js";
import { StdioMcpClient } from "./stdio-client.js";
import type {
  MCPCallToolResult,
  MCPConfigFile,
  MCPServerConfig,
  MCPServerInfo,
  MCPToolDef,
} from "./types.js";

const MAX_TOOL_OUTPUT_CHARS = 32 * 1024;
const MCP_CONFIG_RELATIVE_PATH = join(".tau", "mcp.json");

export interface ConnectedMcpServer {
  readonly name: string;
  readonly command: string;
  readonly serverInfo?: MCPServerInfo;
  readonly tools: readonly string[];
}

export interface McpManagerOptions {
  readonly onWarning?: (message: string) => void;
  readonly onError?: (serverName: string, error: unknown) => void;
  readonly onStderr?: (serverName: string, line: string) => void;
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function sanitizeMcpSegment(segment: string): string {
  const cleaned = segment.trim().replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "unnamed";
}

export function formatMcpToolName(serverName: string, toolName: string): string {
  return `mcp__${sanitizeMcpSegment(serverName)}__${sanitizeMcpSegment(toolName)}`;
}

/**
 * Loads stdio MCP server definitions from `<cwd>/.tau/mcp.json` (or explicit path).
 * Supports standard `{ "mcpServers": { "<name>": { "command": "...", "args": [...] } } }`.
 */
export function loadMcpConfig(
  cwd: string,
  options: { configPath?: string; onWarning?: (message: string) => void } = {}
): MCPServerConfig[] {
  const root = resolve(cwd);
  const filePath = options.configPath
    ? resolve(root, options.configPath)
    : join(root, MCP_CONFIG_RELATIVE_PATH);

  if (!existsSync(filePath)) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    options.onWarning?.(
      `[tau:mcp] Failed to parse "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
    return [];
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    options.onWarning?.(`[tau:mcp] Invalid config in "${filePath}": expected JSON object`);
    return [];
  }

  const configFile = parsed as MCPConfigFile;
  const rawServers = configFile.mcpServers;
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) {
    return [];
  }

  const servers: MCPServerConfig[] = [];
  for (const [name, entry] of Object.entries(rawServers)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.disabled === true) continue;
    if (typeof entry.command !== "string" || entry.command.trim().length === 0) {
      options.onWarning?.(`[tau:mcp] Skipped server "${name}": missing "command"`);
      continue;
    }

    const args = Array.isArray(entry.args)
      ? entry.args.filter((a): a is string => typeof a === "string")
      : undefined;

    let env: Record<string, string> | undefined;
    if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
      env = {};
      for (const [k, v] of Object.entries(entry.env)) {
        if (typeof v === "string") {
          env[k] = v;
        }
      }
    }

    const serverCwd =
      typeof entry.cwd === "string" && entry.cwd.trim().length > 0
        ? resolve(root, entry.cwd)
        : root;

    const timeoutMs =
      typeof entry.timeoutMs === "number" && Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0
        ? entry.timeoutMs
        : undefined;

    servers.push({
      name,
      command: entry.command.trim(),
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      cwd: serverCwd,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  servers.sort((a, b) => compareAscii(a.name, b.name));
  return servers;
}

/**
 * Parses stdio MCP servers injected via ACP `session/new` `params.mcpServers`.
 * Non-stdio entries (e.g. HTTP/SSE) are skipped with a warning.
 */
export function parseAcpMcpServers(
  rawServers: unknown,
  cwd: string,
  onWarning?: (message: string) => void
): MCPServerConfig[] {
  if (!Array.isArray(rawServers)) {
    return [];
  }

  const root = resolve(cwd);
  const result: MCPServerConfig[] = [];

  for (const item of rawServers) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj["name"] === "string" ? obj["name"].trim() : "";
    const command = typeof obj["command"] === "string" ? obj["command"].trim() : "";

    if (!name) continue;
    if (!command) {
      const transportType = typeof obj["type"] === "string" ? obj["type"] : "unknown";
      onWarning?.(
        `[tau:mcp] Skipped ACP MCP server "${name}" (transport "${transportType}" is not stdio)`
      );
      continue;
    }

    const args = Array.isArray(obj["args"])
      ? obj["args"].filter((a): a is string => typeof a === "string")
      : undefined;

    let env: Record<string, string> | undefined;
    const rawEnv = obj["env"];
    if (Array.isArray(rawEnv)) {
      env = {};
      for (const pair of rawEnv) {
        if (!pair || typeof pair !== "object") continue;
        const p = pair as Record<string, unknown>;
        if (typeof p["name"] === "string" && typeof p["value"] === "string") {
          env[p["name"]] = p["value"];
        }
      }
    } else if (rawEnv && typeof rawEnv === "object") {
      env = {};
      for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
        if (typeof v === "string") {
          env[k] = v;
        }
      }
    }

    const serverCwd =
      typeof obj["cwd"] === "string" && obj["cwd"].trim().length > 0
        ? resolve(root, obj["cwd"])
        : root;

    result.push({
      name,
      command,
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      cwd: serverCwd,
    });
  }

  result.sort((a, b) => compareAscii(a.name, b.name));
  return result;
}

export function mergeMcpConfigs(
  base: readonly MCPServerConfig[],
  overrides: readonly MCPServerConfig[]
): MCPServerConfig[] {
  const byName = new Map<string, MCPServerConfig>();
  for (const cfg of base) {
    byName.set(cfg.name, cfg);
  }
  for (const cfg of overrides) {
    byName.set(cfg.name, cfg);
  }
  return [...byName.values()].sort((a, b) => compareAscii(a.name, b.name));
}

export function formatMcpCallResult(result: MCPCallToolResult): ToolResult {
  const parts: string[] = [];

  for (const block of result.content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "resource" && block.resource) {
      const uri = block.resource.uri ?? block.uri ?? "resource";
      if (typeof block.resource.text === "string") {
        parts.push(`[Resource: ${uri}]\n${block.resource.text}`);
      } else {
        parts.push(`[Resource: ${uri}]`);
      }
    } else if (block.type === "image" || block.type === "audio") {
      const mime = block.mimeType ?? "application/octet-stream";
      const byteHint = block.data ? `, ${block.data.length} base64 chars` : "";
      parts.push(`[${block.type}: ${mime}${byteHint}]`);
    } else {
      parts.push(JSON.stringify(block));
    }
  }

  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }

  let content = parts.join("\n\n").trim();
  if (!content) {
    content = result.isError ? "MCP tool returned an empty error." : "(empty MCP tool result)";
  }

  if (content.length > MAX_TOOL_OUTPUT_CHARS) {
    content =
      content.slice(0, MAX_TOOL_OUTPUT_CHARS) +
      `\n\n[Truncated: MCP tool output exceeded ${MAX_TOOL_OUTPUT_CHARS} chars]`;
  }

  return {
    content,
    ...(result.isError ? { isError: true } : {}),
  };
}

/**
 * Wraps a discovered MCP tool as a tau `AgentTool`.
 * - Preserves the server's exact `inputSchema` via `rawInputSchema`.
 * - Defaults `readOnly: false` (Fail-Closed L2 approval; external MCP processes are untrusted).
 */
export function createMcpBridgeTool(
  client: StdioMcpClient,
  serverName: string,
  def: MCPToolDef
): AgentTool {
  const bridgedName = formatMcpToolName(serverName, def.name);
  const description = def.description
    ? `[MCP:${serverName}] ${def.description}`
    : `[MCP:${serverName}] ${def.name}`;

  return {
    name: bridgedName,
    description,
    parameters: z.record(z.unknown()),
    rawInputSchema: def.inputSchema,
    readOnly: false,
    async execute(args, ctx): Promise<ToolResult> {
      const callResult = await client.callTool(def.name, args, ctx.signal);
      return formatMcpCallResult(callResult);
    },
  };
}

interface ManagedServerEntry {
  readonly info: ConnectedMcpServer;
  readonly client: StdioMcpClient;
  readonly disposeTools: () => void;
}

/**
 * Manages lifecycle of multiple stdio MCP servers and their scoped `ExtensionRegistry` tools.
 * Ensures graceful shutdown (`closeAll`) and leak-free hot-reload (`reload`).
 */
export class McpManager {
  private readonly registry: ExtensionRegistry;
  private readonly options: McpManagerOptions;
  private readonly entries: ManagedServerEntry[] = [];

  constructor(registry: ExtensionRegistry, options: McpManagerOptions = {}) {
    this.registry = registry;
    this.options = options;
  }

  list(): readonly ConnectedMcpServer[] {
    return this.entries.map((e) => e.info);
  }

  async connectServers(configs: readonly MCPServerConfig[]): Promise<ConnectedMcpServer[]> {
    const connectedNow: ConnectedMcpServer[] = [];

    for (const cfg of configs) {
      const client = new StdioMcpClient(cfg, {
        onStderr: (line) => {
          this.options.onStderr?.(cfg.name, line);
        },
      });

      try {
        await client.connect();
        const rawTools = await client.listTools();
        const sortedTools = [...rawTools].sort((a, b) => compareAscii(a.name, b.name));
        const bridgedTools = sortedTools.map((def) => createMcpBridgeTool(client, cfg.name, def));

        const disposeTools = await this.registry.useScoped((api) => {
          for (const tool of bridgedTools) {
            api.registerTool(tool);
          }
        });

        const serverInfo = client.getServerInfo();
        const info: ConnectedMcpServer = {
          name: cfg.name,
          command: cfg.command,
          ...(serverInfo ? { serverInfo } : {}),
          tools: bridgedTools.map((t) => t.name),
        };

        this.entries.push({ info, client, disposeTools });
        connectedNow.push(info);
      } catch (err) {
        await client.close();
        this.options.onError?.(cfg.name, err);
      }
    }

    return connectedNow;
  }

  async loadFromConfig(
    cwd: string,
    extraServers: readonly MCPServerConfig[] = []
  ): Promise<ConnectedMcpServer[]> {
    const fileServers = loadMcpConfig(cwd, {
      ...(this.options.onWarning ? { onWarning: this.options.onWarning } : {}),
    });
    const merged = mergeMcpConfigs(fileServers, extraServers);
    if (merged.length === 0) {
      return [];
    }
    return this.connectServers(merged);
  }

  async closeAll(): Promise<void> {
    const snapshot = this.entries.splice(0, this.entries.length);
    for (let i = snapshot.length - 1; i >= 0; i--) {
      snapshot[i]?.disposeTools();
    }
    await Promise.allSettled(snapshot.map((entry) => entry.client.close()));
  }

  async reload(
    cwd: string,
    extraServers: readonly MCPServerConfig[] = []
  ): Promise<ConnectedMcpServer[]> {
    await this.closeAll();
    return this.loadFromConfig(cwd, extraServers);
  }
}

/**
 * Convenience helper to mount stdio MCP servers via `ExtensionRegistry.use()` or `useScoped()`.
 */
export function createMcpExtension(
  configs: readonly MCPServerConfig[],
  options: McpManagerOptions = {}
): {
  readonly extension: TauExtension;
  readonly list: () => readonly ConnectedMcpServer[];
  readonly close: () => Promise<void>;
} {
  const activeClients: StdioMcpClient[] = [];
  const connected: ConnectedMcpServer[] = [];

  const close = async (): Promise<void> => {
    const snapshot = activeClients.splice(0, activeClients.length);
    connected.length = 0;
    await Promise.allSettled(snapshot.map((c) => c.close()));
  };

  const extension: TauExtension = async (api) => {
    for (const cfg of configs) {
      const client = new StdioMcpClient(cfg, {
        onStderr: (line) => {
          options.onStderr?.(cfg.name, line);
        },
      });
      try {
        await client.connect();
        const rawTools = await client.listTools();
        const sortedTools = [...rawTools].sort((a, b) => compareAscii(a.name, b.name));
        const bridged = sortedTools.map((def) => createMcpBridgeTool(client, cfg.name, def));
        for (const tool of bridged) {
          api.registerTool(tool);
        }
        const serverInfo = client.getServerInfo();
        activeClients.push(client);
        connected.push({
          name: cfg.name,
          command: cfg.command,
          ...(serverInfo ? { serverInfo } : {}),
          tools: bridged.map((t) => t.name),
        });
      } catch (err) {
        await client.close();
        options.onError?.(cfg.name, err);
      }
    }

    return () => {
      void close();
    };
  };

  return {
    extension,
    list: () => connected,
    close,
  };
}
