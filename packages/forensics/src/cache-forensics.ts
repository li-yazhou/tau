import type {
  CacheDropKind,
  CacheForensicsResult,
  CacheStepPoint,
  NormalizedStep,
} from "./types.js";

/** Tolerance (in tokens) for provider 64-token block boundary jitter. */
const CACHE_JITTER_TOLERANCE_TOKENS = 128;
/** Minimum hit-rate drop (percentage points) to flag prefill dilution. */
const PREFILL_DILUTION_DROP_THRESHOLD = 0.05;
/** Minimum Δ input_tokens (above previous input + output) to flag implicit context bloat. */
const IMPLICIT_BLOAT_HIGH_THRESHOLD = 12_000;
const IMPLICIT_BLOAT_HIDDEN_THRESHOLD = 4_000;

/**
 * Analyzes per-step KV Cache / Prompt Cache behavior across an agent trajectory.
 *
 * Implements the three-way cache drop taxonomy:
 *   1. `prefill_dilution` — cache_read[t] >= cache_read[t-1] (normal dilution from large new input)
 *   2. `compaction_cache_reset` — cache_read[t] < cache_read[t-1] - 128 with compaction event or major input shrink
 *   3. `unexpected_prefix_invalidation` — cache_read[t] < cache_read[t-1] - 128 without compaction (true prefix bug / TTL eviction)
 *
 * Also computes Δ input_tokens = input[t] - input[t-1] - output[t-1] to expose
 * hidden context injections masked by truncated agent event logs.
 */
export function analyzeCacheForensics(
  steps: readonly NormalizedStep[]
): CacheForensicsResult {
  const timeline: CacheStepPoint[] = [];
  const prefillDilutionEvents: CacheStepPoint[] = [];
  const compactionResetEvents: CacheStepPoint[] = [];
  const unexpectedInvalidationEvents: CacheStepPoint[] = [];
  const implicitBloatEvents: CacheStepPoint[] = [];

  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let aligned64Steps = 0;
  let cacheNonZeroSteps = 0;
  let minStepHitRate: number | null = null;
  let maxDeltaInputTokens: number | null = null;

  let prevStep: NormalizedStep | null = null;
  let prevPoint: CacheStepPoint | null = null;

  for (const step of steps) {
    if (step.source !== "agent") continue;
    if (step.inputTokens === null || step.inputTokens <= 0) continue;

    const inputTokens = step.inputTokens;
    const outputTokens = step.outputTokens ?? 0;
    const cacheReadTokens = Math.min(inputTokens, Math.max(0, step.cacheReadTokens ?? 0));
    const cacheHitRate = cacheReadTokens / inputTokens;
    const aligned64 = cacheReadTokens > 0 && cacheReadTokens % 64 === 0;

    totalInputTokens += inputTokens;
    totalCacheReadTokens += cacheReadTokens;
    if (cacheReadTokens > 0) {
      cacheNonZeroSteps += 1;
      if (aligned64) aligned64Steps += 1;
    }
    if (minStepHitRate === null || cacheHitRate < minStepHitRate) {
      minStepHitRate = cacheHitRate;
    }

    let deltaInputTokens: number | null = null;
    let implicitContextBloat = false;
    let dropKind: CacheDropKind | null = null;
    let cacheReadDelta: number | null = null;
    let note: string | null = null;

    if (prevPoint !== null && prevStep !== null) {
      deltaInputTokens = inputTokens - prevPoint.inputTokens - prevPoint.outputTokens;
      if (maxDeltaInputTokens === null || deltaInputTokens > maxDeltaInputTokens) {
        maxDeltaInputTokens = deltaInputTokens;
      }

      const prevToolBytes = prevStep.actions.reduce((sum, a) => sum + a.outputBytes, 0);
      const prevTruncated = prevStep.actions.some((a) => a.truncated);
      // Flag hidden bloat when Δ input_tokens greatly exceeds logged tool output bytes (~4 chars/token)
      // or exceeds the high absolute jump threshold.
      if (
        deltaInputTokens >= IMPLICIT_BLOAT_HIGH_THRESHOLD ||
        (deltaInputTokens >= IMPLICIT_BLOAT_HIDDEN_THRESHOLD &&
          (prevTruncated || prevToolBytes < deltaInputTokens * 2))
      ) {
        implicitContextBloat = true;
      }

      cacheReadDelta = cacheReadTokens - prevPoint.cacheReadTokens;
      const hitRateDrop = prevPoint.cacheHitRate - cacheHitRate;

      if (cacheReadTokens < prevPoint.cacheReadTokens - CACHE_JITTER_TOLERANCE_TOKENS) {
        const hasCompaction =
          step.compactionKind === "compact" ||
          prevStep.compactionKind === "compact" ||
          inputTokens < prevPoint.inputTokens * 0.75;

        if (hasCompaction) {
          dropKind = "compaction_cache_reset";
          note = `cache_read ${prevPoint.cacheReadTokens} -> ${cacheReadTokens} (${cacheReadDelta}) after compaction/shrink (input ${prevPoint.inputTokens} -> ${inputTokens})`;
        } else {
          dropKind = "unexpected_prefix_invalidation";
          note = `cache_read dropped ${prevPoint.cacheReadTokens} -> ${cacheReadTokens} (${cacheReadDelta}) without compaction`;
        }
      } else if (
        cacheReadTokens >= prevPoint.cacheReadTokens &&
        hitRateDrop >= PREFILL_DILUTION_DROP_THRESHOLD &&
        deltaInputTokens >= 1500
      ) {
        dropKind = "prefill_dilution";
        note = `hit rate ${(prevPoint.cacheHitRate * 100).toFixed(1)}% -> ${(cacheHitRate * 100).toFixed(1)}% while cache_read held (${prevPoint.cacheReadTokens} -> ${cacheReadTokens}), Δin=+${deltaInputTokens}`;
      }
    }

    const point: CacheStepPoint = {
      stepId: step.stepId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheHitRate,
      aligned64,
      deltaInputTokens,
      implicitContextBloat,
      dropKind,
      cacheReadDelta,
      note,
    };

    timeline.push(point);
    if (dropKind === "prefill_dilution") prefillDilutionEvents.push(point);
    else if (dropKind === "compaction_cache_reset") compactionResetEvents.push(point);
    else if (dropKind === "unexpected_prefix_invalidation") unexpectedInvalidationEvents.push(point);
    if (implicitContextBloat) implicitBloatEvents.push(point);

    prevStep = step;
    prevPoint = point;
  }

  return {
    analyzedSteps: timeline.length,
    totalInputTokens,
    totalCacheReadTokens,
    overallCacheHitRate: totalInputTokens > 0 ? totalCacheReadTokens / totalInputTokens : null,
    minStepHitRate,
    aligned64StepRatio: cacheNonZeroSteps > 0 ? aligned64Steps / cacheNonZeroSteps : null,
    prefillDilutionEvents,
    compactionResetEvents,
    unexpectedInvalidationEvents,
    implicitBloatEvents,
    maxDeltaInputTokens,
    timeline,
  };
}
