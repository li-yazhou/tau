import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { OpenAIProvider } from "../ai/adapters/openai.js";
import { RetryingProvider } from "../ai/retry.js";
import { TauAgent } from "../core/agent-loop.js";
import { DynamicExtensionManager } from "../extensions/loader.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { McpManager, parseAcpMcpServers, type MCPServerConfig } from "../mcp/index.js";
import type { ApprovalHandler, ApprovalOutcome, ApprovalRequest } from "../security/types.js";
import { SessionCompactor } from "../session/compactor.js";
import { JsonlSessionStore } from "../session/jsonl-store.js";
import { composeSystemPrompt, loadProjectContext } from "../session/memory.js";
import { discoverSkills } from "../skills/index.js";
import {
  createBashTool,
  createDefaultCommandExecutor,
  createLoadSkillTool,
  createSubagentTool,
  createWebSearchProvider,
  createWebTools,
  editTool,
  globTool,
  grepTool,
  readTool,
  writeTool,
} from "../tools/index.js";

const ACP_PROTOCOL_VERSION = 1;

interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface AcpSessionFactoryParams {
  readonly sessionId: string;
  readonly cwd: string;
  readonly onApproval: ApprovalHandler;
  /** Stdio MCP servers injected by the ACP host (e.g. Paseo) in `session/new` */
  readonly mcpServers?: readonly MCPServerConfig[];
  /** Register async cleanup hooks (e.g. closing MCP child processes) when the ACP server stops */
  readonly registerCleanup?: (cleanup: () => void | Promise<void>) => void;
}

export interface AcpServerOptions {
  readonly input?: Readable;
  readonly output?: Writable;
  readonly stderr?: Writable;
  readonly version?: string;
  readonly createAgent: (params: AcpSessionFactoryParams) => TauAgent | Promise<TauAgent>;
}

interface ActiveSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly agent: TauAgent;
  readonly cleanups: Array<() => void | Promise<void>>;
  activeAbortController: AbortController | null;
  activeToolCallId: string | null;
}

interface PendingClientRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly cleanup: () => void;
}

type AcpToolKind = "read" | "edit" | "search" | "fetch" | "execute" | "other";

function mapToolKind(toolName: string): AcpToolKind {
  switch (toolName) {
    case "read":
    case "glob":
    case "grep":
    case "load_skill":
    case "delegate_explore":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "web_search":
      return "search";
    case "web_fetch":
      return "fetch";
    case "bash":
      return "execute";
    default:
      return "other";
  }
}

function formatToolTitle(toolName: string, input: Record<string, unknown>): string {
  const pathVal = typeof input["path"] === "string" ? input["path"] : undefined;
  const nameVal = typeof input["name"] === "string" ? input["name"] : undefined;
  const patternVal = typeof input["pattern"] === "string" ? input["pattern"] : undefined;
  const taskVal = typeof input["task"] === "string" ? input["task"] : undefined;
  const cmdVal = typeof input["command"] === "string" ? input["command"] : undefined;
  const queryVal = typeof input["query"] === "string" ? input["query"] : undefined;
  const urlVal = typeof input["url"] === "string" ? input["url"] : undefined;

  if (toolName === "load_skill" && nameVal) {
    return `${toolName} ${nameVal}`;
  }
  if ((toolName === "glob" || toolName === "grep") && patternVal) {
    const suffix = pathVal ? ` in ${pathVal}` : "";
    return `${toolName} "${patternVal.slice(0, 60)}"${suffix}`;
  }
  if (toolName === "delegate_explore" && taskVal) {
    const compact = taskVal.replace(/\s+/g, " ").trim();
    return compact.length > 72 ? `${toolName}: ${compact.slice(0, 72)}...` : `${toolName}: ${compact}`;
  }
  if (pathVal) {
    return `${toolName} ${pathVal}`;
  }
  if (queryVal) {
    const compact = queryVal.replace(/\s+/g, " ").trim();
    return compact.length > 72 ? `${toolName}: ${compact.slice(0, 72)}...` : `${toolName}: ${compact}`;
  }
  if (urlVal) {
    return `${toolName} ${urlVal.slice(0, 80)}`;
  }
  if (cmdVal) {
    const compact = cmdVal.replace(/\s+/g, " ").trim();
    return compact.length > 72 ? `${toolName}: ${compact.slice(0, 72)}...` : `${toolName}: ${compact}`;
  }
  return toolName;
}

function extractPromptText(rawPrompt: unknown): string {
  if (typeof rawPrompt === "string") {
    return rawPrompt;
  }
  if (!Array.isArray(rawPrompt)) {
    return "";
  }

  const parts: string[] = [];
  for (const item of rawPrompt) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (item === null || typeof item !== "object") {
      continue;
    }
    const block = item as Record<string, unknown>;
    if (block["type"] === "text" && typeof block["text"] === "string") {
      parts.push(block["text"]);
    } else if (block["type"] === "resource" && block["resource"] && typeof block["resource"] === "object") {
      const res = block["resource"] as Record<string, unknown>;
      const uri = typeof res["uri"] === "string" ? res["uri"] : "resource";
      if (typeof res["text"] === "string") {
        parts.push(`[Context: ${uri}]\n${res["text"]}`);
      }
    } else if (block["type"] === "resource_link" && typeof block["uri"] === "string") {
      const label = typeof block["name"] === "string" ? block["name"] : block["uri"];
      parts.push(`[Resource: ${label} (${block["uri"]})]`);
    }
  }

  return parts.join("\n\n").trim();
}

function parsePermissionOutcome(result: unknown): ApprovalOutcome {
  if (result === null || typeof result !== "object") {
    return "deny";
  }
  const obj = result as Record<string, unknown>;
  const outcome = obj["outcome"];
  if (outcome === null || typeof outcome !== "object") {
    return "deny";
  }
  const outcomeObj = outcome as Record<string, unknown>;
  if (outcomeObj["outcome"] !== "selected") {
    return "deny";
  }
  const optionId = outcomeObj["optionId"];
  if (optionId === "allow_once") {
    return "allow_once";
  }
  if (optionId === "allow_always") {
    return "allow_session";
  }
  return "deny";
}

/**
 * Standard Agent Client Protocol (ACP v1) server over newline-delimited JSON-RPC 2.0 stdio.
 * - Keeps `output` (`stdout`) strictly dedicated to JSON-RPC frames (all logs go to `stderr`).
 * - Bridges tau's unified Fail-Closed `ApprovalHandler` directly to ACP `session/request_permission`.
 * - Preserves tau's L3 hard-deny red lines (physical deletion, secrets, protected paths) unconditionally.
 */
export class AcpStdioServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly stderr: Writable;
  private readonly version: string;
  private readonly createAgent: AcpServerOptions["createAgent"];
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly pendingClientRequests = new Map<number, PendingClientRequest>();
  private nextOutgoingRequestId = 1;
  private buffer = "";
  private closed = false;

  constructor(options: AcpServerOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.version = options.version ?? getPackageVersion();
    this.createAgent = options.createAgent;
  }

  start(): void {
    this.input.setEncoding("utf8");
    this.input.on("data", this.onData);
    this.input.on("end", this.onEnd);
    this.input.on("close", this.onEnd);
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.off("data", this.onData);
    this.input.off("end", this.onEnd);
    this.input.off("close", this.onEnd);

    for (const session of this.sessions.values()) {
      session.activeAbortController?.abort();
      session.agent.abort();
      for (const cleanup of session.cleanups) {
        try {
          void cleanup();
        } catch {
          // Ignore cleanup errors during transport shutdown
        }
      }
      session.cleanups.length = 0;
    }
    for (const [id, pending] of this.pendingClientRequests.entries()) {
      pending.cleanup();
      pending.reject(new Error("ACP transport closed"));
      this.pendingClientRequests.delete(id);
    }
  }

  private readonly onData = (chunk: string | Buffer): void => {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.handleRawLine(line);
      }
    }
  };

  private readonly onEnd = (): void => {
    this.stop();
  };

  private writeFrame(payload: unknown): void {
    if (this.closed || this.output.writableEnded) {
      return;
    }
    this.output.write(`${JSON.stringify(payload)}\n`);
  }

  private logError(message: string): void {
    if (!this.stderr.writableEnded) {
      this.stderr.write(`[tau:acp] ${message}\n`);
    }
  }

  private sendResult(id: string | number | null, result: unknown): void {
    const frame: JsonRpcResponse = { jsonrpc: "2.0", id, result };
    this.writeFrame(frame);
  }

  private sendError(id: string | number | null, code: number, message: string, data?: unknown): void {
    const frame: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    };
    this.writeFrame(frame);
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeFrame({ jsonrpc: "2.0", method, params });
  }

  private sendClientRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("ACP transport is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Request aborted"));
    }

    const id = this.nextOutgoingRequestId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const onAbort = (): void => {
        const pending = this.pendingClientRequests.get(id);
        if (pending) {
          this.pendingClientRequests.delete(id);
          pending.cleanup();
          rejectPromise(new Error("Permission request aborted"));
        }
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };

      this.pendingClientRequests.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        cleanup,
      });

      this.writeFrame({ jsonrpc: "2.0", id, method, params });
    });
  }

  private handleRawLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.sendError(
        null,
        -32700,
        `Parse error: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.sendError(null, -32600, "Invalid Request: expected JSON-RPC 2.0 object");
      return;
    }

    const msg = parsed as Record<string, unknown>;

    // Client response to an Agent -> Client request (e.g. session/request_permission)
    if (typeof msg["method"] !== "string" && msg["id"] !== undefined) {
      this.handleClientResponse(msg);
      return;
    }

    if (typeof msg["method"] !== "string") {
      this.sendError(null, -32600, "Invalid Request: missing method");
      return;
    }

    const req: JsonRpcRequest = {
      jsonrpc: "2.0",
      method: msg["method"],
      ...(msg["id"] !== undefined
        ? { id: msg["id"] as string | number | null }
        : {}),
      ...(msg["params"] !== null && typeof msg["params"] === "object" && !Array.isArray(msg["params"])
        ? { params: msg["params"] as Record<string, unknown> }
        : {}),
    };

    void this.dispatchIncoming(req);
  }

  private handleClientResponse(msg: Record<string, unknown>): void {
    const rawId = msg["id"];
    if (typeof rawId !== "number") {
      return;
    }
    const pending = this.pendingClientRequests.get(rawId);
    if (!pending) {
      return;
    }
    this.pendingClientRequests.delete(rawId);
    pending.cleanup();

    const errorObj = msg["error"];
    if (errorObj !== null && typeof errorObj === "object") {
      const errMessage =
        typeof (errorObj as Record<string, unknown>)["message"] === "string"
          ? String((errorObj as Record<string, unknown>)["message"])
          : "Client returned JSON-RPC error";
      pending.reject(new Error(errMessage));
      return;
    }

    pending.resolve(msg["result"]);
  }

  private async dispatchIncoming(req: JsonRpcRequest): Promise<void> {
    const hasId = req.id !== undefined;
    const params = req.params ?? {};

    try {
      switch (req.method) {
        case "initialize": {
          const result = {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: {
              loadSession: false,
              promptCapabilities: {
                image: false,
                audio: false,
                embeddedContext: true,
              },
            },
            agentInfo: {
              name: "tau",
              title: "Tau",
              version: this.version,
            },
            authMethods: [],
          };
          if (hasId) this.sendResult(req.id ?? null, result);
          return;
        }

        case "initialized":
        case "$/cancel_request": {
          return;
        }

        case "authenticate": {
          if (hasId) this.sendResult(req.id ?? null, {});
          return;
        }

        case "session/new": {
          const cwd =
            typeof params["cwd"] === "string" && params["cwd"].trim().length > 0
              ? resolve(params["cwd"])
              : process.cwd();
          const sessionId = `sess_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const mcpServers = parseAcpMcpServers(params["mcpServers"], cwd, (msg) => {
            this.logError(msg);
          });
          const cleanups: Array<() => void | Promise<void>> = [];

          const onApproval: ApprovalHandler = async (approvalReq, signal) => {
            return await this.requestClientPermission(sessionId, approvalReq, signal);
          };

          const agent = await this.createAgent({
            sessionId,
            cwd,
            onApproval,
            ...(mcpServers.length > 0 ? { mcpServers } : {}),
            registerCleanup: (fn) => {
              cleanups.push(fn);
            },
          });
          this.sessions.set(sessionId, {
            sessionId,
            cwd,
            agent,
            cleanups,
            activeAbortController: null,
            activeToolCallId: null,
          });

          if (hasId) this.sendResult(req.id ?? null, { sessionId });
          return;
        }

        case "session/cancel": {
          const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
          const session = this.sessions.get(sessionId);
          if (session) {
            session.activeAbortController?.abort();
            session.agent.abort();
          }
          if (hasId) this.sendResult(req.id ?? null, {});
          return;
        }

        case "session/prompt": {
          const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
          const session = this.sessions.get(sessionId);
          if (!session) {
            if (hasId) {
              this.sendError(req.id ?? null, -32602, `Unknown sessionId: "${sessionId}"`);
            }
            return;
          }

          const promptText = extractPromptText(params["prompt"]);
          if (!promptText) {
            if (hasId) {
              this.sendError(req.id ?? null, -32602, "Field 'prompt' must contain non-empty text");
            }
            return;
          }

          const outcome = await this.runSessionPrompt(session, promptText);
          if (hasId) {
            if (outcome.errorMessage) {
              this.sendError(req.id ?? null, -32603, outcome.errorMessage);
            } else {
              this.sendResult(req.id ?? null, { stopReason: outcome.stopReason });
            }
          }
          return;
        }

        default: {
          if (hasId) {
            this.sendError(req.id ?? null, -32601, `Method not found: ${req.method}`);
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logError(`Error handling ${req.method}: ${msg}`);
      if (hasId) {
        this.sendError(req.id ?? null, -32603, msg);
      }
    }
  }

  private async requestClientPermission(
    sessionId: string,
    req: ApprovalRequest,
    signal: AbortSignal
  ): Promise<ApprovalOutcome> {
    const session = this.sessions.get(sessionId);
    const toolCallId = session?.activeToolCallId ?? `perm_${randomUUID().slice(0, 8)}`;

    const options: Array<{ optionId: string; name: string; kind: string }> = [
      {
        optionId: "allow_once",
        name: "Allow once",
        kind: "allow_once",
      },
    ];

    if (req.grantKey) {
      options.push({
        optionId: "allow_always",
        name: `Allow for session (${req.grantKey})`,
        kind: "allow_always",
      });
    }

    options.push({
      optionId: "reject_once",
      name: "Deny",
      kind: "reject_once",
    });

    try {
      const result = await this.sendClientRequest(
        "session/request_permission",
        {
          sessionId,
          toolCall: {
            toolCallId,
            title: req.summary,
            kind: mapToolKind(req.toolName),
            status: "pending",
            rawInput: {
              toolName: req.toolName,
              reason: req.reason,
              details: req.details,
              ...(req.targetPath ? { targetPath: req.targetPath } : {}),
              ...(req.command ? { command: req.command } : {}),
            },
          },
          options,
        },
        signal
      );

      return parsePermissionOutcome(result);
    } catch {
      // Fail-Closed on client disconnect, cancellation, or error
      return "deny";
    }
  }

  private async runSessionPrompt(
    session: ActiveSession,
    promptText: string
  ): Promise<{ stopReason: "end_turn" | "cancelled" | "max_turn_requests"; errorMessage?: string }> {
    const controller = new AbortController();
    session.activeAbortController = controller;
    const progressBuffers = new Map<string, string>();
    let lastStreamError: string | undefined;
    let stopReason: "end_turn" | "cancelled" | "max_turn_requests" = "end_turn";

    try {
      for await (const event of session.agent.run(promptText, controller.signal)) {
        switch (event.type) {
          case "llm_event": {
            const ev = event.event;
            if (ev.type === "thinking_delta" && ev.delta.length > 0) {
              this.sendNotification("session/update", {
                sessionId: session.sessionId,
                update: {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: ev.delta },
                },
              });
            } else if (ev.type === "text_delta" && ev.delta.length > 0) {
              this.sendNotification("session/update", {
                sessionId: session.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: ev.delta },
                },
              });
            } else if (ev.type === "error") {
              lastStreamError = ev.error.message;
              this.logError(`LLM stream error: ${ev.error.message}`);
            }
            break;
          }

          case "tool_start": {
            session.activeToolCallId = event.toolUseId;
            progressBuffers.set(event.toolUseId, "");
            this.sendNotification("session/update", {
              sessionId: session.sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: event.toolUseId,
                title: formatToolTitle(event.name, event.input),
                kind: mapToolKind(event.name),
                status: "in_progress",
                rawInput: event.input,
              },
            });
            break;
          }

          case "tool_progress": {
            const accumulated = (progressBuffers.get(event.toolUseId) ?? "") + event.chunk;
            progressBuffers.set(event.toolUseId, accumulated);
            this.sendNotification("session/update", {
              sessionId: session.sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: event.toolUseId,
                status: "in_progress",
                content: [
                  {
                    type: "content",
                    content: { type: "text", text: accumulated },
                  },
                ],
              },
            });
            break;
          }

          case "tool_end": {
            if (session.activeToolCallId === event.toolUseId) {
              session.activeToolCallId = null;
            }
            progressBuffers.delete(event.toolUseId);
            this.sendNotification("session/update", {
              sessionId: session.sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: event.toolUseId,
                status: event.result.isError ? "failed" : "completed",
                rawOutput: {
                  content: event.result.content,
                  isError: event.result.isError ?? false,
                  ...(event.result.details ? { details: event.result.details } : {}),
                },
                content: [
                  {
                    type: "content",
                    content: { type: "text", text: event.result.content },
                  },
                ],
              },
            });
            break;
          }

          case "turn_end": {
            if (event.reason === "aborted") {
              stopReason = "cancelled";
            } else if (event.reason === "max_turns") {
              stopReason = "max_turn_requests";
            } else if (event.reason === "doom_loop") {
              this.logError(`Session ${session.sessionId} stopped: doom-loop circuit breaker triggered`);
              stopReason = "end_turn";
            } else if (event.reason === "error") {
              return {
                stopReason: "end_turn",
                errorMessage: lastStreamError ?? "Agent turn failed with an error",
              };
            } else {
              stopReason = "end_turn";
            }
            break;
          }

          case "turn_start":
          case "steered":
            break;
        }
      }
    } finally {
      if (session.activeAbortController === controller) {
        session.activeAbortController = null;
      }
      session.activeToolCallId = null;
    }

    if (controller.signal.aborted) {
      return { stopReason: "cancelled" };
    }
    return { stopReason };
  }
}

export function createAcpServer(options: AcpServerOptions): AcpStdioServer {
  return new AcpStdioServer(options);
}

function getPackageVersion(): string {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback
  }
  return "0.1.1";
}

function loadEnvWithFallback(cwd: string): void {
  if (typeof process.loadEnvFile !== "function") {
    return;
  }

  // Try workspace cwd .env first, then tau installation root .env as fallback
  // (critical when Paseo spawns tau inside another project's worktree).
  const tauRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const candidates = [resolve(cwd, ".env"), resolve(tauRoot, ".env")];
  const seen = new Set<string>();

  for (const envPath of candidates) {
    if (seen.has(envPath) || !existsSync(envPath)) continue;
    seen.add(envPath);
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore malformed optional .env file
    }
  }
}

function createDefaultAcpAgentFactory(stderr: Writable): AcpServerOptions["createAgent"] {
  const executor = createDefaultCommandExecutor({
    onFallbackWarning: (msg) => {
      if (!stderr.writableEnded) {
        stderr.write(`${msg}\n`);
      }
    },
  });

  return async ({ sessionId, cwd, onApproval, mcpServers, registerCleanup }) => {
    loadEnvWithFallback(cwd);

    const providerName = (
      process.env["TAU_PROVIDER"] ??
      process.env["NANO_PI_PROVIDER"] ??
      "openai"
    )
      .trim()
      .toLowerCase();
    const isOllamaCloud = providerName === "ollama-cloud" || providerName === "ollama";

    const apiKey = isOllamaCloud
      ? (process.env["OLLAMA_API_KEY"] ?? process.env["OPENAI_API_KEY"] ?? "")
      : (process.env["OPENAI_API_KEY"] ?? "");
    const baseUrl =
      process.env["OPENAI_BASE_URL"] ||
      (isOllamaCloud ? "https://ollama.com/v1" : undefined);
    const model =
      process.env["TAU_MODEL"] ??
      process.env["NANO_PI_MODEL"] ??
      (isOllamaCloud ? "deepseek-v4.1-flash:1017" : "gpt-4o-mini");

    if (!apiKey) {
      const keyName = isOllamaCloud ? "OLLAMA_API_KEY" : "OPENAI_API_KEY";
      throw new Error(`Missing ${keyName}. Configure ${keyName} in tau .env or environment.`);
    }

    const rawProvider = new OpenAIProvider({
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
    });
    const provider = new RetryingProvider(rawProvider, {
      onRetry: ({ attempt, maxRetries, delayMs, error }) => {
        if (!stderr.writableEnded) {
          stderr.write(
            `[tau:acp] LLM retry ${attempt}/${maxRetries} in ${delayMs}ms: ${error.message}\n`
          );
        }
      },
    });
    const compactor = new SessionCompactor({ provider, model });
    const sessionPath = join(cwd, ".tau", "acp-sessions", `${sessionId}.jsonl`);
    const sessionStore = new JsonlSessionStore(sessionPath);
    const extensions = new ExtensionRegistry({
      onHookError: (event, err) => {
        if (!stderr.writableEnded) {
          stderr.write(
            `[tau:acp] extension error in ${event}: ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      },
    });
    const extensionManager = new DynamicExtensionManager(cwd, extensions, {
      onWarning: (filePath, message) => {
        if (!stderr.writableEnded) {
          stderr.write(`[tau:acp] extension warning (${filePath}): ${message}\n`);
        }
      },
      onError: (filePath, err) => {
        if (!stderr.writableEnded) {
          stderr.write(
            `[tau:acp] extension load failed (${filePath}): ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      },
    });
    await extensionManager.loadAll();

    const mcpManager = new McpManager(extensions, {
      onWarning: (msg) => {
        if (!stderr.writableEnded) {
          stderr.write(`[tau:acp] ${msg}\n`);
        }
      },
      onError: (serverName, err) => {
        if (!stderr.writableEnded) {
          stderr.write(
            `[tau:acp] mcp connect failed (${serverName}): ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      },
    });
    await mcpManager.loadFromConfig(cwd, mcpServers ?? []);
    registerCleanup?.(async () => {
      await mcpManager.closeAll();
      extensionManager.unloadAll();
    });

    const projectContext = loadProjectContext(cwd);
    const skillRegistry = discoverSkills(cwd);
    const searchProvider = createWebSearchProvider({
      onWarning: (msg) => {
        if (!stderr.writableEnded) {
          stderr.write(`${msg}\n`);
        }
      },
    });
    const tools = [
      readTool,
      globTool,
      grepTool,
      writeTool,
      editTool,
      createBashTool({ executor }),
      createSubagentTool({
        provider,
        model,
        readonlyTools: [readTool, globTool, grepTool],
      }),
      ...(searchProvider ? createWebTools(searchProvider) : []),
      ...(skillRegistry.list().length > 0 ? [createLoadSkillTool(() => skillRegistry)] : []),
    ];

    const basePrompt =
      "You are tau, a concise and pragmatic personal coding & learning assistant running via ACP. You have access to read, glob, grep, write, edit, bash, and delegate_explore tools in the current workspace. Prefer glob/grep over bash for code search, inspect files before editing, keep changes minimal, and report results accurately. Safety policy: physical file deletion is permanently forbidden—never attempt rm, unlink, rmdir, or git clean; if a file needs to be deleted, instruct the user to delete it manually.";

    return new TauAgent({
      provider,
      model,
      cwd,
      tools,
      sessionStore,
      compactor,
      extensions,
      security: { onApproval },
      systemPrompt: composeSystemPrompt({
        basePrompt,
        projectContext,
        skillsIndex: skillRegistry.buildPromptIndex(),
      }),
    });
  };
}

// Standalone stdio ACP entry point (`pnpm acp` or `tsx src/surfaces/acp.ts`)
const isDirectExecution =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const server = createAcpServer({
    createAgent: createDefaultAcpAgentFactory(process.stderr),
  });
  server.start();
}
