import type { ContentBlock, Message } from "@tau/ai";
import { estimateMessagesTokens, estimateTextTokens } from "./compactor.js";

/**
 * Callback that persists an oversized `tool_result` body (e.g. under `.tau/outputs/`)
 * and returns a workspace-relative path for on-demand `read` inspection.
 * Kept abstract in `@tau/core` so core stays decoupled from `@tau/agent` tools.
 */
export type ToolResultExternalizer = (params: {
  readonly toolName: string;
  readonly toolUseId: string;
  readonly content: string;
}) => Promise<string | undefined> | string | undefined;

export interface ToolResultPrunerOptions {
  /** Number of most-recent tool-result turns kept completely intact (default: 4) */
  readonly preserveRecentTurns?: number;
  /** UTF-8 byte threshold above which eligible older tool_results are pruned (default: 4096) */
  readonly thresholdBytes?: number;
  /**
   * Soft context token watermark that triggers advancing the deterministic prune anchor.
   * When omitted, derived from `min(contextWindow * softWatermarkRatio, compactorMaxTokens * 0.90)`
   * (default fallback: 14_400 when neither is supplied).
   */
  readonly softThresholdTokens?: number;
  /** Optional model context window used to derive `softThresholdTokens` when not explicit */
  readonly contextWindow?: number;
  /** Optional compactor hard threshold used to keep auto soft-watermark below compaction */
  readonly compactorMaxTokens?: number;
  /** Fraction of `contextWindow` used as soft watermark (default: 0.72) */
  readonly softWatermarkRatio?: number;
  /**
   * Minimum additional token growth required before another soft-watermark prune pass can run
   * if the previous pass could not bring total tokens back below `softThresholdTokens`.
   * Prevents per-turn prefix rewriting (KV Cache thrashing) when irreducible content dominates.
   */
  readonly rearmDeltaTokens?: number;
  /** Leading Unicode code points retained in compact placeholder preview (default: 200) */
  readonly previewHeadChars?: number;
  /** Trailing Unicode code points retained in compact placeholder preview (default: 120) */
  readonly previewTailChars?: number;
  /** Optional externalizer to spill un-externalized tool outputs to disk (e.g. `.tau/outputs/`) */
  readonly externalizer?: ToolResultExternalizer;
}

export interface PrunerStats {
  readonly anchoredPruneCount: number;
  readonly prunedBlockCount: number;
  readonly savedEstimatedTokens: number;
  readonly savedBytes: number;
  readonly prunePassCount: number;
  readonly softThresholdTokens: number;
}

export interface PruneProjectionResult {
  readonly messages: readonly Message[];
  /** Number of new tool_result blocks pruned during this projection pass */
  readonly prunedThisPass: number;
  /** Total pruned blocks currently active in the projected prefix */
  readonly totalPrunedBlocks: number;
  /** Estimated tokens saved across all currently active pruned blocks */
  readonly savedEstimatedTokens: number;
  /** Anchored message prefix index (`messages[0..anchoredPruneCount)` is frozen for KV Cache stability) */
  readonly anchoredPruneCount: number;
  /** Estimated tokens of the returned `messages` (excluding systemPrompt/tools) */
  readonly estimatedTokens: number;
}

interface FrozenPruneRecord {
  readonly replacement: string;
  readonly originalBytes: number;
  readonly replacementBytes: number;
  readonly savedTokens: number;
  readonly externalizedPath?: string;
}

const DEFAULT_PRESERVE_RECENT_TURNS = 4;
const DEFAULT_THRESHOLD_BYTES = 4 * 1024;
const DEFAULT_SOFT_WATERMARK_RATIO = 0.72;
const DEFAULT_COMPACTOR_SOFT_RATIO = 0.9;
const DEFAULT_SOFT_THRESHOLD_TOKENS = 14_400;
const DEFAULT_REARM_DELTA_RATIO = 0.12;
const MIN_REARM_DELTA_TOKENS = 4_096;
const DEFAULT_PREVIEW_HEAD_CHARS = 200;
const DEFAULT_PREVIEW_TAIL_CHARS = 120;

const EXISTING_EXTERNALIZED_PATH_RE = /saved to (\.tau\/outputs\/[^\s`"')\]]+)/;

/**
 * Slices up to `maxCodePoints` from the start of a string without splitting UTF-16 surrogate pairs.
 */
export function sliceCodePointsHead(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || text.length === 0) return "";
  if (text.length <= maxCodePoints) return text;
  // Each Unicode code point uses at most 2 UTF-16 code units, so pre-slicing avoids O(N) full-string scans.
  const windowText = text.slice(0, maxCodePoints * 2 + 2);
  let count = 0;
  let end = 0;
  for (const ch of windowText) {
    if (count >= maxCodePoints) break;
    end += ch.length;
    count += 1;
  }
  return windowText.slice(0, end);
}

/**
 * Slices up to `maxCodePoints` from the end of a string without splitting UTF-16 surrogate pairs.
 */
export function sliceCodePointsTail(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || text.length === 0) return "";
  if (text.length <= maxCodePoints) return text;
  let start = Math.max(0, text.length - (maxCodePoints * 2 + 2));
  // Avoid starting in the middle of a UTF-16 surrogate pair
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    }
  }
  const points = Array.from(text.slice(start));
  if (points.length <= maxCodePoints) return points.join("");
  return points.slice(points.length - maxCodePoints).join("");
}

/**
 * Detects whether a `tool_result` body was already externalized to `.tau/outputs/` by a tool
 * so the pruner can reuse the existing file path instead of writing duplicate output files.
 */
export function extractExistingExternalizedPath(content: string): string | undefined {
  const match = EXISTING_EXTERNALIZED_PATH_RE.exec(content);
  return match?.[1]?.replace(/\.+$/, "");
}

function buildToolNameMap(messages: readonly Message[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "tool_use") {
        map.set(block.id, block.name);
      }
    }
  }
  return map;
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

function makeBlockKey(msgIndex: number, blockIndex: number, toolUseId: string): string {
  return `${msgIndex}:${blockIndex}:${toolUseId}`;
}

function findProtectionBoundary(
  messages: readonly Message[],
  preserveRecentTurns: number
): number {
  if (preserveRecentTurns <= 0) {
    return messages.length;
  }
  const toolResultMsgIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    if (msg.content.some((b) => b.type === "tool_result")) {
      toolResultMsgIndices.push(i);
    }
  }
  if (toolResultMsgIndices.length <= preserveRecentTurns) {
    return 0;
  }
  const firstProtectedIndex =
    toolResultMsgIndices[toolResultMsgIndices.length - preserveRecentTurns];
  return firstProtectedIndex ?? 0;
}

function formatPrunedPlaceholder(params: {
  readonly toolName: string;
  readonly originalBytes: number;
  readonly originalLines: number;
  readonly content: string;
  readonly headChars: number;
  readonly tailChars: number;
  readonly externalizedPath?: string;
}): string {
  const head = sliceCodePointsHead(params.content, params.headChars).trimEnd();
  const tail =
    params.tailChars > 0
      ? sliceCodePointsTail(params.content, params.tailChars).trimStart()
      : "";

  const locationHint = params.externalizedPath
    ? `Full output saved at ${params.externalizedPath} (use \`read\` with path="${params.externalizedPath}" and offset/limit if needed).`
    : "Re-run the read-only tool if full details are needed.";

  const lines = [
    `[Pruned earlier ${params.toolName} result: ${params.originalBytes} bytes, ${params.originalLines} lines. ${locationHint}]`,
  ];
  if (head) {
    lines.push(`Preview (head): ${head}`);
  }
  if (tail && tail !== head && !head.endsWith(tail)) {
    lines.push(`Preview (tail): ${tail}`);
  }
  return lines.join("\n");
}

/**
 * Prompt-Cache-friendly deterministic Tool Result Pruner.
 *
 * Operates purely on the LLM request projection without mutating the append-only session JSONL:
 * - Preserves the most recent `preserveRecentTurns` tool-result turns verbatim.
 * - Only advances its prune anchor when total projected tokens cross `softThresholdTokens`,
 *   freezing every pruned prefix block in place so KV Cache prefixes stay byte-identical across turns.
 * - Reuses existing `.tau/outputs/` paths when present, or spills via the optional `externalizer`.
 */
export class ToolResultPruner {
  private readonly preserveRecentTurns: number;
  private readonly thresholdBytes: number;
  private softThresholdTokens: number;
  private readonly softWatermarkRatio: number;
  private readonly hasExplicitSoftThreshold: boolean;
  private rearmDeltaTokens: number;
  private readonly hasExplicitRearmDelta: boolean;
  private readonly previewHeadChars: number;
  private readonly previewTailChars: number;
  private readonly externalizer?: ToolResultExternalizer;

  private anchoredPruneCount = 0;
  private prunePassCount = 0;
  private nextPruneAllowedAtTokens: number | null = null;
  private readonly frozenRecords = new Map<string, FrozenPruneRecord>();

  constructor(options: ToolResultPrunerOptions = {}) {
    this.preserveRecentTurns = Math.max(
      0,
      Math.floor(options.preserveRecentTurns ?? DEFAULT_PRESERVE_RECENT_TURNS)
    );
    this.thresholdBytes = Math.max(
      256,
      Math.floor(options.thresholdBytes ?? DEFAULT_THRESHOLD_BYTES)
    );
    this.softWatermarkRatio = options.softWatermarkRatio ?? DEFAULT_SOFT_WATERMARK_RATIO;
    this.hasExplicitSoftThreshold = options.softThresholdTokens !== undefined;
    if (options.softThresholdTokens !== undefined) {
      this.softThresholdTokens = Math.max(1, Math.floor(options.softThresholdTokens));
    } else if (options.contextWindow !== undefined || options.compactorMaxTokens !== undefined) {
      const byWindow =
        options.contextWindow !== undefined
          ? Math.floor(options.contextWindow * this.softWatermarkRatio)
          : Number.POSITIVE_INFINITY;
      const byCompactor =
        options.compactorMaxTokens !== undefined
          ? Math.floor(options.compactorMaxTokens * DEFAULT_COMPACTOR_SOFT_RATIO)
          : Number.POSITIVE_INFINITY;
      this.softThresholdTokens = Math.max(1, Math.min(byWindow, byCompactor));
    } else {
      this.softThresholdTokens = DEFAULT_SOFT_THRESHOLD_TOKENS;
    }
    this.hasExplicitRearmDelta = options.rearmDeltaTokens !== undefined;
    this.rearmDeltaTokens =
      options.rearmDeltaTokens !== undefined
        ? Math.max(1, Math.floor(options.rearmDeltaTokens))
        : Math.max(
            MIN_REARM_DELTA_TOKENS,
            Math.floor(this.softThresholdTokens * DEFAULT_REARM_DELTA_RATIO)
          );
    this.previewHeadChars = Math.max(
      0,
      Math.floor(options.previewHeadChars ?? DEFAULT_PREVIEW_HEAD_CHARS)
    );
    this.previewTailChars = Math.max(
      0,
      Math.floor(options.previewTailChars ?? DEFAULT_PREVIEW_TAIL_CHARS)
    );
    if (options.externalizer) {
      this.externalizer = options.externalizer;
    }
  }

  /**
   * Updates the soft watermark when switching to a model with a different context window
   * (no-op if caller supplied an explicit `softThresholdTokens`).
   */
  updateSoftThresholdFromContextWindow(contextWindow: number, compactorMaxTokens?: number): void {
    if (this.hasExplicitSoftThreshold) return;
    const byWindow = Math.floor(contextWindow * this.softWatermarkRatio);
    const byCompactor =
      compactorMaxTokens !== undefined
        ? Math.floor(compactorMaxTokens * DEFAULT_COMPACTOR_SOFT_RATIO)
        : Number.POSITIVE_INFINITY;
    this.softThresholdTokens = Math.max(1, Math.min(byWindow, byCompactor));
    if (!this.hasExplicitRearmDelta) {
      this.rearmDeltaTokens = Math.max(
        MIN_REARM_DELTA_TOKENS,
        Math.floor(this.softThresholdTokens * DEFAULT_REARM_DELTA_RATIO)
      );
    }
  }

  /** Resets all anchored pruning state (called on branch checkout or full compaction). */
  reset(): void {
    this.anchoredPruneCount = 0;
    this.nextPruneAllowedAtTokens = null;
    this.frozenRecords.clear();
  }

  getStats(): PrunerStats {
    let savedEstimatedTokens = 0;
    let savedBytes = 0;
    for (const rec of this.frozenRecords.values()) {
      savedEstimatedTokens += rec.savedTokens;
      savedBytes += Math.max(0, rec.originalBytes - rec.replacementBytes);
    }
    return {
      anchoredPruneCount: this.anchoredPruneCount,
      prunedBlockCount: this.frozenRecords.size,
      savedEstimatedTokens,
      savedBytes,
      prunePassCount: this.prunePassCount,
      softThresholdTokens: this.softThresholdTokens,
    };
  }

  /**
   * Synchronously applies currently anchored prunes without advancing the anchor or doing IO.
   * Used by `/context` inspection to reflect the exact request payload sent to the LLM.
   */
  projectCurrent(messages: readonly Message[]): readonly Message[] {
    if (messages.length < this.anchoredPruneCount) {
      return messages;
    }
    if (this.frozenRecords.size === 0) {
      return messages;
    }
    return this.applyFrozenReplacements(messages);
  }

  /**
   * Projects `messages` for an upcoming LLM call.
   * Never mutates the input array or its `Message` / `ContentBlock` objects.
   */
  async project(
    messages: readonly Message[],
    options?: {
      readonly extraTokens?: number;
      readonly hardThresholdTokens?: number;
      readonly reportedTotalTokens?: number;
    }
  ): Promise<PruneProjectionResult> {
    if (messages.length < this.anchoredPruneCount) {
      this.reset();
    }

    const extraTokens = options?.extraTokens ?? 0;
    const hardThreshold = options?.hardThresholdTokens;
    let projected = this.applyFrozenReplacements(messages);
    let projectedTokens = estimateMessagesTokens(projected);
    let effectiveTotal =
      options?.reportedTotalTokens !== undefined && Number.isFinite(options.reportedTotalTokens)
        ? Math.max(projectedTokens + extraTokens, options.reportedTotalTokens)
        : projectedTokens + extraTokens;
    let prunedThisPass = 0;

    const hitHardThreshold = hardThreshold !== undefined && effectiveTotal >= hardThreshold;
    const hitSoftThreshold = effectiveTotal >= this.softThresholdTokens;
    const allowedByCooldown =
      this.nextPruneAllowedAtTokens === null || effectiveTotal >= this.nextPruneAllowedAtTokens;

    if (hitHardThreshold || (hitSoftThreshold && allowedByCooldown)) {
      const candidateBoundary = findProtectionBoundary(messages, this.preserveRecentTurns);
      let toolNameById: Map<string, string> | undefined;

      if (candidateBoundary > this.anchoredPruneCount) {
        toolNameById = buildToolNameMap(messages);

        for (let msgIndex = this.anchoredPruneCount; msgIndex < candidateBoundary; msgIndex++) {
          const msg = messages[msgIndex];
          if (!msg || msg.role !== "user") continue;

          for (let blockIndex = 0; blockIndex < msg.content.length; blockIndex++) {
            const block = msg.content[blockIndex];
            if (!block || block.type !== "tool_result") continue;
            if (await this.tryPruneBlock(msgIndex, blockIndex, block, toolNameById)) {
              prunedThisPass += 1;
            }
          }
        }

        // Advance anchor deterministically even if all blocks in range were below threshold,
        // so we don't re-scan the same settled prefix on every subsequent turn.
        this.anchoredPruneCount = candidateBoundary;
        if (prunedThisPass > 0) {
          projected = this.applyFrozenReplacements(messages);
          projectedTokens = estimateMessagesTokens(projected);
          effectiveTotal = projectedTokens + extraTokens;
        }

        // Hysteresis cooldown: only arm after an actual anchor-advance pass when irreducible
        // content (e.g. text/reasoning) keeps context above `softThresholdTokens`. Freezes
        // subsequent prefix rewrites until context grows by at least `rearmDeltaTokens`
        // (or hits `hardThresholdTokens`), eliminating per-turn KV Cache invalidations.
        if (effectiveTotal >= this.softThresholdTokens) {
          this.nextPruneAllowedAtTokens = effectiveTotal + this.rearmDeltaTokens;
        } else {
          this.nextPruneAllowedAtTokens = null;
        }
      }

      // Tail-overflow guard: if a single-turn multi-tool batch still pushes projected tokens above
      // the compaction watermark, spill/prune older oversized blocks inside the protected tail
      // (keeping at least the latest oversized block verbatim) BEFORE the LLM ever sees that tail,
      // preventing premature compaction and preserving 100% of KV Cache prefix stability.
      if (hardThreshold !== undefined && effectiveTotal >= hardThreshold) {
        const tailCandidates: Array<{
          msgIndex: number;
          blockIndex: number;
          block: Extract<ContentBlock, { type: "tool_result" }>;
        }> = [];
        for (let msgIndex = candidateBoundary; msgIndex < messages.length; msgIndex++) {
          const msg = messages[msgIndex];
          if (!msg || msg.role !== "user") continue;
          for (let blockIndex = 0; blockIndex < msg.content.length; blockIndex++) {
            const block = msg.content[blockIndex];
            if (!block || block.type !== "tool_result") continue;
            if (Buffer.byteLength(block.content, "utf8") <= this.thresholdBytes) continue;
            if (this.frozenRecords.has(makeBlockKey(msgIndex, blockIndex, block.toolUseId))) continue;
            tailCandidates.push({ msgIndex, blockIndex, block });
          }
        }

        if (tailCandidates.length >= 2) {
          toolNameById ??= buildToolNameMap(messages);
          // Prune oldest oversized tail blocks first, preserving the latest oversized block intact
          for (let idx = 0; idx < tailCandidates.length - 1; idx++) {
            const candidate = tailCandidates[idx]!;
            const pruned = await this.tryPruneBlock(
              candidate.msgIndex,
              candidate.blockIndex,
              candidate.block,
              toolNameById
            );
            if (pruned) {
              prunedThisPass += 1;
              projected = this.applyFrozenReplacements(messages);
              projectedTokens = estimateMessagesTokens(projected);
              effectiveTotal = projectedTokens + extraTokens;
              if (effectiveTotal < hardThreshold) {
                break;
              }
            }
          }
        }
      }

      if (prunedThisPass > 0) {
        this.prunePassCount += 1;
      }
    }

    const stats = this.getStats();
    return {
      messages: projected,
      prunedThisPass,
      totalPrunedBlocks: stats.prunedBlockCount,
      savedEstimatedTokens: stats.savedEstimatedTokens,
      anchoredPruneCount: this.anchoredPruneCount,
      estimatedTokens: projectedTokens,
    };
  }

  private async tryPruneBlock(
    msgIndex: number,
    blockIndex: number,
    block: Extract<ContentBlock, { type: "tool_result" }>,
    toolNameById: Map<string, string>
  ): Promise<boolean> {
    const originalBytes = Buffer.byteLength(block.content, "utf8");
    if (originalBytes <= this.thresholdBytes) return false;

    const key = makeBlockKey(msgIndex, blockIndex, block.toolUseId);
    if (this.frozenRecords.has(key)) return false;

    const toolName = toolNameById.get(block.toolUseId) ?? "tool";
    let externalizedPath = extractExistingExternalizedPath(block.content);
    if (!externalizedPath && this.externalizer) {
      try {
        externalizedPath = await this.externalizer({
          toolName,
          toolUseId: block.toolUseId,
          content: block.content,
        });
      } catch {
        // Best-effort externalization: still prune deterministically even if disk write fails
        externalizedPath = undefined;
      }
    }

    const replacement = formatPrunedPlaceholder({
      toolName,
      originalBytes,
      originalLines: countLines(block.content),
      content: block.content,
      headChars: this.previewHeadChars,
      tailChars: this.previewTailChars,
      ...(externalizedPath ? { externalizedPath } : {}),
    });

    const replacementBytes = Buffer.byteLength(replacement, "utf8");
    if (replacementBytes >= originalBytes) return false;

    const savedTokens = Math.max(
      0,
      estimateTextTokens(block.content) - estimateTextTokens(replacement)
    );
    this.frozenRecords.set(key, {
      replacement,
      originalBytes,
      replacementBytes,
      savedTokens,
      ...(externalizedPath ? { externalizedPath } : {}),
    });
    return true;
  }

  private applyFrozenReplacements(messages: readonly Message[]): readonly Message[] {
    if (this.frozenRecords.size === 0) {
      return messages;
    }

    let changed = false;
    const out: Message[] = new Array(messages.length);

    for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
      const msg = messages[msgIndex]!;
      if (msg.role !== "user") {
        out[msgIndex] = msg;
        continue;
      }

      let msgChanged = false;
      const newContent: ContentBlock[] = new Array(msg.content.length);
      for (let blockIndex = 0; blockIndex < msg.content.length; blockIndex++) {
        const block = msg.content[blockIndex]!;
        if (block.type === "tool_result") {
          const key = makeBlockKey(msgIndex, blockIndex, block.toolUseId);
          const frozen = this.frozenRecords.get(key);
          if (frozen) {
            msgChanged = true;
            newContent[blockIndex] = {
              ...block,
              content: frozen.replacement,
            };
            continue;
          }
        }
        newContent[blockIndex] = block;
      }

      if (msgChanged) {
        changed = true;
        out[msgIndex] = { ...msg, content: newContent };
      } else {
        out[msgIndex] = msg;
      }
    }

    return changed ? out : messages;
  }
}
