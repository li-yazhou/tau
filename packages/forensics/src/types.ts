/**
 * Pure, zero-dependency TypeScript contracts for offline ATIF v2.0 trajectory
 * forensics, KV Cache diagnostics, five-layer root-cause attribution, and
 * paired AB/BA evaluation reporting.
 */

export const FORENSICS_SCHEMA_VERSION = 1 as const;

export type CanonicalToolKind =
  | "shell_command"
  | "file_read"
  | "file_write"
  | "file_edit"
  | "file_search"
  | "file_list"
  | "web_search"
  | "web_fetch"
  | "skill_activate"
  | "subagent"
  | "elicitation"
  | "other";

export type NormalizedTerminalStatus =
  | "completed"
  | "max_steps"
  | "cancelled"
  | "timeout"
  | "failed"
  | "unknown";

/**
 * Strict five-layer attribution hierarchy aligned with `@tau/evals` (plus `safety`
 * for explicit policy/approval blocks).
 */
export type FailureLayer =
  | "none"
  | "environment"
  | "evaluator"
  | "safety"
  | "harness"
  | "budget"
  | "model_task"
  | "unknown";

export type CacheDropKind =
  | "prefill_dilution"
  | "compaction_cache_reset"
  | "unexpected_prefix_invalidation";

export interface PricingRateCard {
  readonly id: string;
  readonly label: string;
  /** USD per 1,000,000 uncached input tokens */
  readonly inputPerMillionUsd: number;
  /** USD per 1,000,000 cache-read input tokens */
  readonly cacheReadPerMillionUsd: number;
  /** USD per 1,000,000 cache-write input tokens (optional; defaults to inputPerMillionUsd) */
  readonly cacheWritePerMillionUsd?: number;
  /** USD per 1,000,000 output tokens */
  readonly outputPerMillionUsd: number;
}

export interface RepairNotice {
  readonly code:
    | "dsh_status_repaired"
    | "dsh_truncated_recovered"
    | "dsh_implicit_exit_code"
    | "canonical_inferred"
    | "v1_fallback_loaded"
    | "missing_trajectory";
  readonly count: number;
  readonly detail: string;
}

export interface NormalizedAction {
  readonly actionId: string;
  readonly stepId: number;
  readonly rawName: string;
  readonly canonicalKind: CanonicalToolKind;
  readonly arguments: Record<string, unknown>;
  readonly outputText: string;
  readonly outputBytes: number;
  readonly errored: boolean;
  readonly errorCode: string | null;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly durationMs: number | null;
  readonly summary: string;
}

export interface NormalizedStep {
  readonly stepId: number;
  readonly source: "system" | "user" | "agent";
  readonly startTime: string | null;
  readonly endTime: string | null;
  readonly thinking: string;
  readonly thinkingTruncated: boolean;
  readonly text: string;
  readonly actions: readonly NormalizedAction[];
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly ttftMs: number | null;
  readonly durationMs: number | null;
  readonly compactionTriggered: boolean;
  readonly compactionKind: "compact" | "prune" | null;
  readonly stopReason: string | null;
  readonly errorCode: string | null;
}

export interface TrialTimingSec {
  readonly envSetupSec: number | null;
  readonly agentSetupSec: number | null;
  readonly agentExecSec: number | null;
  readonly verifierSec: number | null;
  readonly totalSec: number | null;
}

export interface NormalizedTrial {
  readonly trialName: string;
  readonly trialDir: string;
  readonly jobDir: string;
  readonly taskName: string;
  readonly taskChecksum: string | null;
  readonly datasetSource: string | null;
  readonly agentName: string;
  readonly agentVersion: string | null;
  readonly modelName: string;
  readonly providerName: string | null;
  readonly reward: number | null;
  readonly passed: boolean;
  readonly rewardValid: boolean;
  readonly exceptionType: string | null;
  readonly exceptionMessage: string | null;
  readonly terminalStatus: NormalizedTerminalStatus;
  readonly timedOut: boolean;
  readonly agentTimeoutSec: number | null;
  readonly timing: TrialTimingSec;
  readonly totalInputTokens: number | null;
  readonly totalOutputTokens: number | null;
  readonly totalCacheReadTokens: number | null;
  readonly totalCacheWriteTokens: number | null;
  readonly reportedCostUsd: number | null;
  readonly steps: readonly NormalizedStep[];
  readonly verifierStdoutSnippet: string | null;
  readonly repairs: readonly RepairNotice[];
  readonly rawDecisionsCount: number;
  readonly deniedApprovalsCount: number;
}

export interface CacheStepPoint {
  readonly stepId: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheHitRate: number;
  readonly aligned64: boolean;
  /** input[t] - input[t-1] - output[t-1] (null on first agent step) */
  readonly deltaInputTokens: number | null;
  readonly implicitContextBloat: boolean;
  readonly dropKind: CacheDropKind | null;
  readonly cacheReadDelta: number | null;
  readonly note: string | null;
}

export interface CacheForensicsResult {
  readonly analyzedSteps: number;
  readonly totalInputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly overallCacheHitRate: number | null;
  readonly minStepHitRate: number | null;
  readonly aligned64StepRatio: number | null;
  readonly prefillDilutionEvents: readonly CacheStepPoint[];
  readonly compactionResetEvents: readonly CacheStepPoint[];
  readonly unexpectedInvalidationEvents: readonly CacheStepPoint[];
  readonly implicitBloatEvents: readonly CacheStepPoint[];
  readonly maxDeltaInputTokens: number | null;
  readonly timeline: readonly CacheStepPoint[];
}

export interface EngineeringSignals {
  readonly agentSteps: number;
  readonly totalToolCalls: number;
  readonly failedToolCalls: number;
  readonly implicitBashFailures: number;
  readonly maxConsecutiveToolFailures: number;
  readonly repeatedFailedCommandCount: number;
  readonly doomLoopSuspected: boolean;
  readonly doomLoopExamples: readonly string[];
  readonly largeToolOutputsCount: number;
  readonly truncatedEventsCount: number;
  readonly compactionCount: number;
  readonly pruneCount: number;
  readonly deniedApprovalsCount: number;
  readonly avgTtftMs: number | null;
  readonly p95TtftMs: number | null;
  readonly toolBreakdown: Readonly<Record<CanonicalToolKind, number>>;
}

export interface CostEstimate {
  readonly costUsd: number | null;
  readonly costSource: "reported" | "estimated (reference rate card)" | "unavailable";
  readonly rateCardId: string;
  readonly uncachedInputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly outputTokens: number | null;
  readonly estimatedCacheSavingsUsd: number | null;
}

export interface FailureAttribution {
  readonly layer: FailureLayer;
  readonly reason: string;
  readonly evidence: readonly string[];
}

export interface TrialForensics {
  readonly trial: NormalizedTrial;
  readonly cache: CacheForensicsResult;
  readonly signals: EngineeringSignals;
  readonly cost: CostEstimate;
  readonly attribution: FailureAttribution;
}

export interface JobSummary {
  readonly label: string;
  readonly jobDirs: readonly string[];
  readonly agentName: string;
  readonly agentVersion: string | null;
  readonly modelName: string;
  readonly totalTrials: number;
  readonly uniqueTasks: number;
  readonly passedTrials: number;
  readonly passRate: number;
  readonly timeoutTrials: number;
  readonly timeoutRate: number;
  readonly exceptionTrials: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly overallCacheHitRate: number | null;
  readonly totalAgentSetupSec: number;
  readonly totalAgentExecSec: number;
  readonly totalVerifierSec: number;
  readonly totalEstimatedCostUsd: number | null;
  readonly costPerSolvedTaskUsd: number | null;
  readonly costSource: CostEstimate["costSource"];
  readonly totalCompactionResets: number;
  readonly totalUnexpectedInvalidations: number;
  readonly totalImplicitBloatSteps: number;
  readonly failureLayerCounts: Readonly<Record<FailureLayer, number>>;
}

export interface PairedTaskOutcome {
  readonly taskName: string;
  readonly taskChecksum: string | null;
  readonly baselineRuns: readonly TrialForensics[];
  readonly candidateRuns: readonly TrialForensics[];
  readonly kPaired: number;
  readonly baselinePassCount: number;
  readonly candidatePassCount: number;
  readonly baselinePassAt1: number;
  readonly candidatePassAt1: number;
  /** Exact pass^k (1 iff all k runs passed) */
  readonly baselinePassPowK: number | null;
  readonly candidatePassPowK: number | null;
  readonly blocked: boolean;
  readonly blockedReason: string | null;
  readonly bothNonTimeout: boolean;
  /** Outcome based on primary (first or majority/pass-rate) comparison */
  readonly verdict: "candidate_win" | "baseline_win" | "tie_pass" | "tie_fail" | "blocked";
  readonly deltaPassRate: number;
}

export interface PairedStats {
  readonly totalTasks: number;
  readonly activeTasks: number;
  readonly blockedTasks: number;
  readonly candidateWins: number;
  readonly baselineWins: number;
  readonly tiePass: number;
  readonly tieFail: number;
  readonly baselineActivePassRate: number;
  readonly candidateActivePassRate: number;
  readonly deltaPassRate: number;
  /** Non-timeout subset (CMU 9a Docent safeguard against timeout-masked rank reversal) */
  readonly nonTimeoutTasks: number;
  readonly baselineNonTimeoutPassRate: number | null;
  readonly candidateNonTimeoutPassRate: number | null;
  /** Exact two-sided McNemar binomial p-value on discordant pairs (b=candidateWins, c=baselineWins) */
  readonly mcnemarPValue: number | null;
  /** Deterministic bootstrap 95% CI for (candidate - baseline) pass-rate difference */
  readonly bootstrapDiffCi95: readonly [number, number] | null;
  /** Multi-run stability rollup across tasks with k >= 2 on both sides */
  readonly multiRunTasks: number;
  readonly baselinePassPowKRate: number | null;
  readonly candidatePassPowKRate: number | null;
}

export interface PairedForensicsReport {
  readonly schemaVersion: typeof FORENSICS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly rateCard: PricingRateCard;
  readonly baseline: JobSummary;
  readonly candidate: JobSummary;
  readonly stats: PairedStats;
  readonly pairs: readonly PairedTaskOutcome[];
  readonly blockedPairs: readonly PairedTaskOutcome[];
  readonly divergentPairs: readonly PairedTaskOutcome[];
}
