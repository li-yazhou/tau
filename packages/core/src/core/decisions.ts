/**
 * Structured, sanitized per-turn Harness mechanism decision events for
 * white-box unit testing, trace attribution, and multi-dimensional evals.
 */
export interface HarnessDecisionBase {
  readonly v: 1;
  readonly runId: string;
  readonly turnId: string;
  readonly seq: number;
}

export interface HarnessPruneDecision extends HarnessDecisionBase {
  readonly kind: "prune";
  readonly prunedThisPass: number;
  readonly totalPrunedBlocks: number;
  readonly activeSavedTokens: number;
}

export interface HarnessCompactDecision extends HarnessDecisionBase {
  readonly kind: "compact";
  readonly outcome: "applied" | "empty" | "failed" | "cancelled";
  readonly reason?: string;
}

export interface HarnessLoopDecision extends HarnessDecisionBase {
  readonly kind: "loop";
  readonly toolUseId: string;
  readonly toolName: string;
  readonly source: "streak" | "window";
  readonly action: "would_warn" | "warn" | "halt" | "delivered";
  readonly count: number;
}

export interface HarnessSkippedDecision extends HarnessDecisionBase {
  readonly kind: "skipped";
  readonly toolUseId: string;
  readonly toolName: string;
  readonly reason: "abort" | "steer" | "halt";
}

export interface HarnessObserverErrorDecision extends HarnessDecisionBase {
  readonly kind: "observer_error";
  readonly failedKind: string;
  readonly message: string;
}

export type HarnessDecision =
  | HarnessPruneDecision
  | HarnessCompactDecision
  | HarnessLoopDecision
  | HarnessSkippedDecision
  | HarnessObserverErrorDecision;

export type DecisionObserver = (decision: HarnessDecision) => void;
export type DecisionErrorObserver = (error: HarnessObserverErrorDecision) => void;

export interface RunDecisionReport {
  readonly runId: string | null;
  readonly observerErrorCount: number;
  readonly observerErrors: readonly HarnessObserverErrorDecision[];
}
