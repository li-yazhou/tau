import { randomUUID } from "node:crypto";
import {
  findActiveUserTurnStartIndex,
  getTauErrorCode,
  TauError,
  type ContentBlock,
  type LLMProvider,
  type Message,
  type ReasoningEffort,
} from "@tau/ai";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { ExtensionCommandContext } from "../extensions/types.js";
import { SessionGrantStore } from "../security/grants.js";
import { DefaultSecurityPolicy } from "../security/policy.js";
import type {
  ApprovalHandler,
  ExecutionMode,
  SecurityGuardConfig,
  SecurityPolicy,
  SessionGrantReaderWriter,
} from "../security/types.js";
import type { SessionTracer } from "../observability/tracer.js";
import { estimateMessagesTokens, type SessionCompactor } from "../session/compactor.js";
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
  RunDecisionReport,
} from "./decisions.js";
import {
  messageListContainsText,
  prepareTurnContext,
  toCachedJSONSchemaToolDef,
} from "./context-pipeline.js";
import { DecisionRunEmitter } from "./decision-emitter.js";
import { DoomLoopDetector, type DoomLoopConfig } from "./doom-loop.js";
import { AgentControlQueue } from "./queue.js";
import type { AgentTool } from "./tool.js";
import { dispatchTurnToolCalls, type DoomWarningInfo } from "./tool-dispatcher.js";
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
  private lastCompactedLeafId: string | null = null;
  private activeAbortController: AbortController | null = null;
  private lastExtensionSystemContext = "";
  private lastDecisionEmitter: DecisionRunEmitter | null = null;
  private lastUsageAnchor: {
    readonly inputTokens: number;
    readonly messageCount: number;
    readonly activeUserTurnStart: number;
  } | null = null;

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
      this.compactor.updateMaxTokensFromContextWindow(this.contextWindow);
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
    return (
      this.lastDecisionEmitter?.getReport() ?? {
        runId: null,
        observerErrorCount: 0,
        observerErrors: [],
      }
    );
  }

  /**
   * Inspects the current context window budget breakdown (system prompt sections,
   * tool schemas, conversation text, tool results, pruner savings, and cache hit trend).
   */
  inspectContextBudget(tracer?: SessionTracer): ContextBudgetReport {
    const toolDefs = [...this.getActiveToolMap().values()].map(toCachedJSONSchemaToolDef);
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
      this.compactor?.updateMaxTokensFromContextWindow(this.contextWindow);
      this.pruner?.updateSoftThresholdFromContextWindow(
        this.contextWindow,
        this.compactor?.getMaxEstimatedTokens()
      );
    }
    this.lastUsageAnchor = null;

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
    if (this.isRunning()) {
      throw new TauError("INVALID_STATE", "Cannot checkout session branch while a run is in progress");
    }
    if (!this.sessionStore) {
      throw new TauError("INVALID_STATE", "Cannot checkout: no SessionStore configured");
    }
    await this.sessionStore.checkout(entryId);
    const rebuilt = await this.sessionStore.buildContext(entryId);
    this.leafId = entryId;
    this.lastCompactedLeafId = null;
    this.messages.length = 0;
    this.messages.push(...rebuilt);
    this.lastUsageAnchor = null;
    this.pruner?.reset();
  }

  async compactNow(
    signal?: AbortSignal
  ): Promise<Extract<SessionEntry, { type: "compaction" }> | null> {
    if (this.isRunning()) {
      throw new TauError("INVALID_STATE", "Cannot run manual compaction while a run is in progress");
    }
    return this.performCompaction(signal);
  }

  private async performCompaction(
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

    this.lastCompactedLeafId = entry.id;
    this.lastUsageAnchor = null;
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
    if (this.isRunning()) {
      throw new TauError("INVALID_STATE", "Agent run is already in progress");
    }

    const decisionEmitter = new DecisionRunEmitter({
      ...(this.onDecision ? { onDecision: this.onDecision } : {}),
      ...(this.onDecisionError ? { onDecisionError: this.onDecisionError } : {}),
    });
    this.lastDecisionEmitter = decisionEmitter;

    const promptContent: ContentBlock[] =
      typeof prompt === "string" ? [{ type: "text", text: prompt }] : [...prompt];

    if (this.supportsImages === false && promptContent.some((b) => b.type === "image")) {
      const visionError = new TauError(
        "INVALID_STATE",
        `Model "${this.model}" is configured without vision support (vision: false); switch to a vision-capable profile with /model or remove the image.`
      );
      yield {
        type: "llm_event",
        event: { type: "error", error: visionError },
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
    let runCompleted = false;

    try {
      if (signal.aborted) {
        runCompleted = true;
        yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
        return;
      }

      await this.appendMessage({
        role: "user",
        content: promptContent,
        timestamp: Date.now(),
      });

      let pendingDoomWarning: DoomWarningInfo | undefined;
      let frozenExtensionSystemContext: string | undefined;

      for (let turn = 0; turn < this.maxTurns; turn++) {
        if (signal.aborted) {
          runCompleted = true;
          yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
          return;
        }

        // Allocate turnId before pruning/compaction so mechanism decisions share this turn's id,
        // while keeping `yield turn_start` right before provider.stream() to preserve TTFT semantics.
        const turnId = randomUUID();
        const toolMap = this.getActiveToolMap();
        const toolDefs = [...toolMap.values()].map(toCachedJSONSchemaToolDef);

        const currentActiveUserTurnStart = findActiveUserTurnStartIndex(this.messages);
        let reportedTotalTokens: number | undefined;
        if (
          this.lastUsageAnchor &&
          this.messages.length >= this.lastUsageAnchor.messageCount &&
          currentActiveUserTurnStart === this.lastUsageAnchor.activeUserTurnStart
        ) {
          const deltaMessages = this.messages.slice(this.lastUsageAnchor.messageCount);
          reportedTotalTokens =
            this.lastUsageAnchor.inputTokens + estimateMessagesTokens(deltaMessages);
        }

        const prepared = await prepareTurnContext({
          turnIndex: turn,
          turnId,
          cwd: this.cwd,
          mode: this.mode,
          model: this.model,
          baseSystemPrompt: this.systemPrompt,
          planModeAddendum: PLAN_MODE_SYSTEM_ADDENDUM,
          messages: this.messages,
          toolDefs,
          ...(this.extensions ? { extensions: this.extensions } : {}),
          ...(this.pruner ? { pruner: this.pruner } : {}),
          ...(this.compactor ? { compactor: this.compactor } : {}),
          canCompactCurrentLeaf:
            this.leafId === null || this.leafId !== this.lastCompactedLeafId,
          performCompaction: async (sig) => (await this.performCompaction(sig)) !== null,
          getLatestMessages: () => this.messages,
          signal,
          decisionEmitter,
          ...(frozenExtensionSystemContext !== undefined
            ? { frozenExtensionSystemContext }
            : {}),
          ...(reportedTotalTokens !== undefined ? { reportedTotalTokens } : {}),
        });

        if (prepared.prefixMutated) {
          this.lastUsageAnchor = null;
        }
        const preCallMessageCount = this.messages.length;
        const preCallActiveUserTurnStart = findActiveUserTurnStartIndex(this.messages);

        if (frozenExtensionSystemContext === undefined) {
          frozenExtensionSystemContext = prepared.extensionSystemContext;
        }
        this.lastExtensionSystemContext = prepared.extensionSystemContext;

        if (prepared.aborted) {
          runCompleted = true;
          yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
          return;
        }

        if (pendingDoomWarning !== undefined) {
          const warningToVerify = pendingDoomWarning;
          pendingDoomWarning = undefined;
          if (!signal.aborted && messageListContainsText(prepared.messages, warningToVerify.message)) {
            decisionEmitter.emit(turnId, {
              kind: "loop",
              toolUseId: warningToVerify.toolUseId,
              toolName: warningToVerify.toolName,
              source: "streak",
              action: "delivered",
              count: warningToVerify.count,
            });
          }
        }

        yield { type: "turn_start", turnId };

        let assistantMessage: Extract<Message, { role: "assistant" }> | undefined;
        let streamError: Error | undefined;

        try {
          for await (const llmEvent of this.provider.stream({
            model: this.model,
            systemPrompt: prepared.systemPrompt,
            messages: [...prepared.messages],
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
        } catch (err) {
          if (!signal.aborted) {
            const wrapped = err instanceof Error ? err : new Error(String(err));
            streamError = wrapped;
            yield { type: "llm_event", event: { type: "error", error: wrapped } };
          }
        }

        if (signal.aborted) {
          runCompleted = true;
          yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
          return;
        }

        if (streamError || !assistantMessage) {
          const errorCode = getTauErrorCode(streamError);
          runCompleted = true;
          yield {
            type: "turn_end",
            reason: "error",
            ...(errorCode ? { errorCode } : {}),
          };
          return;
        }

        if (assistantMessage.usage && assistantMessage.usage.inputTokens > 0) {
          this.lastUsageAnchor = {
            inputTokens: assistantMessage.usage.inputTokens,
            messageCount: preCallMessageCount,
            activeUserTurnStart: preCallActiveUserTurnStart,
          };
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
          runCompleted = true;
          yield { type: "turn_end", reason: "completed" };
          return;
        }

        const dispatched = yield* dispatchTurnToolCalls({
          turnId,
          toolUses,
          toolMap,
          cwd: this.cwd,
          mode: this.mode,
          signal,
          securityPolicy: this.securityPolicy,
          ...(this.approvalHandler ? { approvalHandler: this.approvalHandler } : {}),
          sessionGrants: this.sessionGrants,
          ...(this.extensions ? { extensions: this.extensions } : {}),
          controlQueue: this.controlQueue,
          doomLoopDetector,
          decisionEmitter,
        });

        const { toolResultBlocks } = dispatched;

        // Strict convergence precedence: abort > doom_loop > steer
        if (dispatched.abortedInToolLoop || signal.aborted) {
          await this.appendMessage({
            role: "user",
            content: toolResultBlocks,
            timestamp: Date.now(),
          });
          runCompleted = true;
          yield { type: "turn_end", reason: "aborted", errorCode: "ABORTED" };
          return;
        }

        if (dispatched.doomHaltMessage !== undefined) {
          toolResultBlocks.push({ type: "text", text: dispatched.doomHaltMessage });
          await this.appendMessage({
            role: "user",
            content: toolResultBlocks,
            timestamp: Date.now(),
          });
          runCompleted = true;
          yield { type: "turn_end", reason: "doom_loop", errorCode: "DOOM_LOOP" };
          return;
        }

        let steeredMessage = dispatched.steeredMessage;
        if (steeredMessage === undefined) {
          const postLoopSteer = this.controlQueue.drainSteer();
          if (postLoopSteer !== undefined) {
            steeredMessage = postLoopSteer;
            yield { type: "steered", skippedToolIds: [], message: steeredMessage };
          }
        }

        if (steeredMessage !== undefined) {
          toolResultBlocks.push({ type: "text", text: steeredMessage });
        } else if (dispatched.doomWarning !== undefined) {
          toolResultBlocks.push({ type: "text", text: dispatched.doomWarning.message });
          pendingDoomWarning = dispatched.doomWarning;
        }

        await this.appendMessage({
          role: "user",
          content: toolResultBlocks,
          timestamp: Date.now(),
        });
      }

      runCompleted = true;
      yield { type: "turn_end", reason: "max_turns" };
    } finally {
      if (!runCompleted && !controller.signal.aborted) {
        controller.abort();
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }
}
