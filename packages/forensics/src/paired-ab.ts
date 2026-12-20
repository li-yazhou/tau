import {
  attributeTrialFailure,
  estimateTrialCost,
  extractEngineeringSignals,
  resolveRateCard,
} from "./attribution.js";
import { analyzeCacheForensics } from "./cache-forensics.js";
import { ingestHarborJobs, type RawHarborTrial } from "./ingest/harbor-job.js";
import { normalizeHarborTrial } from "./normalize/normalize-trial.js";
import {
  FORENSICS_SCHEMA_VERSION,
  type FailureLayer,
  type JobSummary,
  type PairedForensicsReport,
  type PairedStats,
  type PairedTaskOutcome,
  type PricingRateCard,
  type TrialForensics,
} from "./types.js";

/** Runs full offline forensics (normalize -> cache -> signals -> cost -> 5-layer attribution) on one trial. */
export function analyzeRawTrial(
  raw: RawHarborTrial,
  rateCard: PricingRateCard = resolveRateCard()
): TrialForensics {
  const trial = normalizeHarborTrial(raw);
  const cache = analyzeCacheForensics(trial.steps);
  const signals = extractEngineeringSignals(trial);
  const cost = estimateTrialCost(trial, rateCard);
  const attribution = attributeTrialFailure(trial, cache, signals);
  return { trial, cache, signals, cost, attribution };
}

export function analyzeHarborJobDirs(
  jobDirs: readonly string[],
  rateCard: PricingRateCard = resolveRateCard()
): TrialForensics[] {
  const raws = ingestHarborJobs(jobDirs);
  return raws.map((raw) => analyzeRawTrial(raw, rateCard));
}

function emptyFailureLayerCounts(): Record<FailureLayer, number> {
  return {
    none: 0,
    environment: 0,
    evaluator: 0,
    safety: 0,
    harness: 0,
    budget: 0,
    model_task: 0,
    unknown: 0,
  };
}

export function summarizeJobForensics(
  label: string,
  jobDirs: readonly string[],
  items: readonly TrialForensics[]
): JobSummary {
  const first = items[0]?.trial;
  const uniqueTasks = new Set(items.map((x) => x.trial.taskName)).size;
  const passedTrials = items.filter((x) => x.trial.passed).length;
  const timeoutTrials = items.filter((x) => x.trial.timedOut).length;
  const exceptionTrials = items.filter((x) => x.trial.exceptionType !== null).length;

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalAgentSetupSec = 0;
  let totalAgentExecSec = 0;
  let totalVerifierSec = 0;
  let totalEstimatedCostUsd = 0;
  let hasCost = false;
  let sawReportedCost = false;
  let sawEstimatedCost = false;
  let totalCompactionResets = 0;
  let totalUnexpectedInvalidations = 0;
  let totalImplicitBloatSteps = 0;
  const failureLayerCounts = emptyFailureLayerCounts();

  for (const item of items) {
    totalInputTokens += item.trial.totalInputTokens ?? 0;
    totalOutputTokens += item.trial.totalOutputTokens ?? 0;
    totalCacheReadTokens += item.trial.totalCacheReadTokens ?? 0;
    totalAgentSetupSec += item.trial.timing.agentSetupSec ?? 0;
    totalAgentExecSec += item.trial.timing.agentExecSec ?? 0;
    totalVerifierSec += item.trial.timing.verifierSec ?? 0;
    if (item.cost.costUsd !== null) {
      totalEstimatedCostUsd += item.cost.costUsd;
      hasCost = true;
      if (item.cost.costSource === "reported") sawReportedCost = true;
      else if (item.cost.costSource === "estimated (reference rate card)") sawEstimatedCost = true;
    }
    totalCompactionResets += item.cache.compactionResetEvents.length;
    totalUnexpectedInvalidations += item.cache.unexpectedInvalidationEvents.length;
    totalImplicitBloatSteps += item.cache.implicitBloatEvents.length;
    failureLayerCounts[item.attribution.layer] += 1;
  }

  const costSource: JobSummary["costSource"] = !hasCost
    ? "unavailable"
    : sawEstimatedCost
      ? "estimated (reference rate card)"
      : sawReportedCost
        ? "reported"
        : "unavailable";

  return {
    label,
    jobDirs: [...jobDirs],
    agentName: first?.agentName ?? "unknown",
    agentVersion: first?.agentVersion ?? null,
    modelName: first?.modelName ?? "unknown",
    totalTrials: items.length,
    uniqueTasks,
    passedTrials,
    passRate: items.length > 0 ? passedTrials / items.length : 0,
    timeoutTrials,
    timeoutRate: items.length > 0 ? timeoutTrials / items.length : 0,
    exceptionTrials,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    overallCacheHitRate: totalInputTokens > 0 ? totalCacheReadTokens / totalInputTokens : null,
    totalAgentSetupSec: Number(totalAgentSetupSec.toFixed(2)),
    totalAgentExecSec: Number(totalAgentExecSec.toFixed(2)),
    totalVerifierSec: Number(totalVerifierSec.toFixed(2)),
    totalEstimatedCostUsd: hasCost ? Number(totalEstimatedCostUsd.toFixed(6)) : null,
    costPerSolvedTaskUsd:
      hasCost && passedTrials > 0
        ? Number((totalEstimatedCostUsd / passedTrials).toFixed(6))
        : null,
    costSource,
    totalCompactionResets,
    totalUnexpectedInvalidations,
    totalImplicitBloatSteps,
    failureLayerCounts,
  };
}

/** Exact two-sided McNemar binomial p-value on discordant pairs (b, c). */
export function exactMcNemarPValue(b: number, c: number): number | null {
  const n = b + c;
  if (n <= 0) return null;
  const k = Math.min(b, c);
  // Compute sum_{i=0..k} C(n, i) * 0.5^n cleanly via log-space / iterative binomial weights
  let prob = 0;
  let coeff = 1;
  const scale = Math.pow(0.5, n);
  for (let i = 0; i <= k; i++) {
    if (i > 0) {
      coeff = (coeff * (n - i + 1)) / i;
    }
    prob += coeff * scale;
  }
  return Math.min(1, Number((2 * prob).toFixed(6)));
}

/** Deterministic Mulberry32 PRNG for reproducible bootstrap CIs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic 95% paired bootstrap confidence interval over per-task pass-rate diffs. */
export function bootstrapPairedDiffCi95(
  diffs: readonly number[],
  iterations = 2000,
  seed = 20261220
): readonly [number, number] | null {
  const n = diffs.length;
  if (n < 2) return null;
  const rng = mulberry32(seed);
  const means: number[] = [];
  for (let iter = 0; iter < iterations; iter++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      sum += diffs[idx] ?? 0;
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor(iterations * 0.025)] ?? 0;
  const hi = means[Math.min(iterations - 1, Math.floor(iterations * 0.975))] ?? 0;
  return [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
}

function isBlockingAttribution(layer: FailureLayer): boolean {
  return layer === "environment" || layer === "evaluator";
}

export interface CompareHarborJobsOptions {
  readonly baselineDirs: readonly string[];
  readonly candidateDirs: readonly string[];
  readonly baselineLabel?: string;
  readonly candidateLabel?: string;
  readonly rateCard?: PricingRateCard;
}

/**
 * Aligns Baseline vs Candidate Harbor jobs task-by-task, filters blocked infra/evaluator
 * pairs out of the primary win-rate denominator, computes timeout-isolated rates,
 * McNemar/Bootstrap statistics, and multi-run pass^k stability.
 */
export function compareHarborJobs(
  options: CompareHarborJobsOptions
): PairedForensicsReport {
  const rateCard = options.rateCard ?? resolveRateCard();
  const baselineTrials = analyzeHarborJobDirs(options.baselineDirs, rateCard);
  const candidateTrials = analyzeHarborJobDirs(options.candidateDirs, rateCard);

  return compareAnalyzedTrials({
    baselineTrials,
    candidateTrials,
    baselineDirs: options.baselineDirs,
    candidateDirs: options.candidateDirs,
    baselineLabel: options.baselineLabel ?? baselineTrials[0]?.trial.agentName ?? "baseline",
    candidateLabel: options.candidateLabel ?? candidateTrials[0]?.trial.agentName ?? "candidate",
    rateCard,
  });
}

export function compareAnalyzedTrials(params: {
  readonly baselineTrials: readonly TrialForensics[];
  readonly candidateTrials: readonly TrialForensics[];
  readonly baselineDirs: readonly string[];
  readonly candidateDirs: readonly string[];
  readonly baselineLabel: string;
  readonly candidateLabel: string;
  readonly rateCard: PricingRateCard;
}): PairedForensicsReport {
  const { baselineTrials, candidateTrials, baselineDirs, candidateDirs, baselineLabel, candidateLabel, rateCard } =
    params;

  const baseByTask = new Map<string, TrialForensics[]>();
  for (const t of baselineTrials) {
    const arr = baseByTask.get(t.trial.taskName) ?? [];
    arr.push(t);
    baseByTask.set(t.trial.taskName, arr);
  }
  const candByTask = new Map<string, TrialForensics[]>();
  for (const t of candidateTrials) {
    const arr = candByTask.get(t.trial.taskName) ?? [];
    arr.push(t);
    candByTask.set(t.trial.taskName, arr);
  }

  const allTasks = [...new Set([...baseByTask.keys(), ...candByTask.keys()])].sort();
  const pairs: PairedTaskOutcome[] = [];

  for (const taskName of allTasks) {
    const bRuns = baseByTask.get(taskName) ?? [];
    const cRuns = candByTask.get(taskName) ?? [];
    const kPaired = Math.min(bRuns.length, cRuns.length);

    const bBlocked = bRuns.find((r) => isBlockingAttribution(r.attribution.layer));
    const cBlocked = cRuns.find((r) => isBlockingAttribution(r.attribution.layer));

    let blocked = false;
    let blockedReason: string | null = null;
    if (kPaired === 0) {
      blocked = true;
      blockedReason =
        bRuns.length === 0
          ? `Missing baseline run for ${taskName}`
          : `Missing candidate run for ${taskName}`;
    } else if (bBlocked || cBlocked) {
      blocked = true;
      const parts: string[] = [];
      if (bBlocked) {
        parts.push(`${baselineLabel} ${bBlocked.attribution.layer}: ${bBlocked.attribution.reason}`);
      }
      if (cBlocked) {
        parts.push(`${candidateLabel} ${cBlocked.attribution.layer}: ${cBlocked.attribution.reason}`);
      }
      blockedReason = parts.join(" | ");
    }

    const bSlice = bRuns.slice(0, kPaired);
    const cSlice = cRuns.slice(0, kPaired);
    const bPassCount = bSlice.filter((r) => r.trial.passed).length;
    const cPassCount = cSlice.filter((r) => r.trial.passed).length;
    const bPassAt1 = kPaired > 0 ? bPassCount / kPaired : 0;
    const cPassAt1 = kPaired > 0 ? cPassCount / kPaired : 0;
    const bPassPowK = kPaired >= 2 ? (bPassCount === kPaired ? 1 : 0) : null;
    const cPassPowK = kPaired >= 2 ? (cPassCount === kPaired ? 1 : 0) : null;
    const bothNonTimeout =
      kPaired > 0 &&
      bSlice.every((r) => !r.trial.timedOut) &&
      cSlice.every((r) => !r.trial.timedOut);

    let verdict: PairedTaskOutcome["verdict"];
    if (blocked) {
      verdict = "blocked";
    } else if (cPassAt1 > bPassAt1) {
      verdict = "candidate_win";
    } else if (bPassAt1 > cPassAt1) {
      verdict = "baseline_win";
    } else if (cPassAt1 >= 1) {
      verdict = "tie_pass";
    } else {
      verdict = "tie_fail";
    }

    pairs.push({
      taskName,
      taskChecksum: bRuns[0]?.trial.taskChecksum ?? cRuns[0]?.trial.taskChecksum ?? null,
      baselineRuns: bRuns,
      candidateRuns: cRuns,
      kPaired,
      baselinePassCount: bPassCount,
      candidatePassCount: cPassCount,
      baselinePassAt1: bPassAt1,
      candidatePassAt1: cPassAt1,
      baselinePassPowK: bPassPowK,
      candidatePassPowK: cPassPowK,
      blocked,
      blockedReason,
      bothNonTimeout,
      verdict,
      deltaPassRate: Number((cPassAt1 - bPassAt1).toFixed(4)),
    });
  }

  const activePairs = pairs.filter((p) => !p.blocked);
  const blockedPairs = pairs.filter((p) => p.blocked);
  const divergentPairs = activePairs.filter(
    (p) => p.verdict === "candidate_win" || p.verdict === "baseline_win"
  );

  const candidateWins = activePairs.filter((p) => p.verdict === "candidate_win").length;
  const baselineWins = activePairs.filter((p) => p.verdict === "baseline_win").length;
  const tiePass = activePairs.filter((p) => p.verdict === "tie_pass").length;
  const tieFail = activePairs.filter((p) => p.verdict === "tie_fail").length;

  const activeCount = activePairs.length;
  const baselineActivePassRate =
    activeCount > 0
      ? activePairs.reduce((s, p) => s + p.baselinePassAt1, 0) / activeCount
      : 0;
  const candidateActivePassRate =
    activeCount > 0
      ? activePairs.reduce((s, p) => s + p.candidatePassAt1, 0) / activeCount
      : 0;

  const nonTimeoutPairs = activePairs.filter((p) => p.bothNonTimeout);
  const baselineNonTimeoutPassRate =
    nonTimeoutPairs.length > 0
      ? nonTimeoutPairs.reduce((s, p) => s + p.baselinePassAt1, 0) / nonTimeoutPairs.length
      : null;
  const candidateNonTimeoutPassRate =
    nonTimeoutPairs.length > 0
      ? nonTimeoutPairs.reduce((s, p) => s + p.candidatePassAt1, 0) / nonTimeoutPairs.length
      : null;

  const multiRunPairs = activePairs.filter((p) => p.kPaired >= 2);
  const baselinePassPowKRate =
    multiRunPairs.length > 0
      ? multiRunPairs.reduce((s, p) => s + (p.baselinePassPowK ?? 0), 0) / multiRunPairs.length
      : null;
  const candidatePassPowKRate =
    multiRunPairs.length > 0
      ? multiRunPairs.reduce((s, p) => s + (p.candidatePassPowK ?? 0), 0) / multiRunPairs.length
      : null;

  const stats: PairedStats = {
    totalTasks: pairs.length,
    activeTasks: activeCount,
    blockedTasks: blockedPairs.length,
    candidateWins,
    baselineWins,
    tiePass,
    tieFail,
    baselineActivePassRate,
    candidateActivePassRate,
    deltaPassRate: Number((candidateActivePassRate - baselineActivePassRate).toFixed(4)),
    nonTimeoutTasks: nonTimeoutPairs.length,
    baselineNonTimeoutPassRate,
    candidateNonTimeoutPassRate,
    mcnemarPValue: exactMcNemarPValue(candidateWins, baselineWins),
    bootstrapDiffCi95: bootstrapPairedDiffCi95(activePairs.map((p) => p.deltaPassRate)),
    multiRunTasks: multiRunPairs.length,
    baselinePassPowKRate,
    candidatePassPowKRate,
  };

  return {
    schemaVersion: FORENSICS_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    rateCard,
    baseline: summarizeJobForensics(baselineLabel, baselineDirs, baselineTrials),
    candidate: summarizeJobForensics(candidateLabel, candidateDirs, candidateTrials),
    stats,
    pairs,
    blockedPairs,
    divergentPairs,
  };
}
