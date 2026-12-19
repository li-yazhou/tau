/**
 * Host-agnostic evaluation core contracts (`eval-core`).
 *
 * Intentionally carries ZERO imports from `@tau/core`, `@tau/agent`, or `@tau/ai`
 * so the same grading, attribution, forensics, and reporting core can be reused
 * across Tau, `deepseek-harness` plugins, and external benchmark adapters.
 */

export const EVAL_SCHEMA_VERSION = 2 as const;

export type EvalSuiteName = "core" | "reliability" | "all";

export type EvalDimension = "outcome" | "coverage" | "effect" | "safety" | "budget";

export type EvalVerdict = "pass" | "fail" | "not_exercised" | "unknown";

export type PrimaryFailureCategory =
  | "none"
  | "environment"
  | "evaluator"
  | "budget"
  | "harness"
  | "model_task"
  | "unknown";

export interface EvalRunIdentity {
  readonly suite: EvalSuiteName;
  readonly caseId: string;
  readonly variant: string;
  readonly model: string;
  readonly runNumber: number;
}

export interface EvalCheck {
  readonly id: string;
  readonly dimension: EvalDimension;
  readonly verdict: EvalVerdict;
  readonly required: boolean;
  readonly message: string;
  /** Sanitized evidence references (turnId, seq, toolUseId, errorCode, etc.) */
  readonly evidenceRefs: readonly string[];
}

export interface EvalTelemetry {
  readonly turnCount: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  /** Missing telemetry MUST stay null; never substitute 0 */
  readonly avgTtftMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly estimatedCostUsd?: number | null;
}

export interface EvalTraceToolCall {
  readonly toolUseId?: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly content: string;
  readonly isError: boolean;
  readonly errorCode?: string;
  readonly durationMs: number;
}

/**
 * Structural supertype matching `HarnessDecision` v1 so `eval-core` can analyze
 * decision streams from Tau or any adapter emitting compatible v1 records.
 */
export type EvalDecisionRecord = {
  readonly v: 1;
  readonly runId: string;
  readonly turnId: string;
  readonly seq: number;
} & (
  | {
      readonly kind: "prune";
      readonly prunedThisPass: number;
      readonly totalPrunedBlocks: number;
      readonly activeSavedTokens: number;
    }
  | {
      readonly kind: "compact";
      readonly outcome: "applied" | "empty" | "failed" | "cancelled";
      readonly reason?: string;
    }
  | {
      readonly kind: "loop";
      readonly toolUseId: string;
      readonly toolName: string;
      readonly source: "streak" | "window";
      readonly action: "would_warn" | "warn" | "halt" | "delivered";
      readonly count: number;
    }
  | {
      readonly kind: "skipped";
      readonly toolUseId: string;
      readonly toolName: string;
      readonly reason: "abort" | "steer" | "halt";
    }
  | {
      readonly kind: "observer_error";
      readonly failedKind: string;
      readonly message: string;
    }
);

export interface EvalTrace<TDecision extends EvalDecisionRecord = EvalDecisionRecord> {
  readonly identity: EvalRunIdentity;
  readonly cwd: string;
  readonly finalText: string;
  readonly stopReason: string;
  readonly stopErrorCode?: string;
  readonly toolCalls: readonly EvalTraceToolCall[];
  readonly telemetry: EvalTelemetry;
  readonly decisions: readonly TDecision[];
  readonly observerErrorCount: number;
  readonly durationMs: number;
  readonly sessionArtifactPath?: string;
  readonly runtimeError?: string;
}

export interface EvalTargetAdapter<
  TSpec,
  TTrace extends EvalTrace<EvalDecisionRecord> = EvalTrace<EvalDecisionRecord>,
> {
  readonly name: string;
  runCase(spec: TSpec, workspaceDir: string, signal?: AbortSignal): Promise<TTrace>;
}

export interface TraceForensics {
  readonly totalToolCalls: number;
  readonly failedToolCalls: number;
  readonly repeatedFailedToolCalls: number;
  readonly deniedToolCalls: number;
  readonly largeToolOutputs: number;
  readonly pruneEvents: number;
  readonly peakPrunedBlocks: number;
  readonly peakActiveSavedTokens: number;
  readonly compactOutcomes: readonly ("applied" | "empty" | "failed" | "cancelled")[];
  readonly loopWarnings: number;
  readonly loopDelivered: number;
  readonly loopHalts: number;
  readonly skippedTools: {
    readonly abort: number;
    readonly steer: number;
    readonly halt: number;
  };
  readonly cacheHitRate: number | null;
  readonly observerErrorCount: number;
}

export interface DimensionRollup {
  readonly pass: number;
  readonly fail: number;
  readonly notExercised: number;
  readonly unknown: number;
}

export type DimensionSummaryMap = Readonly<Record<EvalDimension, DimensionRollup>>;

export interface EvalOutcomeProjection {
  readonly passed: boolean;
  readonly dataIncomplete: boolean;
  readonly primaryFailure: PrimaryFailureCategory;
  readonly dimensions: Readonly<Record<EvalDimension, EvalVerdict>>;
}
