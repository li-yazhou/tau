import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  defineTool,
  getTauErrorCode,
  type AgentTool,
  type ExtensionRegistry,
  type TauExtension,
  type ToolResult,
} from "@tau/core";
import { RemoteMcpClient, sanitizeMcpEndpointUrl } from "./remote-client.js";
import { StdioMcpClient } from "./stdio-client.js";
import type {
  HttpMCPServerConfig,
  MCPCallToolResult,
  McpClient,
  MCPConfigFile,
  MCPGetPromptResult,
  MCPPromptDef,
  MCPResourceContent,
  MCPResourceDef,
  MCPServerConfig,
  MCPServerInfo,
  MCPToolDef,
  MCPTransportType,
} from "./types.js";

const MAX_TOOL_OUTPUT_CHARS = 32 * 1024;
const MCP_CONFIG_RELATIVE_PATH = join(".tau", "mcp.json");

export interface ConnectedMcpServer {
  readonly name: string;
  readonly transport: MCPTransportType;
  readonly endpoint: string;
  /** Present for stdio servers (kept for backwards compatibility) */
  readonly command?: string;
  /** Sanitized URL (without query/credentials) for http/sse servers */
  readonly url?: string;
  readonly serverInfo?: MCPServerInfo;
  readonly tools: readonly string[];
  readonly resources: readonly MCPResourceDef[];
  readonly prompts: readonly MCPPromptDef[];
}

export interface McpManagerOptions {
  readonly onWarning?: (message: string) => void;
  readonly onError?: (serverName: string, error: unknown) => void;
  readonly onStderr?: (serverName: string, line: string) => void;
  /** Environment map used for `${ENV_VAR}` header interpolation in remote MCP servers */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Optional custom fetch passed to RemoteMcpClient (useful for unit tests) */
  readonly fetch?: typeof fetch;
}

export function isHttpMcpServerConfig(cfg: MCPServerConfig): cfg is HttpMCPServerConfig {
  return cfg.type === "http" || cfg.type === "sse";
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
 * Loads stdio and remote HTTP/SSE MCP server definitions from `<cwd>/.tau/mcp.json` (or explicit path).
 * Supports both:
 * - `{ "command": "...", "args": [...] }` (stdio)
 * - `{ "type": "http" | "sse", "url": "https://...", "headers": { "Authorization": "Bearer ${MCP_TOKEN}" } }`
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

    const timeoutMs =
      typeof entry.timeoutMs === "number" && Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0
        ? entry.timeoutMs
        : undefined;

    const rawType = typeof entry.type === "string" ? entry.type.trim().toLowerCase() : undefined;
    const rawUrl = typeof entry.url === "string" ? entry.url.trim() : "";
    const rawCommand = typeof entry.command === "string" ? entry.command.trim() : "";

    const isRemote = rawType === "http" || rawType === "sse" || (!rawType && !rawCommand && rawUrl.length > 0);

    if (isRemote) {
      if (!rawUrl) {
        options.onWarning?.(`[tau:mcp] Skipped remote server "${name}": missing "url"`);
        continue;
      }
      let headers: Record<string, string> | undefined;
      if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
        headers = {};
        for (const [k, v] of Object.entries(entry.headers)) {
          if (typeof v === "string") {
            headers[k] = v;
          }
        }
      }
      servers.push({
        type: rawType === "sse" ? "sse" : "http",
        name,
        url: rawUrl,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      continue;
    }

    if (!rawCommand) {
      options.onWarning?.(`[tau:mcp] Skipped server "${name}": missing "command" or "url"`);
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

    servers.push({
      type: "stdio",
      name,
      command: rawCommand,
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      cwd: serverCwd,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  servers.sort((a, b) => compareAscii(a.name, b.name));
  return servers;
}

function parseKeyValuePairs(raw: unknown): Record<string, string> | undefined {
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const pair of raw) {
      if (!pair || typeof pair !== "object") continue;
      const p = pair as Record<string, unknown>;
      if (typeof p["name"] === "string" && typeof p["value"] === "string") {
        out[p["name"]] = p["value"];
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  if (raw && typeof raw === "object") {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/**
 * Parses stdio and HTTP/SSE MCP servers injected via ACP `session/new` / `session/load` `params.mcpServers`.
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
    if (!name) continue;

    const rawType = typeof obj["type"] === "string" ? obj["type"].trim().toLowerCase() : undefined;
    const command = typeof obj["command"] === "string" ? obj["command"].trim() : "";
    const url = typeof obj["url"] === "string" ? obj["url"].trim() : "";

    if (rawType === "http" || rawType === "sse" || (!command && url.length > 0)) {
      if (!url) {
        onWarning?.(`[tau:mcp] Skipped ACP remote MCP server "${name}": missing "url"`);
        continue;
      }
      const headers = parseKeyValuePairs(obj["headers"]);
      result.push({
        type: rawType === "sse" ? "sse" : "http",
        name,
        url,
        ...(headers ? { headers } : {}),
      });
      continue;
    }

    if (!command) {
      const transportType = rawType ?? "unknown";
      onWarning?.(
        `[tau:mcp] Skipped ACP MCP server "${name}" (unsupported transport "${transportType}")`
      );
      continue;
    }

    const args = Array.isArray(obj["args"])
      ? obj["args"].filter((a): a is string => typeof a === "string")
      : undefined;

    const env = parseKeyValuePairs(obj["env"]);

    const serverCwd =
      typeof obj["cwd"] === "string" && obj["cwd"].trim().length > 0
        ? resolve(root, obj["cwd"])
        : root;

    result.push({
      type: "stdio",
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
    ...(result.isError ? { isError: true, errorCode: "TOOL_EXECUTION" as const } : {}),
  };
}

/**
 * Wraps a discovered MCP tool as a tau `AgentTool`.
 * - Preserves the server's exact `inputSchema` via `rawInputSchema`.
 * - Defaults `readOnly: false` (Fail-Closed L2 approval; external MCP processes are untrusted).
 */
export function createMcpBridgeTool(
  client: McpClient,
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

function createClientForConfig(cfg: MCPServerConfig, options: McpManagerOptions): McpClient {
  if (isHttpMcpServerConfig(cfg)) {
    return new RemoteMcpClient(cfg, {
      ...(options.env ? { env: options.env } : {}),
      ...(options.onWarning ? { onWarning: options.onWarning } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }
  return new StdioMcpClient(cfg, {
    onStderr: (line) => {
      options.onStderr?.(cfg.name, line);
    },
  });
}

function buildConnectedServerInfo(
  cfg: MCPServerConfig,
  client: McpClient,
  toolNames: readonly string[],
  resources: readonly MCPResourceDef[],
  prompts: readonly MCPPromptDef[]
): ConnectedMcpServer {
  const serverInfo = client.getServerInfo();
  if (isHttpMcpServerConfig(cfg)) {
    const safeUrl = sanitizeMcpEndpointUrl(cfg.url);
    const transport: MCPTransportType =
      client instanceof RemoteMcpClient ? client.getActiveTransportKind() : cfg.type;
    return {
      name: cfg.name,
      transport,
      endpoint: safeUrl,
      url: safeUrl,
      ...(serverInfo ? { serverInfo } : {}),
      tools: toolNames,
      resources,
      prompts,
    };
  }
  return {
    name: cfg.name,
    transport: "stdio",
    endpoint: cfg.command,
    command: cfg.command,
    ...(serverInfo ? { serverInfo } : {}),
    tools: toolNames,
    resources,
    prompts,
  };
}

async function discoverOptionalCapabilities(
  client: McpClient,
  serverName: string,
  onWarning?: (message: string) => void
): Promise<{ resources: MCPResourceDef[]; prompts: MCPPromptDef[] }> {
  const caps = client.getCapabilities?.() ?? {};
  let resources: MCPResourceDef[] = [];
  let prompts: MCPPromptDef[] = [];

  if (caps["resources"] !== undefined && client.listResources) {
    try {
      resources = await client.listResources();
    } catch (err) {
      onWarning?.(
        `[tau:mcp] Failed to list resources for "${serverName}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (caps["prompts"] !== undefined && client.listPrompts) {
    try {
      prompts = await client.listPrompts();
    } catch (err) {
      onWarning?.(
        `[tau:mcp] Failed to list prompts for "${serverName}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return { resources, prompts };
}

function formatResourceContents(contents: readonly MCPResourceContent[]): string {
  if (contents.length === 0) {
    return "(empty MCP resource)";
  }
  const parts: string[] = [];
  for (const item of contents) {
    const header = item.mimeType ? `[Resource: ${item.uri} (${item.mimeType})]` : `[Resource: ${item.uri}]`;
    if (typeof item.text === "string") {
      parts.push(`${header}\n${item.text}`);
    } else if (typeof item.blob === "string") {
      parts.push(`${header}\n[binary blob: ${item.blob.length} base64 chars]`);
    } else {
      parts.push(header);
    }
  }
  let text = parts.join("\n\n");
  if (text.length > MAX_TOOL_OUTPUT_CHARS) {
    text =
      text.slice(0, MAX_TOOL_OUTPUT_CHARS) +
      `\n\n[Truncated: MCP resource exceeded ${MAX_TOOL_OUTPUT_CHARS} chars]`;
  }
  return text;
}

interface ManagedServerEntry {
  readonly info: ConnectedMcpServer;
  readonly client: McpClient;
  readonly supportsResources: boolean;
  readonly disposeTools: () => void;
}

/**
 * Manages lifecycle of stdio and remote HTTP/SSE MCP servers and their scoped `ExtensionRegistry` tools.
 * Ensures graceful shutdown (`closeAll`), leak-free hot-reload (`reload`), and Fail-Closed L2 approval
 * on all bridged tools and resource readers.
 */
export class McpManager {
  private readonly registry: ExtensionRegistry;
  private readonly options: McpManagerOptions;
  private readonly entries: ManagedServerEntry[] = [];
  private disposeResourceTools: (() => void) | null = null;

  constructor(registry: ExtensionRegistry, options: McpManagerOptions = {}) {
    this.registry = registry;
    this.options = options;
  }

  list(): readonly ConnectedMcpServer[] {
    return this.entries.map((e) => e.info);
  }

  listResources(serverName?: string): Array<{ server: string; resource: MCPResourceDef }> {
    const results: Array<{ server: string; resource: MCPResourceDef }> = [];
    for (const entry of this.entries) {
      if (serverName && entry.info.name !== serverName) continue;
      for (const resource of entry.info.resources) {
        results.push({ server: entry.info.name, resource });
      }
    }
    return results;
  }

  async readResource(
    serverName: string,
    uri: string,
    signal?: AbortSignal
  ): Promise<MCPResourceContent[]> {
    const entry = this.entries.find((e) => e.info.name === serverName);
    if (!entry) {
      throw new Error(`Unknown MCP server "${serverName}"`);
    }
    if (!entry.client.readResource) {
      throw new Error(`MCP server "${serverName}" does not support reading resources`);
    }
    return await entry.client.readResource(uri, signal);
  }

  listPrompts(serverName?: string): Array<{ server: string; prompt: MCPPromptDef }> {
    const results: Array<{ server: string; prompt: MCPPromptDef }> = [];
    for (const entry of this.entries) {
      if (serverName && entry.info.name !== serverName) continue;
      for (const prompt of entry.info.prompts) {
        results.push({ server: entry.info.name, prompt });
      }
    }
    return results;
  }

  async getPrompt(
    serverName: string,
    promptName: string,
    args?: Record<string, string>,
    signal?: AbortSignal
  ): Promise<MCPGetPromptResult> {
    const entry = this.entries.find((e) => e.info.name === serverName);
    if (!entry) {
      throw new Error(`Unknown MCP server "${serverName}"`);
    }
    if (!entry.client.getPrompt) {
      throw new Error(`MCP server "${serverName}" does not support prompts`);
    }
    return await entry.client.getPrompt(promptName, args, signal);
  }

  private async syncResourceTools(): Promise<void> {
    this.disposeResourceTools?.();
    this.disposeResourceTools = null;

    const hasResourceServers = this.entries.some((e) => e.supportsResources);
    if (!hasResourceServers) {
      return;
    }

    const listResourcesTool = defineTool({
      name: "mcp_list_resources",
      description:
        "List available resources exposed by connected MCP servers (optionally filtered by server name).",
      parameters: z.object({
        server: z.string().optional().describe("Optional MCP server name filter"),
      }),
      readOnly: false,
      execute: async (args) => {
        const items = this.listResources(args.server);
        if (items.length === 0) {
          return { content: "(no MCP resources available)" };
        }
        const lines = items.map(({ server, resource }) => {
          const desc = resource.description ? ` — ${resource.description}` : "";
          const mime = resource.mimeType ? ` [${resource.mimeType}]` : "";
          return `- ${server} :: ${resource.uri} (${resource.name})${mime}${desc}`;
        });
        return { content: lines.join("\n") };
      },
    });

    const readResourceTool = defineTool({
      name: "mcp_read_resource",
      description:
        "Read a specific resource URI from a connected MCP server. Requires approval (Fail-Closed L2).",
      parameters: z.object({
        server: z.string().min(1).describe("Connected MCP server name"),
        uri: z.string().min(1).describe("Resource URI to read"),
      }),
      readOnly: false,
      execute: async (args, ctx) => {
        try {
          const contents = await this.readResource(args.server, args.uri, ctx.signal);
          return { content: formatResourceContents(contents) };
        } catch (err) {
          return {
            content: `Failed to read MCP resource "${args.uri}" from "${args.server}": ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
            errorCode: getTauErrorCode(err) ?? "TOOL_EXECUTION",
          };
        }
      },
    });

    this.disposeResourceTools = await this.registry.useScoped((api) => {
      api.registerTool(listResourcesTool);
      api.registerTool(readResourceTool);
    });
  }

  async connectServers(configs: readonly MCPServerConfig[]): Promise<ConnectedMcpServer[]> {
    const connectedNow: ConnectedMcpServer[] = [];

    for (const cfg of configs) {
      const client = createClientForConfig(cfg, this.options);

      try {
        await client.connect();
        const rawTools = await client.listTools();
        const sortedTools = [...rawTools].sort((a, b) => compareAscii(a.name, b.name));
        const bridgedTools = sortedTools.map((def) => createMcpBridgeTool(client, cfg.name, def));
        const { resources, prompts } = await discoverOptionalCapabilities(
          client,
          cfg.name,
          this.options.onWarning
        );

        const disposeTools = await this.registry.useScoped((api) => {
          for (const tool of bridgedTools) {
            api.registerTool(tool);
          }
        });

        const caps = client.getCapabilities?.() ?? {};
        const supportsResources = caps["resources"] !== undefined || resources.length > 0;
        const info = buildConnectedServerInfo(
          cfg,
          client,
          bridgedTools.map((t) => t.name),
          resources,
          prompts
        );

        this.entries.push({ info, client, supportsResources, disposeTools });
        connectedNow.push(info);
      } catch (err) {
        await client.close();
        this.options.onError?.(cfg.name, err);
      }
    }

    await this.syncResourceTools();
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
    this.disposeResourceTools?.();
    this.disposeResourceTools = null;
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
 * Convenience helper to mount stdio or remote MCP servers via `ExtensionRegistry.use()` or `useScoped()`.
 */
export function createMcpExtension(
  configs: readonly MCPServerConfig[],
  options: McpManagerOptions = {}
): {
  readonly extension: TauExtension;
  readonly list: () => readonly ConnectedMcpServer[];
  readonly close: () => Promise<void>;
} {
  const activeClients: McpClient[] = [];
  const connected: ConnectedMcpServer[] = [];

  const close = async (): Promise<void> => {
    const snapshot = activeClients.splice(0, activeClients.length);
    connected.length = 0;
    await Promise.allSettled(snapshot.map((c) => c.close()));
  };

  const extension: TauExtension = async (api) => {
    for (const cfg of configs) {
      const client = createClientForConfig(cfg, options);
      try {
        await client.connect();
        const rawTools = await client.listTools();
        const sortedTools = [...rawTools].sort((a, b) => compareAscii(a.name, b.name));
        const bridged = sortedTools.map((def) => createMcpBridgeTool(client, cfg.name, def));
        for (const tool of bridged) {
          api.registerTool(tool);
        }
        const { resources, prompts } = await discoverOptionalCapabilities(
          client,
          cfg.name,
          options.onWarning
        );
        activeClients.push(client);
        connected.push(
          buildConnectedServerInfo(
            cfg,
            client,
            bridged.map((t) => t.name),
            resources,
            prompts
          )
        );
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
