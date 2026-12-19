import { randomUUID } from "node:crypto";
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

export type HarnessDecisionPayload =
  | Omit<HarnessPruneDecision, keyof HarnessDecisionBase>
  | Omit<HarnessCompactDecision, keyof HarnessDecisionBase>
  | Omit<HarnessLoopDecision, keyof HarnessDecisionBase>
  | Omit<HarnessSkippedDecision, keyof HarnessDecisionBase>;

/**
 * Per-run harness decision emitter with isolated observer failure tracking.
 */
export class DecisionRunEmitter {
  readonly runId: string;
  private seq = 0;
  private readonly observerErrors: HarnessObserverErrorDecision[] = [];
  private readonly onDecision?: DecisionObserver;
  private readonly onDecisionError?: DecisionErrorObserver;

  constructor(options?: {
    readonly onDecision?: DecisionObserver;
    readonly onDecisionError?: DecisionErrorObserver;
  }) {
    this.runId = randomUUID();
    if (options?.onDecision) {
      this.onDecision = options.onDecision;
    }
    if (options?.onDecisionError) {
      this.onDecisionError = options.onDecisionError;
    }
  }

  emit(turnId: string, payload: HarnessDecisionPayload): void {
    const seq = ++this.seq;
    if (!this.onDecision) {
      return;
    }
    const decision: HarnessDecision = {
      v: 1,
      runId: this.runId,
      turnId,
      seq,
      ...payload,
    };
    try {
      this.onDecision(decision);
    } catch (err) {
      const errorDecision: HarnessObserverErrorDecision = {
        v: 1,
        runId: this.runId,
        turnId,
        seq: ++this.seq,
        kind: "observer_error",
        failedKind: decision.kind,
        message: err instanceof Error ? err.message : String(err),
      };
      this.observerErrors.push(errorDecision);
      if (this.onDecisionError) {
        try {
          this.onDecisionError(errorDecision);
        } catch {
          // Isolate secondary error observer failures from the main agent loop
        }
      }
    }
  }

  getReport(): RunDecisionReport {
    return {
      runId: this.runId,
      observerErrorCount: this.observerErrors.length,
      observerErrors: [...this.observerErrors],
    };
  }
}
