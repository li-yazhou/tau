import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  IMAGE_MIME_TYPES,
  type ImageBlock,
  type ImageMimeType,
  type Message,
  type UserInputBlock,
} from "@tau/ai";
import {
  composeSystemPromptWithSections,
  DynamicExtensionManager,
  ExtensionRegistry,
  formatContextBudgetReport,
  JsonlSessionStore,
  loadProjectContext,
  restoreBackup,
  SessionCompactor,
  SessionTracer,
  TAU_VERSION,
  TauAgent,
  warmupBashAstParser,
  type AgentPrompt,
  type ApprovalHandler,
  type ApprovalOutcome,
  type ApprovalRequest,
  type ExecutionMode,
} from "@tau/core";
import {
  createBashTool,
  createDefaultCommandExecutor,
  createJitiModuleLoader,
  createLoadSkillTool,
  createSubagentTool,
  createToolResultExternalizer,
  createWebSearchProvider,
  createWebTools,
  discoverSkills,
  editTool,
  globTool,
  grepTool,
  isValidSessionId,
  McpManager,
  parseAcpMcpServers,
  readTool,
  resolveRuntimeConfig,
  writeTool,
  type MCPServerConfig,
  type ModelRegistry,
} from "@tau/agent";
import { resolveTauRepoRoot } from "../runtime-paths.js";

const ACP_PROTOCOL_VERSION = 1;

const ACP_AVAILABLE_MODES = [
  {
    id: "code",
    name: "Code",
    description: "Standard coding mode with Fail-Closed L1/L2 approvals and L3 safety guardrails.",
  },
  {
    id: "plan",
    name: "Plan",
    description: "Read-only planning mode. Writes, edits, mutating bash, and web tools are blocked.",
  },
] as const;

const ACP_AVAILABLE_COMMANDS = [
  { name: "plan", description: "Switch session to read-only Plan Mode" },
  { name: "code", description: "Switch session back to Code Mode" },
  { name: "compact", description: "Compact conversation history into a concise summary" },
  {
    name: "undo",
    description: "Restore the latest pre-write backup snapshot (or pass a specific backup ID)",
    input: { hint: "[backup_id]" },
  },
  { name: "context", description: "Inspect current context window budget breakdown" },
  { name: "stats", description: "Show session token, cache hit rate, and tool latency stats" },
] as const;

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
  /** True when invoked by `session/load` to resume an existing persisted session */
  readonly isLoad?: boolean;
  /** Stdio or remote HTTP/SSE MCP servers injected by the ACP host (e.g. Paseo) */
  readonly mcpServers?: readonly MCPServerConfig[];
  /** Register async cleanup hooks (e.g. closing MCP child processes) when the ACP server stops */
  readonly registerCleanup?: (cleanup: () => void | Promise<void>) => void;
}

export interface AcpSessionHandle {
  readonly agent: TauAgent;
  readonly models?: ModelRegistry;
  readonly tracer?: SessionTracer;
  /** When `isLoad` is true, indicates whether the persisted session existed on disk */
  readonly persistedSessionExists?: boolean;
}

export interface AcpServerOptions {
  readonly input?: Readable;
  readonly output?: Writable;
  readonly stderr?: Writable;
  readonly version?: string;
  readonly createAgent: (
    params: AcpSessionFactoryParams
  ) => TauAgent | AcpSessionHandle | Promise<TauAgent | AcpSessionHandle>;
}

interface ActiveSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly agent: TauAgent;
  readonly models?: ModelRegistry;
  readonly tracer: SessionTracer;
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

function isSessionHandle(val: TauAgent | AcpSessionHandle): val is AcpSessionHandle {
  return typeof val === "object" && val !== null && "agent" in val && val.agent instanceof TauAgent;
}

function extractPromptInput(rawPrompt: unknown): {
  readonly prompt: AgentPrompt | null;
  readonly plainText: string;
} {
  if (typeof rawPrompt === "string") {
    const trimmed = rawPrompt.trim();
    return { prompt: trimmed.length > 0 ? trimmed : null, plainText: trimmed };
  }
  if (!Array.isArray(rawPrompt)) {
    return { prompt: null, plainText: "" };
  }

  const textParts: string[] = [];
  const images: ImageBlock[] = [];

  for (const item of rawPrompt) {
    if (typeof item === "string") {
      textParts.push(item);
      continue;
    }
    if (item === null || typeof item !== "object") {
      continue;
    }
    const block = item as Record<string, unknown>;
    if (block["type"] === "text" && typeof block["text"] === "string") {
      textParts.push(block["text"]);
    } else if (
      block["type"] === "image" &&
      typeof block["data"] === "string" &&
      block["data"].trim().length > 0
    ) {
      const rawMime =
        typeof block["mimeType"] === "string" ? block["mimeType"].trim().toLowerCase() : "";
      const normalizedMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
      const mimeType: ImageMimeType = (IMAGE_MIME_TYPES as readonly string[]).includes(
        normalizedMime
      )
        ? (normalizedMime as ImageMimeType)
        : "image/png";
      images.push({
        type: "image",
        mimeType,
        data: block["data"].trim(),
      });
    } else if (block["type"] === "resource" && block["resource"] && typeof block["resource"] === "object") {
      const res = block["resource"] as Record<string, unknown>;
      const uri = typeof res["uri"] === "string" ? res["uri"] : "resource";
      if (typeof res["text"] === "string") {
        textParts.push(`[Context: ${uri}]\n${res["text"]}`);
      }
    } else if (block["type"] === "resource_link" && typeof block["uri"] === "string") {
      const label = typeof block["name"] === "string" ? block["name"] : block["uri"];
      textParts.push(`[Resource: ${label} (${block["uri"]})]`);
    }
  }

  const plainText = textParts.join("\n\n").trim();
  if (!plainText && images.length === 0) {
    return { prompt: null, plainText: "" };
  }
  if (images.length === 0) {
    return { prompt: plainText, plainText };
  }

  const blocks: UserInputBlock[] = [];
  if (plainText) {
    blocks.push({ type: "text", text: plainText });
  }
  blocks.push(...images);
  return { prompt: blocks, plainText };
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
    this.version = options.version ?? TAU_VERSION;
    this.createAgent = options.createAgent;
  }

  start(): void {
    void warmupBashAstParser().catch(() => {});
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
              loadSession: true,
              promptCapabilities: {
                image: true,
                audio: false,
                embeddedContext: true,
              },
              mcpCapabilities: {
                http: true,
                sse: true,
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
          const { session } = await this.initializeSession({
            sessionId,
            cwd,
            rawMcpServers: params["mcpServers"],
            isLoad: false,
          });

          if (hasId) {
            this.sendResult(req.id ?? null, {
              sessionId,
              modes: this.buildModesState(session),
              models: this.buildModelsState(session),
            });
          }
          this.sendAvailableCommandsUpdate(sessionId);
          return;
        }

        case "session/load": {
          const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"].trim() : "";
          if (!sessionId || !isValidSessionId(sessionId)) {
            if (hasId) {
              this.sendError(req.id ?? null, -32602, `Invalid sessionId: "${sessionId}"`);
            }
            return;
          }
          const cwd =
            typeof params["cwd"] === "string" && params["cwd"].trim().length > 0
              ? resolve(params["cwd"])
              : process.cwd();

          let session = this.sessions.get(sessionId);
          if (!session) {
            const loaded = await this.initializeSession({
              sessionId,
              cwd,
              rawMcpServers: params["mcpServers"],
              isLoad: true,
            });
            if (loaded.persistedSessionExists === false) {
              await this.disposeSession(sessionId);
              if (hasId) {
                this.sendError(req.id ?? null, -32602, `Session not found: "${sessionId}"`);
              }
              return;
            }
            session = loaded.session;
          }

          this.replaySessionHistory(session);
          this.sendAvailableCommandsUpdate(sessionId);
          if (hasId) {
            this.sendResult(req.id ?? null, {
              modes: this.buildModesState(session),
              models: this.buildModelsState(session),
            });
          }
          return;
        }

        case "session/set_mode": {
          const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
          const modeId = typeof params["modeId"] === "string" ? params["modeId"].trim().toLowerCase() : "";
          const session = this.sessions.get(sessionId);
          if (!session) {
            if (hasId) {
              this.sendError(req.id ?? null, -32602, `Unknown sessionId: "${sessionId}"`);
            }
            return;
          }
          if (modeId !== "code" && modeId !== "plan") {
            if (hasId) {
              this.sendError(
                req.id ?? null,
                -32602,
                `Unsupported modeId: "${modeId}". Expected "code" or "plan".`
              );
            }
            return;
          }

          session.agent.setMode(modeId as ExecutionMode);
          this.sendCurrentModeUpdate(sessionId, modeId as ExecutionMode);
          if (hasId) this.sendResult(req.id ?? null, {});
          return;
        }

        case "session/set_model": {
          const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
          const modelId = typeof params["modelId"] === "string" ? params["modelId"].trim() : "";
          const session = this.sessions.get(sessionId);
          if (!session) {
            if (hasId) {
              this.sendError(req.id ?? null, -32602, `Unknown sessionId: "${sessionId}"`);
            }
            return;
          }
          if (!modelId) {
            if (hasId) {
              this.sendError(req.id ?? null, -32602, "Field 'modelId' must be a non-empty string");
            }
            return;
          }

          try {
            await this.switchSessionModel(session, modelId);
            if (hasId) this.sendResult(req.id ?? null, {});
          } catch (err) {
            if (hasId) {
              this.sendError(
                req.id ?? null,
                -32602,
                err instanceof Error ? err.message : String(err)
              );
            }
          }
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

          const { prompt, plainText } = extractPromptInput(params["prompt"]);
          if (!prompt) {
            if (hasId) {
              this.sendError(
                req.id ?? null,
                -32602,
                "Field 'prompt' must contain non-empty text or image content"
              );
            }
            return;
          }

          // Intercept advertised slash commands when sent as plain text
          let effectivePrompt: AgentPrompt = prompt;
          if (typeof prompt === "string" && plainText.startsWith("/")) {
            const slashOutcome = await this.tryHandleSlashCommand(session, plainText);
            if (slashOutcome.handled) {
              if (hasId) this.sendResult(req.id ?? null, { stopReason: "end_turn" });
              return;
            }
            if (slashOutcome.expandedPrompt !== undefined) {
              effectivePrompt = slashOutcome.expandedPrompt;
            }
          }

          const outcome = await this.runSessionPrompt(session, effectivePrompt);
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

  private async initializeSession(params: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly rawMcpServers: unknown;
    readonly isLoad: boolean;
  }): Promise<{ readonly session: ActiveSession; readonly persistedSessionExists?: boolean }> {
    const mcpServers = parseAcpMcpServers(params.rawMcpServers, params.cwd, (msg) => {
      this.logError(msg);
    });
    const cleanups: Array<() => void | Promise<void>> = [];

    const onApproval: ApprovalHandler = async (approvalReq, signal) => {
      return await this.requestClientPermission(params.sessionId, approvalReq, signal);
    };

    const created = await this.createAgent({
      sessionId: params.sessionId,
      cwd: params.cwd,
      onApproval,
      isLoad: params.isLoad,
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
      registerCleanup: (fn) => {
        cleanups.push(fn);
      },
    });

    const handle: AcpSessionHandle = isSessionHandle(created) ? created : { agent: created };
    const modelState = handle.agent.getModelState();
    const tracer =
      handle.tracer ??
      new SessionTracer({
        sessionId: params.sessionId,
        model: modelState.model,
      });

    if (params.isLoad) {
      await handle.agent.loadSession();
      if (handle.models) {
        const recorded = await handle.agent.getRecordedModelChange();
        if (recorded?.profile && handle.models.has(recorded.profile)) {
          try {
            const restored = handle.models.resolve(recorded.profile);
            await handle.agent.switchModel({ ...restored, persist: false });
            tracer.setModel(restored.model);
          } catch {
            // Keep default model if recorded profile is unavailable
          }
        }
      }
    }

    const session: ActiveSession = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      agent: handle.agent,
      ...(handle.models ? { models: handle.models } : {}),
      tracer,
      cleanups,
      activeAbortController: null,
      activeToolCallId: null,
    };

    this.sessions.set(params.sessionId, session);
    return {
      session,
      ...(handle.persistedSessionExists !== undefined
        ? { persistedSessionExists: handle.persistedSessionExists }
        : {}),
    };
  }

  private async disposeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    session.activeAbortController?.abort();
    session.agent.abort();
    for (const cleanup of session.cleanups) {
      try {
        await cleanup();
      } catch {
        // Ignore cleanup errors
      }
    }
    session.cleanups.length = 0;
  }

  private buildModesState(session: ActiveSession): {
    readonly currentModeId: ExecutionMode;
    readonly availableModes: typeof ACP_AVAILABLE_MODES;
  } {
    return {
      currentModeId: session.agent.getMode(),
      availableModes: ACP_AVAILABLE_MODES,
    };
  }

  private buildModelsState(session: ActiveSession): {
    readonly currentModelId: string;
    readonly availableModels: Array<{
      readonly modelId: string;
      readonly name: string;
      readonly description?: string;
    }>;
  } {
    const active = session.agent.getModelState();
    if (session.models) {
      const profiles = session.models.listProfiles();
      const availableModels = profiles.map((p) => ({
        modelId: p.name,
        name: `${p.name} (${p.model})`,
        description: `${p.provider}${p.reasoningEffort ? ` · reasoning=${p.reasoningEffort}` : ""}`,
      }));
      const currentModelId = active.profile ?? profiles[0]?.name ?? active.model;
      return { currentModelId, availableModels };
    }
    const fallbackId = active.profile ?? active.model;
    return {
      currentModelId: fallbackId,
      availableModels: [{ modelId: fallbackId, name: active.model }],
    };
  }

  private async switchSessionModel(session: ActiveSession, modelId: string): Promise<void> {
    if (!session.models) {
      throw new Error(`Model switching is not configured for session "${session.sessionId}"`);
    }
    let targetProfile = modelId;
    if (!session.models.has(targetProfile)) {
      const matched = session.models.listProfiles().find((p) => p.model === modelId);
      if (!matched) {
        const available = session.models
          .listProfiles()
          .map((p) => p.name)
          .join(", ");
        throw new Error(
          `Unknown modelId "${modelId}". Available profiles: ${available || "(none)"}`
        );
      }
      targetProfile = matched.name;
    }
    const resolved = session.models.resolve(targetProfile);
    await session.agent.switchModel({ ...resolved, persist: true });
    session.tracer.setModel(resolved.model);
  }

  private sendCurrentModeUpdate(sessionId: string, modeId: ExecutionMode): void {
    this.sendNotification("session/update", {
      sessionId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: modeId,
      },
    });
  }

  private sendAvailableCommandsUpdate(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    const builtInNames = new Set<string>(ACP_AVAILABLE_COMMANDS.map((c) => c.name));
    const extCommands = (session?.agent.getExtensions()?.getRegisteredCommands() ?? [])
      .filter((cmd) => !builtInNames.has(cmd.name))
      .map((cmd) => ({
        name: cmd.name,
        description: cmd.description,
        ...(cmd.usage ? { input: { hint: cmd.usage } } : {}),
      }));

    this.sendNotification("session/update", {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [...ACP_AVAILABLE_COMMANDS, ...extCommands],
      },
    });
  }

  private sendAgentTextChunk(sessionId: string, text: string): void {
    this.sendNotification("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    });
  }

  private replaySessionHistory(session: ActiveSession): void {
    const messages = session.agent.getMessages();
    const toolResultsById = new Map<string, { content: string; isError: boolean }>();
    for (const msg of messages) {
      if (msg.role === "user") {
        for (const block of msg.content) {
          if (block.type === "tool_result") {
            toolResultsById.set(block.toolUseId, {
              content: block.content,
              isError: Boolean(block.isError),
            });
          }
        }
      }
    }

    for (const msg of messages) {
      this.replayMessage(session.sessionId, msg, toolResultsById);
    }
  }

  private replayMessage(
    sessionId: string,
    msg: Message,
    toolResultsById: ReadonlyMap<string, { content: string; isError: boolean }>
  ): void {
    if (msg.role === "user") {
      for (const block of msg.content) {
        if (block.type === "text" && block.text.length > 0) {
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: block.text },
            },
          });
        } else if (block.type === "image") {
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: `[Image: ${block.mimeType}]` },
            },
          });
        }
      }
      return;
    }

    if (msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "thinking" && block.thinking.length > 0) {
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: block.thinking },
            },
          });
        } else if (block.type === "text" && block.text.length > 0) {
          this.sendAgentTextChunk(sessionId, block.text);
        } else if (block.type === "tool_use") {
          const result = toolResultsById.get(block.id);
          this.sendNotification("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: block.id,
              title: formatToolTitle(block.name, block.input),
              kind: mapToolKind(block.name),
              status: result ? (result.isError ? "failed" : "completed") : "completed",
              rawInput: block.input,
            },
          });
          if (result) {
            this.sendNotification("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: block.id,
                status: result.isError ? "failed" : "completed",
                content: [
                  {
                    type: "content",
                    content: { type: "text", text: result.content },
                  },
                ],
              },
            });
          }
        }
      }
    }
  }

  private async tryHandleSlashCommand(
    session: ActiveSession,
    text: string
  ): Promise<{ readonly handled: boolean; readonly expandedPrompt?: string }> {
    const trimmed = text.trim();
    if (trimmed === "/plan") {
      session.agent.setMode("plan");
      this.sendCurrentModeUpdate(session.sessionId, "plan");
      this.sendAgentTextChunk(
        session.sessionId,
        "Switched to Plan Mode (read-only). Writes, edits, mutating bash, and web tools are blocked. Use /code to resume editing."
      );
      return { handled: true };
    }

    if (trimmed === "/code") {
      session.agent.setMode("code");
      this.sendCurrentModeUpdate(session.sessionId, "code");
      this.sendAgentTextChunk(
        session.sessionId,
        "Switched to Code Mode. Standard Fail-Closed L1/L2 approval workflow restored."
      );
      return { handled: true };
    }

    if (trimmed === "/compact") {
      const outcome = await session.agent.compactNow();
      if (!outcome) {
        this.sendAgentTextChunk(
          session.sessionId,
          "Nothing to compact yet (conversation is too short or compactor is not configured)."
        );
      } else {
        const preview = outcome.summary.trim().slice(0, 200);
        this.sendAgentTextChunk(
          session.sessionId,
          `Session compacted up to entry ${outcome.compactedUpToId}.${preview ? `\nSummary: ${preview}` : ""}`
        );
      }
      return { handled: true };
    }

    if (trimmed === "/undo" || trimmed.startsWith("/undo ")) {
      const requestedId = trimmed.slice("/undo".length).trim() || undefined;
      try {
        const res = await restoreBackup(session.cwd, requestedId);
        const safetyHint = res.safetyBackup ? ` (safety backup: ${res.safetyBackup.id})` : "";
        this.sendAgentTextChunk(
          session.sessionId,
          `Restored ${res.targetPath} from ${res.restoredId}${safetyHint}.`
        );
      } catch (err) {
        this.sendAgentTextChunk(
          session.sessionId,
          `Undo failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return { handled: true };
    }

    if (trimmed === "/context") {
      const report = session.agent.inspectContextBudget(session.tracer);
      this.sendAgentTextChunk(session.sessionId, formatContextBudgetReport(report));
      return { handled: true };
    }

    if (trimmed === "/stats") {
      const stats = session.tracer.getStats();
      const cachePct = `${Math.round(stats.cacheHitRate * 100)}%`;
      const ttft = stats.avgTtftMs !== null ? `${Math.round(stats.avgTtftMs)}ms` : "n/a";
      this.sendAgentTextChunk(
        session.sessionId,
        [
          `Session stats (${session.sessionId})`,
          `Model: ${session.agent.getModelState().model} · Mode: ${session.agent.getMode()}`,
          `Turns: ${stats.turnCount} · Input: ${stats.inputTokens} · Output: ${stats.outputTokens} · Cache hit: ${cachePct} · Avg TTFT: ${ttft}`,
          `Tools: ${stats.toolCallCount} call(s) (${stats.toolErrorCount} error(s))`,
        ].join("\n")
      );
      return { handled: true };
    }

    const registry = session.agent.getExtensions();
    if (registry) {
      const spaceIdx = trimmed.indexOf(" ");
      const rawCmd = spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx);
      const cmdArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
      const extCmd = registry.getCommand(rawCmd);
      if (extCmd) {
        const cmdResult = await registry.executeCommand(
          extCmd.name,
          cmdArgs,
          session.agent.getCommandContext()
        );
        if (cmdResult.error) {
          this.sendAgentTextChunk(session.sessionId, cmdResult.error);
          return { handled: true };
        }
        if (cmdResult.output) {
          this.sendAgentTextChunk(session.sessionId, cmdResult.output);
        }
        if (cmdResult.prompt && cmdResult.prompt.trim().length > 0) {
          return { handled: false, expandedPrompt: cmdResult.prompt };
        }
        return { handled: true };
      }
    }

    return { handled: false };
  }

  private async runSessionPrompt(
    session: ActiveSession,
    prompt: AgentPrompt
  ): Promise<{ stopReason: "end_turn" | "cancelled" | "max_turn_requests"; errorMessage?: string }> {
    const controller = new AbortController();
    session.activeAbortController = controller;
    const progressBuffers = new Map<string, string>();
    let lastStreamError: string | undefined;
    let stopReason: "end_turn" | "cancelled" | "max_turn_requests" = "end_turn";

    try {
      for await (const event of session.agent.run(prompt, controller.signal)) {
        session.tracer.observe(event);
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

function createDefaultAcpAgentFactory(stderr: Writable): AcpServerOptions["createAgent"] {
  const executor = createDefaultCommandExecutor({
    onFallbackWarning: (msg) => {
      if (!stderr.writableEnded) {
        stderr.write(`${msg}\n`);
      }
    },
  });
  const tauRoot = resolveTauRepoRoot();

  return async ({ sessionId, cwd, onApproval, mcpServers, registerCleanup }) => {
    const runtime = resolveRuntimeConfig({
      cwd,
      ...(tauRoot ? { fallbackEnvDirs: [tauRoot] } : {}),
      onRetry: ({ attempt, maxRetries, delayMs, error, profile }) => {
        if (!stderr.writableEnded) {
          stderr.write(
            `[tau:acp] LLM retry (${profile}) ${attempt}/${maxRetries} in ${delayMs}ms: ${error.message}\n`
          );
        }
      },
      onWarning: (msg) => {
        if (!stderr.writableEnded) {
          stderr.write(`[tau:acp] ${msg}\n`);
        }
      },
    });
    const compactor = new SessionCompactor({
      provider: runtime.compactModel.provider,
      model: runtime.compactModel.model,
      ...(runtime.compactModel.reasoningEffort
        ? { reasoningEffort: runtime.compactModel.reasoningEffort }
        : {}),
    });
    const sessionPath = join(cwd, ".tau", "acp-sessions", `${sessionId}.jsonl`);
    const persistedSessionExists = existsSync(sessionPath);
    const sessionStore = new JsonlSessionStore(sessionPath, {
      attachments: runtime.attachments,
    });
    const tracer = new SessionTracer({
      sessionId,
      model: runtime.defaultModel.model,
      traceFilePath: join(cwd, ".tau", "traces.jsonl"),
    });
    const extensions = new ExtensionRegistry({
      onHookError: (event, err) => {
        if (!stderr.writableEnded) {
          stderr.write(
            `[tau:acp] extension error in ${event}: ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      },
      onWarning: (message) => {
        if (!stderr.writableEnded) {
          stderr.write(`[tau:acp] extension warning: ${message}\n`);
        }
      },
    });
    const extensionManager = new DynamicExtensionManager(cwd, extensions, {
      moduleLoader: createJitiModuleLoader(),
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
      await tracer.flush();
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
        provider: runtime.exploreModel.provider,
        model: runtime.exploreModel.model,
        ...(runtime.exploreModel.reasoningEffort
          ? { reasoningEffort: runtime.exploreModel.reasoningEffort }
          : {}),
        readonlyTools: [readTool, globTool, grepTool],
      }),
      ...createWebTools(searchProvider),
      ...(skillRegistry.list().length > 0 ? [createLoadSkillTool(() => skillRegistry)] : []),
    ];

    const basePrompt =
      "You are tau, a concise and pragmatic personal coding & learning assistant running via ACP. You have access to read, glob, grep, write, edit, bash, and delegate_explore tools in the current workspace. Prefer glob/grep over bash for code search, inspect files before editing, keep changes minimal, and report results accurately. Safety policy: physical file deletion is permanently forbidden—never attempt rm, unlink, rmdir, or git clean; if a file needs to be deleted, instruct the user to delete it manually.";

    const composed = composeSystemPromptWithSections({
      basePrompt,
      projectContext,
      skillsIndex: skillRegistry.buildPromptIndex(),
    });

    const agent = new TauAgent({
      ...runtime.defaultModel,
      cwd,
      tools,
      sessionStore,
      compactor,
      pruner: {
        externalizer: createToolResultExternalizer(cwd),
      },
      extensions,
      security: { onApproval },
      systemPrompt: composed.prompt,
      systemPromptSections: composed.sections,
    });

    return {
      agent,
      models: runtime.models,
      tracer,
      persistedSessionExists,
    };
  };
}

export function runAcpStdioServer(
  options: { readonly input?: Readable; readonly output?: Writable; readonly stderr?: Writable } = {}
): AcpStdioServer {
  const stderr = options.stderr ?? process.stderr;
  const server = createAcpServer({
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
    stderr,
    createAgent: createDefaultAcpAgentFactory(stderr),
  });
  server.start();
  return server;
}

// Standalone stdio ACP entry point (`pnpm acp` or `tsx src/surfaces/acp.ts`)
const selfPath = fileURLToPath(import.meta.url);
const selfBase = basename(selfPath);
const isDirectExecution =
  (selfBase === "acp.ts" || selfBase === "acp.js") &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === selfPath;

if (isDirectExecution) {
  runAcpStdioServer();
}
