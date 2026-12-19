import { randomUUID } from "node:crypto";

export type DeferredSettleReason = "user" | "timeout" | "abort";

export interface DeferredSettleResult<TOutcome> {
  readonly outcome: TOutcome;
  readonly reason: DeferredSettleReason;
}

interface PendingDeferredEntry<TSnapshot, TOutcome> {
  readonly snapshot: TSnapshot;
  readonly settle: (outcome: TOutcome, reason?: DeferredSettleReason) => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort: () => void;
}

export interface DeferredRequestCoordinatorConfig<TSnapshot, TOutcome, TEvent> {
  readonly idPrefix: string;
  readonly timeoutMs: number;
  readonly onTimeoutOutcome: () => TOutcome;
  readonly onAbortOutcome: () => TOutcome;
  readonly buildRequiredEvent: (snapshot: TSnapshot) => TEvent;
  readonly buildResolvedEvent: (id: string, outcome: TOutcome, reason: DeferredSettleReason) => TEvent;
}

/**
 * Generic deferred-promise HITL coordinator shared by `ApprovalCoordinator` and
 * `AskUserCoordinator`. Guarantees zero leaked promises/timers via timeout auto-settle
 * and `AbortSignal` cleanup.
 */
export class DeferredRequestCoordinator<TSnapshot, TOutcome, TEvent> {
  private readonly cfg: DeferredRequestCoordinatorConfig<TSnapshot, TOutcome, TEvent>;
  private readonly pending = new Map<string, PendingDeferredEntry<TSnapshot, TOutcome>>();
  private readonly listeners = new Set<(event: TEvent) => void>();

  constructor(cfg: DeferredRequestCoordinatorConfig<TSnapshot, TOutcome, TEvent>) {
    this.cfg = cfg;
  }

  subscribe(listener: (event: TEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listPending(): TSnapshot[] {
    return [...this.pending.values()].map((entry) => entry.snapshot);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  request(
    buildSnapshot: (meta: { id: string; createdAt: number; expiresAt: number }) => TSnapshot,
    signal: AbortSignal
  ): Promise<DeferredSettleResult<TOutcome>> {
    if (signal.aborted) {
      return Promise.resolve({ outcome: this.cfg.onAbortOutcome(), reason: "abort" });
    }

    const id = `${this.cfg.idPrefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const createdAt = Date.now();
    const expiresAt = createdAt + this.cfg.timeoutMs;
    const snapshot = buildSnapshot({ id, createdAt, expiresAt });

    return new Promise<DeferredSettleResult<TOutcome>>((resolvePromise) => {
      const settle = (outcome: TOutcome, reason: DeferredSettleReason = "user"): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort();
        this.emit(this.cfg.buildResolvedEvent(id, outcome, reason));
        resolvePromise({ outcome, reason });
      };

      const timer = setTimeout(() => {
        settle(this.cfg.onTimeoutOutcome(), "timeout");
      }, this.cfg.timeoutMs);
      timer.unref();

      const onAbort = (): void => {
        settle(this.cfg.onAbortOutcome(), "abort");
      };
      signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        snapshot,
        settle,
        timer,
        cleanupAbort: () => {
          signal.removeEventListener("abort", onAbort);
        },
      });

      this.emit(this.cfg.buildRequiredEvent(snapshot));
    });
  }

  resolve(id: string, outcome: TOutcome): boolean {
    const entry = this.pending.get(id);
    if (!entry) {
      return false;
    }
    entry.settle(outcome, "user");
    return true;
  }

  cancelAll(outcomeFactory: () => TOutcome): void {
    for (const id of [...this.pending.keys()]) {
      this.resolve(id, outcomeFactory());
    }
  }

  private emit(event: TEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}
