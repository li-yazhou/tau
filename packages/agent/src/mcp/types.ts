export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export type MCPTransportType = "stdio" | "http" | "sse";

export interface StdioMCPServerConfig {
  readonly type?: "stdio";
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface HttpMCPServerConfig {
  readonly type: "http" | "sse";
  readonly name: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export type MCPServerConfig = StdioMCPServerConfig | HttpMCPServerConfig;

export interface MCPToolDef {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface MCPResourceDef {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface MCPResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}

export interface MCPPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface MCPPromptDef {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly MCPPromptArgument[];
}

export interface MCPPromptMessage {
  readonly role: "user" | "assistant";
  readonly content: MCPContentBlock;
}

export interface MCPGetPromptResult {
  readonly description?: string;
  readonly messages: readonly MCPPromptMessage[];
}

export interface MCPServerInfo {
  readonly name: string;
  readonly version?: string;
}

export interface MCPInitializeResult {
  readonly protocolVersion: string;
  readonly capabilities?: Record<string, unknown>;
  readonly serverInfo?: MCPServerInfo;
}

export interface MCPContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly mimeType?: string;
  readonly data?: string;
  readonly uri?: string;
  readonly resource?: {
    readonly uri?: string;
    readonly text?: string;
    readonly mimeType?: string;
  };
}

export interface MCPCallToolResult {
  readonly content: readonly MCPContentBlock[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface McpClient {
  readonly config: MCPServerConfig;
  connect(signal?: AbortSignal): Promise<MCPInitializeResult>;
  listTools(signal?: AbortSignal): Promise<MCPToolDef[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<MCPCallToolResult>;
  listResources?(signal?: AbortSignal): Promise<MCPResourceDef[]>;
  readResource?(uri: string, signal?: AbortSignal): Promise<MCPResourceContent[]>;
  listPrompts?(signal?: AbortSignal): Promise<MCPPromptDef[]>;
  getPrompt?(
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal
  ): Promise<MCPGetPromptResult>;
  getServerInfo(): MCPServerInfo | undefined;
  getCapabilities?(): Record<string, unknown> | undefined;
  isConnected(): boolean;
  close(): Promise<void>;
}

export interface MCPConfigFileEntry {
  readonly type?: MCPTransportType;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly disabled?: boolean;
}

export interface MCPConfigFile {
  readonly mcpServers?: Readonly<Record<string, MCPConfigFileEntry>>;
}
