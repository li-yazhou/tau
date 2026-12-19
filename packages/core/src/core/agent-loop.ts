import { randomUUID } from "node:crypto";
import {
  getTauErrorCode,
  isTauError,
  TauError,
  type ContentBlock,
  type LLMProvider,
  type Message,
  type ReasoningEffort,
  type TauErrorCode,
} from "@tau/ai";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { ExtensionCommandContext } from "../extensions/types.js";
import { SessionGrantStore } from "../security/grants.js";
import { DefaultSecurityPolicy } from "../security/policy.js";
import {
  normalizeApprovalOutcome,
  type ApprovalHandler,
  type ExecutionMode,
  type SecurityGuardConfig,
  type SecurityPolicy,
  type SessionGrantReaderWriter,
} from "../security/types.js";
import type { SessionTracer } from "../observability/tracer.js";
import {
  estimateTextTokens,
  estimateToolsTokens,
  type SessionCompactor,
} from "../session/compactor.js";
import {
  inspectContextBudget,
  type ContextBudgetReport,
} from "../session/context-budget.js";
import type { SystemPromptSections } from "../session/memory.js";
import { ToolResultPruner, type ToolResultPrunerOptions } from "../session/pruner.js";
import type { SessionStore } from "../session/store.js";
import type { SessionEntry } from "../session/types.js";
import type {
  DecisionErrorObserver,
  DecisionObserver,
  HarnessCompactDecision,
  HarnessDecision,
  HarnessDecisionBase,
  HarnessLoopDecision,
  HarnessObserverErrorDecision,
  HarnessPruneDecision,
  HarnessSkippedDecision,
  RunDecisionReport,
} from "./decisions.js";
import { DoomLoopDetector, type DoomLoopConfig } from "./doom-loop.js";
import { AgentControlQueue } from "./queue.js";
import {
  executeToolSafely,
  toJSONSchemaToolDef,
  type AgentTool,
  type ToolResult,
} from "./tool.js";
import type { AgentEvent, AgentPrompt, AgentRuntime } from "./types.js";

export interface AgentLoopConfig {
  provider: LLMProvider;
  model: string;
  /** Display label of the upstream provider (e.g. "ollama-cloud"); defaults to `provider.name` */
  providerLabel?: string;
  /** Named config profile this model came from (metadata only) */
  profile?: string;
  reasoningEffort?: ReasoningEffort;
  /** Set to false to reject image input before calling the model (undefined = allowed) */
  supportsImages?: boolean;
  /** Model context window size in tokens (default: 128_000) */
  contextWindow?: number;
  systemPrompt: string;
  /** Optional structured breakdown of `systemPrompt` for exact `/context` reporting */
  systemPromptSections?: SystemPromptSections;
  tools?: AgentTool[];
  cwd?: string;
  maxTurns?: number;
  initialMessages?: Message[];
  sessionStore?: SessionStore;
  compactor?: SessionCompactor;
  /**
   * Prompt-Cache-friendly ToolResultPruner (enabled by default; pass a `ToolResultPruner`
   * instance, options object, or `false` to disable).
   */
  pruner?: ToolResultPruner | ToolResultPrunerOptions | false;
  extensions?: ExtensionRegistry;
  /** Kernel-level Fail-Closed security guard (defaults to DefaultSecurityPolicy) */
  security?: SecurityGuardConfig;
  /** Initial execution mode (`"code"` default or `"plan"` read-only planning mode) */
  mode?: ExecutionMode;
  /** Doom-loop circuit breaker config (enabled by default; set false to disable) */
  doomLoop?: DoomLoopConfig | false;
  /** Optional synchronous observer for sanitized per-turn Harness mechanism decisions */
  onDecision?: DecisionObserver;
  /** Optional isolated callback invoked when `onDecision` throws (never re-enters `onDecision`) */
  onDecisionError?: DecisionErrorObserver;
}

type HarnessDecisionPayload =
  | Omit<HarnessPruneDecision, keyof HarnessDecisionBase>
  | Omit<HarnessCompactDecision, keyof HarnessDecisionBase>
  | Omit<HarnessLoopDecision, keyof HarnessDecisionBase>
  | Omit<HarnessSkippedDecision, keyof HarnessDecisionBase>;

const PLAN_MODE_SYSTEM_ADDENDUM = [
  "",
  "## Active Execution Mode: PLAN (Read-Only)",
  "You are currently in **Plan Mode**. All file writes, edits, non-readonly shell commands, and external network tools are blocked by the security policy.",
  "- Use read-only tools (`read`, `glob`, `grep`, `load_skill`, `delegate_explore`, read-only `bash`) to inspect the codebase thoroughly.",
  "- Produce a concise, concrete, step-by-step implementation plan covering affected files, tradeoffs, and verification commands.",
  "- Do NOT attempt to write files or bypass the read-only guard. Wait for the user to review and switch back to `/code` mode.",
].join("\n");

export interface AgentModelState {
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportsImages?: boolean;
  readonly contextWindow: number;
}

export interface SwitchModelOptions {
  readonly provider: LLMProvider;
  readonly model: string;
  readonly providerLabel?: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportsImages?: boolean;
  readonly contextWindow?: number;
  /** Append a `model_change` entry to the SessionStore (default: true) */
  readonly persist?: boolean;
}

/**
 * Core multi-turn Agent Loop implementing AgentRuntime.
 * - Strictly decoupled from concrete LLM vendors, storage backends, and UI surfaces.
 * - Supports optional tree-structured SessionStore, SessionCompactor, and ExtensionRegistry.
 * - Maintains LLM protocol invariants by synthesizing tool_result blocks on abort/steer.
 */
export class TauAgent implements AgentRuntime {
  private provider: LLMProvider;
  private model: string;
  private providerLabel: string;
  private profile: string | undefined;
  private reasoningEffort: ReasoningEffort | undefined;
  private supportsImages: boolean | undefined;
  private contextWindow: number;
  private systemPrompt: string;
  private systemPromptSections: SystemPromptSections | undefined;
  private readonly baseTools: AgentTool[];
  private readonly cwd: string;
  private readonly maxTurns: number;
  private readonly messages: Message[];
  private readonly controlQueue = new AgentControlQueue();
  private readonly sessionStore?: SessionStore;
  private readonly compactor?: SessionCompactor;
  private readonly pruner?: ToolResultPruner;
  private readonly extensions?: ExtensionRegistry;
  private readonly securityPolicy: SecurityPolicy;
  private readonly approvalHandler?: ApprovalHandler;
  private readonly sessionGrants: SessionGrantReaderWriter;
  private readonly doomLoopConfig: DoomLoopConfig | false;
  private readonly onDecision?: DecisionObserver;
  private readonly onDecisionError?: DecisionErrorObserver;
  private mode: ExecutionMode;
  private leafId: string | null = null;
  private activeAbortController: AbortController | null = null;
  private lastExtensionSystemContext = "";
  private lastDecisionRunId: string | null = null;
  private lastObserverErrors: HarnessObserverErrorDecision[] = [];

  constructor(config: AgentLoopConfig) {
    this.provider = config.provider;
    this.model = config.model;
    this.providerLabel = config.providerLabel ?? config.provider.name;
    this.profile = config.profile;
    this.reasoningEffort = config.reasoningEffort;
    this.supportsImages = config.supportsImages;
    this.contextWindow = Math.max(1024, Math.floor(config.contextWindow ?? 128_000));
    this.systemPrompt = config.systemPrompt;
    this.systemPromptSections = config.systemPromptSections;
    this.cwd = config.cwd ?? process.cwd();
    this.maxTurns = config.maxTurns ?? 20;
    this.messages = config.initialMessages ? [...config.initialMessages] : [];
    this.baseTools = config.tools ? [...config.tools] : [];
    if (config.sessionStore) {
      this.sessionStore = config.sessionStore;
    }
    if (config.compactor) {
      this.compactor = config.compactor;
    }
    if (config.pruner !== false) {
      if (config.pruner instanceof ToolResultPruner) {
        this.pruner = config.pruner;
      } else {
        const prunerOpts = config.pruner ?? {};
        const compactorMax = this.compactor?.getMaxEstimatedTokens();
        this.pruner = new ToolResultPruner({
          ...prunerOpts,
          contextWindow: this.contextWindow,
          ...(compactorMax !== undefined ? { compactorMaxTokens: compactorMax } : {}),
        });
      }
    }
    if (config.extensions) {
      this.extensions = config.extensions;
    }
    this.securityPolicy = config.security?.policy ?? new DefaultSecurityPolicy();
    this.sessionGrants = config.security?.grants ?? new SessionGrantStore();
    this.doomLoopConfig = config.doomLoop === undefined ? {} : config.doomLoop;
    this.mode = config.mode ?? "code";
    if (config.security?.onApproval) {
      this.approvalHandler = config.security.onApproval;
    }
    if (config.onDecision) {
      this.onDecision = config.onDecision;
    }
    if (config.onDecisionError) {
      this.onDecisionError = config.onDecisionError;
    }
  }

  getMode(): ExecutionMode {
    return this.mode;
  }

  setMode(mode: ExecutionMode): void {
    if (this.isRunning()) {
      throw new TauError("INVALID_STATE", "Cannot change execution mode while a run is in progress");
    }
    this.mode = mode;
  }

  getExtensions(): ExtensionRegistry | undefined {
    return this.extensions;
  }

  getCommandContext(): ExtensionCommandContext {
    return {
      cwd: this.cwd,
      mode: this.mode,
      model: this.model,
      provider: this.providerLabel,
      ...(this.profile !== undefined ? { profile: this.profile } : {}),
      messages: this.messages,
    };
  }

  getSessionGrants(): SessionGrantReaderWriter {
    return this.sessionGrants;
  }

  isRunning(): boolean {
    return this.activeAbortController !== null;
  }

  getModelState(): AgentModelState {
    return {
      model: this.model,
      provider: this.providerLabel,
      ...(this.profile !== undefined ? { profile: this.profile } : {}),
      ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {}),
      ...(this.supportsImages !== undefined ? { supportsImages: this.supportsImages } : {}),
      contextWindow: this.contextWindow,
    };
  }

  getContextWindow(): number {
    return this.contextWindow;
  }

  getPruner(): ToolResultPruner | undefined {
    return this.pruner;
  }

  /**
   * Returns sanitized observer error statistics recorded during the active or most recent `run()`.
   */
  getLastDecisionReport(): RunDecisionReport {
    return {
      runId: this.lastDecisionRunId,
      observerErrorCount: this.lastObserverErrors.length,
      observerErrors: [...this.lastObserverErrors],
    };
  }

  /**
   * Inspects the current context window budget breakdown (system prompt sections,
   * tool schemas, conversation text, tool results, pruner savings, and cache hit trend).
   */
  inspectContextBudget(tracer?: SessionTracer): ContextBudgetReport {
    const toolDefs = [...this.getActiveToolMap().values()].map(toJSONSchemaToolDef);
    const projectedMessages = this.pruner
      ? this.pruner.projectCurrent(this.messages)
      : this.messages;
    const addendumParts: string[] = [];
    if (this.mode === "plan") {
      addendumParts.push(PLAN_MODE_SYSTEM_ADDENDUM);
    }
    if (this.lastExtensionSystemContext) {
      addendumParts.push(this.lastExtensionSystemContext);
    }
    const systemPromptAddendum = addendumParts.length > 0 ? addendumParts.join("\n\n") : undefined;

    return inspectContextBudget({
      systemPrompt: this.systemPrompt,
      ...(this.systemPromptSections ? { systemPromptSections: this.systemPromptSections } : {}),
      ...(systemPromptAddendum ? { systemPromptAddendum } : {}),
      tools: toolDefs,
      messages: this.messages,
      projectedMessages,
      ...(this.pruner ? { prunerStats: this.pruner.getStats() } : {}),
      contextWindow: this.contextWindow,
      ...(tracer ? { tracer } : {}),
    });
  }

  /**
   * Switches the active model between turns. Rejected while a run is in flight.
   * Records a `model_change` node on the active branch so history stays auditable.
   */
  async switchModel(options: SwitchModelOptions): Promise<void> {
    if (this.isRunning()) {
      throw new TauError("INVALID_STATE", "Cannot switch model while a run is in progress");
    }
    this.provider = options.provider;
    this.model = options.model;
    this.providerLabel = options.providerLabel ?? options.provider.name;
    this.profile = options.profile;
    this.reasoningEffort = options.reasoningEffort;
    this.supportsImages = options.supportsImages;
    if (options.contextWindow !== undefined) {
      this.contextWindow = Math.max(1024, Math.floor(options.contextWindow));
      this.pruner?.updateSoftThresholdFromContextWindow(
        this.contextWindow,
        this.compactor?.getMaxEstimatedTokens()
      );
    }

    if (options.persist !== false && this.sessionStore) {
      const entry: SessionEntry = {
        id: randomUUID(),
        parentId: this.leafId,
        timestamp: Date.now(),
        type: "model_change",
        model: this.model,
        provider: this.providerLabel,
        ...(this.profile !== undefined ? { profile: this.profile } : {}),
        ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {}),
      };
      await this.sessionStore.append(entry);
      this.leafId = entry.id;
    }
  }

  /** Returns the latest `model_change` on the active branch (used to restore a session's model). */
  async getRecordedModelChange(): Promise<Extract<SessionEntry, { type: "model_change" }> | null> {
    if (!this.sessionStore || this.leafId === null) {
      return null;
    }
    const entries = await this.sessionStore.getAll();
    const byId = new Map(entries.map((e) => [e.id, e] as const));
    const visited = new Set<string>();
    let currentId: string | null = this.leafId;
    while (currentId !== null && !visited.has(currentId)) {
      visited.add(currentId);
      const node = byId.get(currentId);
      if (!node) break;
      if (node.type === "model_change") return node;
      currentId = node.parentId;
    }
    return null;
  }

  getSystemPrompt(): string {
    return this.systemPrompt;
  }

  setSystemPrompt(prompt: string, sections?: SystemPromptSections): void {
    this.systemPrompt = prompt;
    this.systemPromptSections = sections;
  }

  getActiveToolNames(): string[] {
    return [...this.getActiveToolMap().keys()];
  }

  getMessages(): readonly Message[] {
    return this.messages;
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  async loadSession(leafId?: string): Promise<void> {
    if (!this.sessionStore) {
      return;
    }
    const entries = await this.sessionStore.getAll();
    if (entries.length === 0) {
      return;
    }

    let targetLeafId = leafId ?? null;
    if (targetLeafId === null) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry && (entry.type === "message" || entry.type === "compaction" || entry.type === "model_change")) {
          targetLeafId = entry.id;
          break;
        }
      }
    }

    if (targetLeafId !== null) {
      await this.checkout(targetLeafId);
    }
  }

  async checkout(entryId: string): Promise<void> {
    if (!this.sessionStore) {
      throw new TauError("INVALID_STATE", "Cannot checkout: no SessionStore configured");
    }
    await this.sessionStore.checkout(entryId);
    const rebuilt = await this.sessionStore.buildContext(entryId);
    this.leafId = entryId;
    this.messages.length = 0;
    this.messages.push(...rebuilt);
    this.pruner?.reset();
  }

  async compactNow(
    signal?: AbortSignal
  ): Promise<Extract<SessionEntry, { type: "compaction" }> | null> {
    if (!this.compactor || this.messages.length === 0) {
      return null;
    }
    const effectiveSignal = signal ?? new AbortController().signal;
    if (effectiveSignal.aborted) {
      throw new TauError("ABORTED", "Compaction aborted");
    }

    const entry = await this.compactor.compact({
      messages: this.messages,
      parentId: this.leafId,
      signal: effectiveSignal,
    });

    if (effectiveSignal.aborted) {
      throw new TauError("ABORTED", "Compaction aborted");
    }
    if (entry.summary.trim().length === 0) {
      throw new TauError("INVALID_STATE", "Compaction produced an empty summary");
    }

    if (this.sessionStore) {
      await this.sessionStore.append(entry);
      const rebuilt = await this.sessionStore.buildContext(entry.id);
      this.leafId = entry.id;
      this.messages.length = 0;
      this.messages.push(...rebuilt);
    } else {
      this.leafId = entry.id;
      this.messages.length = 0;
      this.messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `[Conversation summary up to entry ${entry.compactedUpToId}]\n${entry.summary}`,
          },
        ],
        timestamp: entry.timestamp,
      });
    }

    this.pruner?.reset();
    return entry;
  }

  steer(text: string): void {
    this.controlQueue.enqueueSteer(text);
  }

  followUp(text: string): void {
    this.controlQueue.enqueueFollowUp(text);
  }

  abort(): void {
    this.activeAbortController?.abort();
  }

  listSessionGrants(): readonly string[] {
    return this.sessionGrants.list();
  }

  revokeSessionGrant(key: string): boolean {
    return this.sessionGrants.revoke(key);
  }

  clearSessionGrants(): void {
    this.sessionGrants.clear();
  }

  private getActiveToolMap(): Map<string, AgentTool> {
    const map = new Map<string, AgentTool>();
    for (const tool of this.baseTools) {
      map.set(tool.name, tool);
    }
    if (this.extensions) {
      for (const tool of this.extensions.getRegisteredTools()) {
        map.set(tool.name, tool);
      }
    }
    return map;
  }

  private async appendMessage(message: Message): Promise<void> {
    this.messages.push(message);
    if (this.sessionStore) {
      const entry: SessionEntry = {
        id: randomUUID(),
        parentId: this.leafId,
        timestamp: message.timestamp,
        type: "message",
        message,
      };
      await this.sessionStore.append(entry);
      this.leafId = entry.id;
    }
  }

  async *run(
    prompt: AgentPrompt,
    externalSignal?: AbortSignal
  ): AsyncGenerator<AgentEvent, void, void> {
    const runId = randomUUID();
    let decisionSeq = 0;
    this.lastDecisionRunId = runId;
    this.lastObserverErrors = [];

    const emitDecision = (turnId: string, payload: HarnessDecisionPayload): void => {
      const seq = ++decisionSeq;
      if (!this.onDecision) {
        return;
      }
      const decision: HarnessDecision = {
        v: 1,
        runId,
        turnId,
        seq,
        ...payload,
      };
      try {
        this.onDecision(decision);
      } catch (err) {
        const errorDecision: HarnessObserverErrorDecision = {
          v: 1,
          runId,
          turnId,
          seq: ++decisionSeq,
          kind: "observer_error",
          failedKind: decision.kind,
          message: err instanceof Error ? err.message : String(err),
        };
        this.lastObserverErrors.push(errorDecision);
        if (this.onDecisionError) {
          try {
            this.onDecisionError(errorDecision);
          } catch {
            // Isolate secondary error observer failures from the main agent loop
          }
        }
      }
    };

    const promptContent: ContentBlock[] =
      typeof prompt === "string" ? [{ type: "text", text: prompt }] : [...prompt];

    if (this.supportsImages === false && promptContent.some((b) => b.type === "image")) {
      const visionError = new TauError(
        "INVALID_STATE",
        `Model "${this.model}" is configured without vision support (vision: false); switch to a vision-capable profile with /model or remove the image.`
      );
      yield {
        type: "llm_event",
        event: {
          type: "error",
          error: visionError,
        },
      };
      yield { type: "turn_end", reason: "error", errorCode: "INVALID_STATE" };
      return;
    }

    const controller = new AbortController();
    this.activeAbortController = controller;

    const onExternalAbort = (): void => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const signal = controller.signal;
    const doomLoopDetector =
      this.doomLoopConfig === false ? null : new DoomLoopDetector(this.doomLoopConfig);

    await this.appendMessage({
      role: "user",
      content: promptContent,
      timestamp: Date.now(),
    });

    try {
      let pendingDoomWarning:
        | {
            readonly toolUseId: string;
            readonly toolName: string;
            readonly count: number;
            readonly message: string;
          }
        | undefined;

      for (let turn = 0; turn < this.maxTurns; turn++) {
        if (signal.aborted) {
          yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
          return;
        }

        // Allocate turnId before pruning/compaction so mechanism decisions share this turn's id,
        // while keeping `yield turn_start` right before provider.stream() to preserve TTFT semantics.
        const turnId = randomUUID();

        const toolMap = this.getActiveToolMap();
        const toolDefs = [...toolMap.values()].map(toJSONSchemaToolDef);

        let callSystemPrompt =
          this.mode === "plan"
            ? `${this.systemPrompt}\n${PLAN_MODE_SYSTEM_ADDENDUM}`
            : this.systemPrompt;

        let ephemeralContextChunks: readonly string[] = [];
        if (this.extensions) {
          const contributions = await this.extensions.collectContextContributions({
            cwd: this.cwd,
            mode: this.mode,
            model: this.model,
            turnIndex: turn,
            messages: this.messages,
          });
          if (contributions.systemChunks.length > 0) {
            this.lastExtensionSystemContext = contributions.systemChunks.join("\n\n");
            callSystemPrompt = `${callSystemPrompt}\n\n${this.lastExtensionSystemContext}`;
          } else {
            this.lastExtensionSystemContext = "";
          }
          ephemeralContextChunks = contributions.ephemeralChunks;
        }

        const staticExtraTokens =
          estimateTextTokens(callSystemPrompt) + estimateToolsTokens(toolDefs);

        // Two-tier context governance:
        // 1) Cache-friendly ToolResultPruner (soft watermark, anchored prefix)
        // 2) Full LLM SessionCompactor only if projected context still exceeds hard watermark
        let callMessages: readonly Message[] = this.messages;
        if (this.pruner) {
          const projection = await this.pruner.project(this.messages, {
            extraTokens: staticExtraTokens,
          });
          callMessages = projection.messages;
          if (projection.prunedThisPass > 0) {
            emitDecision(turnId, {
              kind: "prune",
              prunedThisPass: projection.prunedThisPass,
              totalPrunedBlocks: projection.totalPrunedBlocks,
              activeSavedTokens: projection.savedEstimatedTokens,
            });
          }
        }

        if (this.compactor?.shouldCompact(callMessages)) {
          try {
            const compacted = await this.compactNow(signal);
            if (compacted) {
              callMessages = this.messages;
              emitDecision(turnId, {
                kind: "compact",
                outcome: "applied",
              });
            }
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            if (signal.aborted || isTauError(err, "ABORTED")) {
              emitDecision(turnId, {
                kind: "compact",
                outcome: "cancelled",
                reason,
              });
              yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
              return;
            }
            const isEmptySummary =
              isTauError(err, "INVALID_STATE") &&
              reason.toLowerCase().includes("empty summary");
            emitDecision(turnId, {
              kind: "compact",
              outcome: isEmptySummary ? "empty" : "failed",
              reason,
            });
          }
        }

        if (ephemeralContextChunks.length > 0) {
          callMessages = appendEphemeralContext(callMessages, ephemeralContextChunks);
        }

        yield { type: "turn_start", turnId };

        if (this.extensions) {
          const hooked = await this.extensions.runBeforeLlmCall({
            systemPrompt: callSystemPrompt,
            messages: [...callMessages],
          });
          callSystemPrompt = hooked.systemPrompt;
          callMessages = hooked.messages;
        }

        if (pendingDoomWarning !== undefined) {
          const warningToVerify = pendingDoomWarning;
          pendingDoomWarning = undefined;
          if (!signal.aborted && messageListContainsText(callMessages, warningToVerify.message)) {
            emitDecision(turnId, {
              kind: "loop",
              toolUseId: warningToVerify.toolUseId,
              toolName: warningToVerify.toolName,
              source: "streak",
              action: "delivered",
              count: warningToVerify.count,
            });
          }
        }

        let assistantMessage: Extract<Message, { role: "assistant" }> | undefined;
        let streamError: Error | undefined;

        for await (const llmEvent of this.provider.stream({
          model: this.model,
          systemPrompt: callSystemPrompt,
          messages: [...callMessages],
          tools: toolDefs,
          signal,
          ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
        })) {
          yield { type: "llm_event", event: llmEvent };
          if (llmEvent.type === "message_done") {
            assistantMessage = llmEvent.message;
          } else if (llmEvent.type === "error") {
            streamError = llmEvent.error;
          }
        }

        if (signal.aborted) {
          yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
          return;
        }

        if (streamError || !assistantMessage) {
          const errorCode = getTauErrorCode(streamError);
          yield {
            type: "turn_end",
            reason: "error",
            ...(errorCode ? { errorCode } : {}),
          };
          return;
        }

        await this.appendMessage(assistantMessage);

        const toolUses = assistantMessage.content.filter(
          (block): block is Extract<ContentBlock, { type: "tool_use" }> =>
            block.type === "tool_use"
        );

        if (toolUses.length === 0) {
          const nextFollowUp = this.controlQueue.dequeueFollowUp();
          if (nextFollowUp !== undefined) {
            await this.appendMessage({
              role: "user",
              content: [{ type: "text", text: nextFollowUp }],
              timestamp: Date.now(),
            });
            continue;
          }
          yield { type: "turn_end", reason: "completed" };
          return;
        }

        const toolResultBlocks: ContentBlock[] = [];
        let steeredMessage: string | undefined;
        let doomWarning:
          | {
              readonly toolUseId: string;
              readonly toolName: string;
              readonly count: number;
              readonly message: string;
            }
          | undefined;
        let doomHaltMessage: string | undefined;
        let abortedInToolLoop = false;

        const isConcurrentReadOnlyEligible = async (
          tu: Extract<ContentBlock, { type: "tool_use" }>
        ): Promise<boolean> => {
          const t = toolMap.get(tu.name);
          if (!t || t.readOnly !== true) {
            return false;
          }
          const decision = await this.securityPolicy.evaluate({
            toolName: tu.name,
            input: tu.input,
            cwd: this.cwd,
            toolReadOnly: true,
            mode: this.mode,
          });
          return decision.action === "allow";
        };

        const observeDoomLoop = (
          toolUseId: string,
          toolName: string,
          input: Record<string, unknown>,
          isError: boolean
        ): void => {
          if (!doomLoopDetector) return;
          const decision = doomLoopDetector.observe({ toolName, input, isError });
          if (decision.action === "halt" && decision.message) {
            doomHaltMessage = decision.message;
            emitDecision(turnId, {
              kind: "loop",
              toolUseId,
              toolName,
              source: "streak",
              action: "halt",
              count: decision.count,
            });
          } else if (decision.action === "warn" && decision.message) {
            doomWarning = {
              toolUseId,
              toolName,
              count: decision.count,
              message: decision.message,
            };
            emitDecision(turnId, {
              kind: "loop",
              toolUseId,
              toolName,
              source: "streak",
              action: "warn",
              count: decision.count,
            });
          }
        };

        const skipRemainingTools = (
          startIndex: number,
          reason: "abort" | "steer" | "halt"
        ): string[] => {
          const skippedIds: string[] = [];
          const content =
            reason === "abort"
              ? "Skipped due to user abort"
              : reason === "halt"
                ? "Skipped due to doom-loop halt"
                : "Skipped due to user steering";
          for (let j = startIndex; j < toolUses.length; j++) {
            const skipped = toolUses[j];
            if (!skipped) continue;
            skippedIds.push(skipped.id);
            toolResultBlocks.push({
              type: "tool_result",
              toolUseId: skipped.id,
              content,
              isError: true,
            });
            emitDecision(turnId, {
              kind: "skipped",
              toolUseId: skipped.id,
              toolName: skipped.name,
              reason,
            });
          }
          return skippedIds;
        };

        let i = 0;
        while (i < toolUses.length) {
          const toolUse = toolUses[i];
          if (!toolUse) {
            i++;
            continue;
          }

          // Unified pre-dispatch gate with strict precedence: abort > doom_loop > steer
          if (signal.aborted) {
            abortedInToolLoop = true;
            skipRemainingTools(i, "abort");
            break;
          }

          if (doomHaltMessage !== undefined) {
            skipRemainingTools(i, "halt");
            break;
          }

          const drainedSteer = this.controlQueue.drainSteer();
          if (drainedSteer !== undefined) {
            steeredMessage = drainedSteer;
            const skippedToolIds = skipRemainingTools(i, "steer");
            yield { type: "steered", skippedToolIds, message: steeredMessage };
            break;
          }

          // Collect maximal contiguous run of policy-allowed readOnly tools for concurrent execution
          let batchEnd = i;
          while (batchEnd < toolUses.length) {
            const candidate = toolUses[batchEnd];
            if (!candidate || !(await isConcurrentReadOnlyEligible(candidate))) {
              break;
            }
            batchEnd++;
          }

          const batchSize = batchEnd - i;
          if (batchSize >= 2) {
            const batch = toolUses.slice(i, batchEnd);
            for (const item of batch) {
              yield {
                type: "tool_start",
                toolUseId: item.id,
                name: item.name,
                input: item.input,
              };
            }

            const batchResults = yield* runReadOnlyBatchConcurrently(
              batch,
              toolMap,
              {
                cwd: this.cwd,
                signal,
                ...(this.extensions ? { extensions: this.extensions } : {}),
              }
            );

            for (let slot = 0; slot < batch.length; slot++) {
              const item = batch[slot];
              const res = batchResults[slot];
              if (!item || !res) continue;
              toolResultBlocks.push({
                type: "tool_result",
                toolUseId: item.id,
                content: res.content,
                isError: res.isError ?? false,
              });
              observeDoomLoop(item.id, item.name, item.input, res.isError ?? false);
            }

            i = batchEnd;
            continue;
          }

          yield {
            type: "tool_start",
            toolUseId: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
          };

          const startMs = Date.now();
          let result: ToolResult;

          const tool = toolMap.get(toolUse.name);
          const policyDecision = await this.securityPolicy.evaluate({
            toolName: toolUse.name,
            input: toolUse.input,
            cwd: this.cwd,
            mode: this.mode,
            ...(tool?.readOnly !== undefined ? { toolReadOnly: tool.readOnly } : {}),
          });

          if (policyDecision.action === "deny") {
            result = {
              content: `[SECURITY BLOCKED] ${policyDecision.reason}`,
              isError: true,
              errorCode: "SECURITY_HARD_DENY",
            };
          } else {
            let approved = true;
            let denialMessage = "";
            let denialErrorCode: TauErrorCode = "APPROVAL_DENIED";

            if (policyDecision.action === "ask") {
              const grantKey = policyDecision.request.grantKey;
              if (grantKey && this.sessionGrants.has(grantKey)) {
                approved = true;
              } else if (!this.approvalHandler) {
                approved = false;
                denialErrorCode = "SECURITY_HARD_DENY";
                denialMessage = `[SECURITY BLOCKED] ${policyDecision.request.reason} (Fail-Closed: no approval handler configured).`;
              } else {
                try {
                  const rawDecision = await this.approvalHandler(policyDecision.request, signal);
                  const outcome = normalizeApprovalOutcome(rawDecision);
                  if (signal.aborted || outcome === "deny") {
                    approved = false;
                    denialErrorCode = signal.aborted ? "ABORTED" : "APPROVAL_DENIED";
                    denialMessage = `[APPROVAL DENIED] ${policyDecision.request.summary}: user denied approval. Stop and ask the user how to proceed instead of trying alternative commands or workarounds for the same goal.`;
                  } else if (outcome === "allow_session" && grantKey) {
                    this.sessionGrants.grant(grantKey);
                  }
                } catch (err) {
                  approved = false;
                  if (isTauError(err, "APPROVAL_TIMEOUT")) {
                    denialErrorCode = "APPROVAL_TIMEOUT";
                    denialMessage = `[APPROVAL TIMEOUT] ${policyDecision.request.summary}: approval request timed out (Fail-Closed).`;
                  } else {
                    denialErrorCode = getTauErrorCode(err) ?? "SECURITY_HARD_DENY";
                    denialMessage = `[SECURITY BLOCKED] Approval handler failed (Fail-Closed): ${
                      err instanceof Error ? err.message : String(err)
                    }`;
                  }
                }
              }
            }

            if (!approved) {
              result = {
                content: denialMessage,
                isError: true,
                errorCode: denialErrorCode,
              };
            } else {
              const extDecision = this.extensions
                ? await this.extensions.runBeforeToolCall({
                    toolName: toolUse.name,
                    input: toolUse.input,
                  })
                : { action: "allow" as const };

              if (extDecision.action === "block") {
                result = {
                  content: extDecision.reason,
                  isError: true,
                  errorCode: "APPROVAL_DENIED",
                };
              } else if (!tool) {
                result = {
                  content: `Unknown tool: "${toolUse.name}"`,
                  isError: true,
                  errorCode: "TOOL_VALIDATION",
                };
              } else {
                result = yield* runToolWithProgress(tool, toolUse.id, toolUse.input, {
                  cwd: this.cwd,
                  signal,
                });
              }
            }
          }

          if (this.extensions) {
            result = await this.extensions.runAfterToolResult({
              toolName: toolUse.name,
              result,
            });
          }

          const durationMs = Date.now() - startMs;
          yield {
            type: "tool_end",
            toolUseId: toolUse.id,
            name: toolUse.name,
            result,
            durationMs,
          };

          toolResultBlocks.push({
            type: "tool_result",
            toolUseId: toolUse.id,
            content: result.content,
            isError: result.isError ?? false,
          });
          observeDoomLoop(toolUse.id, toolUse.name, toolUse.input, result.isError ?? false);
          i++;
        }

        // Strict convergence precedence: abort > doom_loop > steer
        if (abortedInToolLoop || signal.aborted) {
          await this.appendMessage({
            role: "user",
            content: toolResultBlocks,
            timestamp: Date.now(),
          });
          yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
          return;
        }

        if (doomHaltMessage !== undefined) {
          toolResultBlocks.push({ type: "text", text: doomHaltMessage });
          await this.appendMessage({
            role: "user",
            content: toolResultBlocks,
            timestamp: Date.now(),
          });
          yield { type: "turn_end", reason: "doom_loop", errorCode: "DOOM_LOOP" };
          return;
        }

        if (steeredMessage === undefined) {
          const postLoopSteer = this.controlQueue.drainSteer();
          if (postLoopSteer !== undefined) {
            steeredMessage = postLoopSteer;
            yield { type: "steered", skippedToolIds: [], message: steeredMessage };
          }
        }

        if (steeredMessage !== undefined) {
          toolResultBlocks.push({ type: "text", text: steeredMessage });
        } else if (doomWarning !== undefined) {
          toolResultBlocks.push({ type: "text", text: doomWarning.message });
          pendingDoomWarning = doomWarning;
        }

        await this.appendMessage({
          role: "user",
          content: toolResultBlocks,
          timestamp: Date.now(),
        });
      }

      yield { type: "turn_end", reason: "max_turns" };
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }
}

/**
 * Bridges callback-based tool progress (onProgress) into real-time AgentEvent yields.
 */
async function* runToolWithProgress(
  tool: AgentTool,
  toolUseId: string,
  input: Record<string, unknown>,
  baseCtx: { cwd: string; signal: AbortSignal }
): AsyncGenerator<AgentEvent, ToolResult, void> {
  const chunks: string[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  let finalResult: ToolResult = { content: "", isError: false };

  const wake = (): void => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  const execution = executeToolSafely(tool, input, {
    cwd: baseCtx.cwd,
    signal: baseCtx.signal,
    onProgress: (chunk) => {
      chunks.push(chunk);
      wake();
    },
  }).then((res) => {
    finalResult = res;
    done = true;
    wake();
  });

  while (!done || chunks.length > 0) {
    if (chunks.length > 0) {
      const chunk = chunks.shift();
      if (chunk !== undefined) {
        yield { type: "tool_progress", toolUseId, chunk };
      }
      continue;
    }
    if (!done) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }

  await execution;
  return finalResult;
}

/**
 * Executes a contiguous batch of policy-allowed readOnly tools concurrently via Promise.all
 * while streaming tool_progress and tool_end events live, and returns final ToolResults
 * strictly ordered to match the input `batch` array.
 */
async function* runReadOnlyBatchConcurrently(
  batch: ReadonlyArray<Extract<ContentBlock, { type: "tool_use" }>>,
  toolMap: ReadonlyMap<string, AgentTool>,
  ctx: {
    cwd: string;
    signal: AbortSignal;
    extensions?: ExtensionRegistry;
  }
): AsyncGenerator<AgentEvent, ToolResult[], void> {
  const results: Array<ToolResult | undefined> = new Array(batch.length);
  const eventQueue: AgentEvent[] = [];
  let notify: (() => void) | null = null;
  let remaining = batch.length;

  const wake = (): void => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  const pushEvent = (event: AgentEvent): void => {
    eventQueue.push(event);
    wake();
  };

  const runOne = async (
    slot: number,
    toolUse: Extract<ContentBlock, { type: "tool_use" }>
  ): Promise<void> => {
    const startMs = Date.now();
    let result: ToolResult;

    try {
      const extDecision = ctx.extensions
        ? await ctx.extensions.runBeforeToolCall({
            toolName: toolUse.name,
            input: toolUse.input,
          })
        : { action: "allow" as const };

      const tool = toolMap.get(toolUse.name);
      if (extDecision.action === "block") {
        result = { content: extDecision.reason, isError: true, errorCode: "APPROVAL_DENIED" };
      } else if (!tool) {
        result = {
          content: `Unknown tool: "${toolUse.name}"`,
          isError: true,
          errorCode: "TOOL_VALIDATION",
        };
      } else {
        result = await executeToolSafely(tool, toolUse.input, {
          cwd: ctx.cwd,
          signal: ctx.signal,
          onProgress: (chunk) => {
            pushEvent({ type: "tool_progress", toolUseId: toolUse.id, chunk });
          },
        });
      }

      if (ctx.extensions) {
        result = await ctx.extensions.runAfterToolResult({
          toolName: toolUse.name,
          result,
        });
      }
    } catch (err) {
      result = {
        content: `Tool "${toolUse.name}" failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        errorCode: getTauErrorCode(err) ?? "TOOL_EXECUTION",
      };
    }

    results[slot] = result;
    const durationMs = Date.now() - startMs;
    pushEvent({
      type: "tool_end",
      toolUseId: toolUse.id,
      name: toolUse.name,
      result,
      durationMs,
    });
    remaining -= 1;
    wake();
  };

  const allDone = Promise.all(batch.map((item, slot) => runOne(slot, item)));

  while (remaining > 0 || eventQueue.length > 0) {
    if (eventQueue.length > 0) {
      const ev = eventQueue.shift();
      if (ev) {
        yield ev;
      }
      continue;
    }
    if (remaining > 0) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }

  await allDone;
  return results.map(
    (r) =>
      r ?? {
        content: "Concurrent tool execution produced no result.",
        isError: true,
        errorCode: "TOOL_EXECUTION",
      }
  );
}

/**
 * Appends ephemeral turn-only extension context blocks to the tail of the outgoing LLM request
 * without mutating `this.messages` or persisted history, preserving Prompt Cache prefixes.
 */
function appendEphemeralContext(
  messages: readonly Message[],
  chunks: readonly string[]
): Message[] {
  const combined = chunks.join("\n\n");
  if (!combined) {
    return [...messages];
  }
  const block: ContentBlock = { type: "text", text: combined };
  const copy = [...messages];
  const last = copy[copy.length - 1];
  if (last && last.role === "user") {
    copy[copy.length - 1] = {
      ...last,
      content: [...last.content, block],
    };
  } else {
    copy.push({
      role: "user",
      content: [block],
      timestamp: Date.now(),
    });
  }
  return copy;
}

function messageListContainsText(messages: readonly Message[], needle: string): boolean {
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block.type === "text" && block.text.includes(needle)) {
        return true;
      }
    }
  }
  return false;
}
