import { isTauError, type ContentBlock, type JSONSchemaToolDef, type Message } from "@tau/ai";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { ExecutionMode } from "../security/types.js";
import {
  estimateTextTokens,
  estimateToolsTokens,
  type SessionCompactor,
} from "../session/compactor.js";
import type { ToolResultPruner } from "../session/pruner.js";
import type { DecisionRunEmitter } from "./decision-emitter.js";
import { toJSONSchemaToolDef, type AgentTool } from "./tool.js";

const toolSchemaCache = new WeakMap<AgentTool, JSONSchemaToolDef>();

/**
 * Memoizes `toJSONSchemaToolDef` per `AgentTool` instance to avoid regenerating
 * identical Zod JSON Schemas on every LLM turn.
 */
export function toCachedJSONSchemaToolDef(tool: AgentTool): JSONSchemaToolDef {
  const cached = toolSchemaCache.get(tool);
  if (cached) {
    return cached;
  }
  const built = toJSONSchemaToolDef(tool);
  toolSchemaCache.set(tool, built);
  return built;
}

/**
 * Appends ephemeral turn-only extension context blocks to the tail of the outgoing LLM request
 * without mutating `this.messages` or persisted history, preserving Prompt Cache prefixes.
 */
export function appendEphemeralContext(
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

export function messageListContainsText(messages: readonly Message[], needle: string): boolean {
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block.type === "text" && block.text.includes(needle)) {
        return true;
      }
    }
  }
  return false;
}

export interface PrepareTurnContextParams {
  readonly turnIndex: number;
  readonly turnId: string;
  readonly cwd: string;
  readonly mode: ExecutionMode;
  readonly model: string;
  readonly baseSystemPrompt: string;
  readonly planModeAddendum: string;
  readonly messages: readonly Message[];
  readonly toolDefs: readonly JSONSchemaToolDef[];
  readonly extensions?: ExtensionRegistry;
  readonly pruner?: ToolResultPruner;
  readonly compactor?: SessionCompactor;
  readonly canCompactCurrentLeaf: boolean;
  readonly performCompaction: (signal: AbortSignal) => Promise<boolean>;
  readonly getLatestMessages: () => readonly Message[];
  readonly signal: AbortSignal;
  readonly decisionEmitter: DecisionRunEmitter;
  /** Snapshot of Turn-0 `"system"` extension context chunks to keep KV Cache prefixes stable within a run. */
  readonly frozenExtensionSystemContext?: string;
  /** Optional provider-reported input token anchor (`lastInputTokens + deltaEstimate`) for accurate budget checks. */
  readonly reportedTotalTokens?: number;
}

export interface PreparedTurnContext {
  readonly aborted: boolean;
  readonly systemPrompt: string;
  readonly messages: readonly Message[];
  readonly extensionSystemContext: string;
  /** True when pruning or compaction altered the projected prefix (invalidating prior usage anchors). */
  readonly prefixMutated: boolean;
}

/**
 * Executes the pre-LLM context preparation pipeline:
 * 1. Collects extension context (freezing `"system"` chunks at Turn 0 for KV Cache stability)
 * 2. Runs cache-friendly `ToolResultPruner`
 * 3. Runs `SessionCompactor` only if projected context still exceeds hard watermark
 * 4. Appends turn-ephemeral extension context to message tail
 * 5. Runs `before_llm_call` extension hooks
 */
export async function prepareTurnContext(
  params: PrepareTurnContextParams
): Promise<PreparedTurnContext> {
  let callSystemPrompt =
    params.mode === "plan"
      ? `${params.baseSystemPrompt}\n${params.planModeAddendum}`
      : params.baseSystemPrompt;

  let extensionSystemContext = params.frozenExtensionSystemContext ?? "";
  let ephemeralContextChunks: readonly string[] = [];

  if (params.extensions) {
    const contributions = await params.extensions.collectContextContributions({
      cwd: params.cwd,
      mode: params.mode,
      model: params.model,
      turnIndex: params.turnIndex,
      messages: params.messages,
    });
    if (params.frozenExtensionSystemContext === undefined) {
      extensionSystemContext = contributions.systemChunks.join("\n\n");
    }
    ephemeralContextChunks = contributions.ephemeralChunks;
  }

  if (extensionSystemContext) {
    callSystemPrompt = `${callSystemPrompt}\n\n${extensionSystemContext}`;
  }

  const staticExtraTokens =
    estimateTextTokens(callSystemPrompt) + estimateToolsTokens(params.toolDefs);

  const compactorMaxTokens = params.compactor?.getMaxEstimatedTokens();
  let callMessages: readonly Message[] = params.messages;
  let prefixMutated = false;
  let activeReportedTotalTokens = params.reportedTotalTokens;

  if (params.pruner) {
    const projection = await params.pruner.project(params.messages, {
      extraTokens: staticExtraTokens,
      ...(compactorMaxTokens !== undefined ? { hardThresholdTokens: compactorMaxTokens } : {}),
      ...(activeReportedTotalTokens !== undefined
        ? { reportedTotalTokens: activeReportedTotalTokens }
        : {}),
    });
    callMessages = projection.messages;
    if (projection.prunedThisPass > 0) {
      prefixMutated = true;
      // Prior provider-reported token count predates this prune pass; fall back to post-prune estimate.
      activeReportedTotalTokens = undefined;
      params.decisionEmitter.emit(params.turnId, {
        kind: "prune",
        prunedThisPass: projection.prunedThisPass,
        totalPrunedBlocks: projection.totalPrunedBlocks,
        activeSavedTokens: projection.savedEstimatedTokens,
      });
    }
  }

  const compactorExtraTokens =
    compactorMaxTokens !== undefined &&
    params.messages.some((m) => m.role === "assistant") &&
    compactorMaxTokens > staticExtraTokens * 1.25
      ? staticExtraTokens
      : 0;

  if (
    params.canCompactCurrentLeaf &&
    params.compactor?.shouldCompact(callMessages, compactorExtraTokens, activeReportedTotalTokens)
  ) {
    try {
      const compacted = await params.performCompaction(params.signal);
      if (compacted) {
        prefixMutated = true;
        callMessages = params.getLatestMessages();
        params.decisionEmitter.emit(params.turnId, {
          kind: "compact",
          outcome: "applied",
        });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (params.signal.aborted || isTauError(err, "ABORTED")) {
        params.decisionEmitter.emit(params.turnId, {
          kind: "compact",
          outcome: "cancelled",
          reason,
        });
        return {
          aborted: true,
          systemPrompt: callSystemPrompt,
          messages: callMessages,
          extensionSystemContext,
          prefixMutated,
        };
      }
      const isEmptySummary =
        isTauError(err, "INVALID_STATE") && reason.toLowerCase().includes("empty summary");
      params.decisionEmitter.emit(params.turnId, {
        kind: "compact",
        outcome: isEmptySummary ? "empty" : "failed",
        reason,
      });
    }
  }

  if (ephemeralContextChunks.length > 0) {
    callMessages = appendEphemeralContext(callMessages, ephemeralContextChunks);
  }

  if (params.extensions) {
    const hooked = await params.extensions.runBeforeLlmCall({
      systemPrompt: callSystemPrompt,
      messages: [...callMessages],
    });
    callSystemPrompt = hooked.systemPrompt;
    callMessages = hooked.messages;
  }

  return {
    aborted: false,
    systemPrompt: callSystemPrompt,
    messages: callMessages,
    extensionSystemContext,
    prefixMutated,
  };
}
