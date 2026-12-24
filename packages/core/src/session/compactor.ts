import { randomUUID } from "node:crypto";
import {
  findActiveUserTurnStartIndex,
  isTauError,
  TauError,
  type JSONSchemaToolDef,
  type LLMProvider,
  type Message,
  type ReasoningEffort,
} from "@tau/ai";
import type { SessionEntry } from "./types.js";

export const DEFAULT_COMPACTION_THRESHOLD_TOKENS = 24_000;
export const DEFAULT_COMPACTION_WINDOW_RATIO = 0.8;

export interface CompactorOptions {
  provider: LLMProvider;
  model: string;
  reasoningEffort?: ReasoningEffort;
  /** Explicit rough token threshold before auto-compaction triggers (overrides `contextWindow * compactionRatio`) */
  maxEstimatedTokens?: number;
  /** Optional model context window used to derive auto-compaction threshold when `maxEstimatedTokens` is omitted */
  contextWindow?: number;
  /** Fraction of `contextWindow` used as auto-compaction threshold (default: 0.80) */
  compactionRatio?: number;
}

const COMPACTION_SYSTEM_PROMPT =
  "You are a concise technical summarizer. Summarize the conversation history into a dense, factual checkpoint preserving key decisions, file paths, tool results, and remaining TODOs. Keep it under 400 words.";

/**
 * Rough token estimator for plain text (~3.5 chars per token, conservative for mixed EN/CJK/code).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

/**
 * Rough token estimator for JSON Schema tool definitions sent in each LLM request.
 */
export function estimateToolsTokens(tools: readonly JSONSchemaToolDef[]): number {
  if (tools.length === 0) return 0;
  let chars = 0;
  for (const tool of tools) {
    chars += tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length;
  }
  return Math.ceil(chars / 3.5);
}

/**
 * Rough token estimator (~3.5 chars per token for mixed English/code, conservative for CJK)
 * aligned with wire serialization: `thinking` blocks are only counted within the active
 * user turn (where `OpenAIProvider` replays `reasoning_content`), excluding prior user
 * turns whose thinking is not sent over the wire.
 */
export function estimateMessagesTokens(messages: readonly Message[]): number {
  const activeUserTurnStart = findActiveUserTurnStartIndex(messages);
  let chars = 0;
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const msg = messages[msgIndex]!;
    for (const block of msg.content) {
      switch (block.type) {
        case "text":
          chars += block.text.length;
          break;
        case "thinking":
          if (msgIndex > activeUserTurnStart) {
            chars += block.thinking.length;
          }
          break;
        case "tool_use":
          chars += block.name.length + JSON.stringify(block.input).length;
          break;
        case "tool_result":
          chars += block.content.length;
          break;
        case "image":
          // Rough vision-token budget per image (~1k tokens) regardless of base64 size
          chars += 3500;
          break;
      }
    }
  }
  return Math.ceil(chars / 3.5);
}

function clampCompactionRatio(ratio: number | undefined): number {
  if (ratio === undefined || !Number.isFinite(ratio)) {
    return DEFAULT_COMPACTION_WINDOW_RATIO;
  }
  return Math.min(0.95, Math.max(0.1, ratio));
}

function deriveCompactionThreshold(contextWindow: number, ratio: number): number {
  return Math.max(1024, Math.floor(Math.max(1024, Math.floor(contextWindow)) * ratio));
}

/**
 * Compacts long conversation histories by generating a summary entry (SessionEntry type: "compaction")
 * without deleting any historical nodes in the append-only tree.
 */
export class SessionCompactor {
  private readonly provider: LLMProvider;
  private readonly model: string;
  private maxEstimatedTokens: number;
  private readonly hasExplicitMaxTokens: boolean;
  private readonly compactionRatio: number;
  private readonly reasoningEffort?: ReasoningEffort;

  constructor(options: CompactorOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.compactionRatio = clampCompactionRatio(options.compactionRatio);
    this.hasExplicitMaxTokens = options.maxEstimatedTokens !== undefined;
    if (options.maxEstimatedTokens !== undefined) {
      this.maxEstimatedTokens = Math.max(1, Math.floor(options.maxEstimatedTokens));
    } else if (options.contextWindow !== undefined) {
      this.maxEstimatedTokens = deriveCompactionThreshold(
        options.contextWindow,
        this.compactionRatio
      );
    } else {
      this.maxEstimatedTokens = DEFAULT_COMPACTION_THRESHOLD_TOKENS;
    }
    if (options.reasoningEffort) {
      this.reasoningEffort = options.reasoningEffort;
    }
  }

  /** Model id used for summarization (useful for observability / routing checks) */
  getModel(): string {
    return this.model;
  }

  /** Configured token threshold above which automatic compaction triggers */
  getMaxEstimatedTokens(): number {
    return this.maxEstimatedTokens;
  }

  /**
   * Synchronizes the compaction threshold with the active model's context window.
   * No-op when caller explicitly pinned `maxEstimatedTokens` in constructor options.
   */
  updateMaxTokensFromContextWindow(contextWindow: number): void {
    if (this.hasExplicitMaxTokens) return;
    this.maxEstimatedTokens = deriveCompactionThreshold(contextWindow, this.compactionRatio);
  }

  shouldCompact(
    messages: readonly Message[],
    extraTokens = 0,
    reportedTotalTokens?: number
  ): boolean {
    const estimatedTotal = estimateMessagesTokens(messages) + extraTokens;
    const effectiveTotal =
      reportedTotalTokens !== undefined && Number.isFinite(reportedTotalTokens)
        ? Math.max(estimatedTotal, reportedTotalTokens)
        : estimatedTotal;
    return effectiveTotal >= this.maxEstimatedTokens;
  }

  async compact(params: {
    messages: readonly Message[];
    parentId: string | null;
    signal: AbortSignal;
  }): Promise<Extract<SessionEntry, { type: "compaction" }>> {
    const transcript = params.messages
      .map((m) => {
        const body = m.content
          .map((b) => {
            if (b.type === "text") return b.text;
            if (b.type === "image") return `[image: ${b.sourcePath ?? b.attachmentId ?? b.mimeType}]`;
            if (b.type === "tool_use") return `[tool_use:${b.name}(${JSON.stringify(b.input)})]`;
            if (b.type === "tool_result") return `[tool_result:${b.content.slice(0, 500)}]`;
            return "";
          })
          .filter(Boolean)
          .join("\n");
        return `${m.role.toUpperCase()}:\n${body}`;
      })
      .join("\n\n---\n\n");

    if (params.signal.aborted) {
      throw new TauError("ABORTED", "Compaction aborted");
    }

    let summary = "";
    try {
      for await (const ev of this.provider.stream({
        model: this.model,
        systemPrompt: COMPACTION_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: `Summarize this conversation:\n\n${transcript}` }],
            timestamp: Date.now(),
          },
        ],
        tools: [],
        signal: params.signal,
        ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
      })) {
        if (params.signal.aborted) {
          throw new TauError("ABORTED", "Compaction aborted");
        }
        if (ev.type === "text_delta") {
          summary += ev.delta;
        } else if (ev.type === "error") {
          throw ev.error;
        }
      }
    } catch (err) {
      if (params.signal.aborted && !isTauError(err, "ABORTED")) {
        throw new TauError("ABORTED", "Compaction aborted", { cause: err });
      }
      throw err;
    }

    if (params.signal.aborted) {
      throw new TauError("ABORTED", "Compaction aborted");
    }

    const cleanedSummary = summary.trim();
    if (cleanedSummary.length === 0) {
      throw new TauError("INVALID_STATE", "Compaction produced an empty summary");
    }

    return {
      id: randomUUID(),
      parentId: params.parentId,
      timestamp: Date.now(),
      type: "compaction",
      summary: cleanedSummary,
      compactedUpToId: params.parentId ?? "root",
    };
  }
}
