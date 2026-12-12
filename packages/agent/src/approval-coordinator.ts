import { randomUUID } from "node:crypto";
import {
  normalizeApprovalOutcome,
  TauError,
  type AgentEvent,
  type ApprovalHandler,
  type ApprovalOutcome,
  type ApprovalRequest,
} from "@tau/core";

const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;

export type ApprovalStreamEvent = Extract<
  AgentEvent,
  { type: "approval_required" } | { type: "approval_resolved" }
>;

export interface PendingApprovalSnapshot {
  readonly approvalId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly toolName: string;
  readonly riskLevel: "write" | "exec";
  readonly summary: string;
  readonly reason: string;
  readonly details: string;
  readonly grantKey?: string;
  readonly command?: string;
  readonly targetPath?: string;
  readonly diff?: string;
}

export interface ApprovalCoordinatorOptions {
  /** Auto-deny timeout in ms if no human decision arrives (default: 60000) */
  readonly timeoutMs?: number;
}

interface PendingEntry {
  readonly snapshot: PendingApprovalSnapshot;
  readonly resolve: (outcome: ApprovalOutcome, reason?: "user" | "timeout" | "abort") => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort: () => void;
}

/**
 * Coordinates asynchronous Human-in-the-Loop (HITL) approvals for headless/SSE surfaces.
 * - Suspends tool execution via a Deferred Promise when TauAgent requests approval.
 * - Emits `approval_required` / `approval_resolved` events to active SSE listeners.
 * - Guarantees zero leaked Promises/Map entries via timeout auto-deny and AbortSignal cleanup.
 */
export class ApprovalCoordinator {
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<(event: ApprovalStreamEvent) => void>();

  constructor(options: ApprovalCoordinatorOptions = {}) {
    this.timeoutMs =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_APPROVAL_TIMEOUT_MS;
  }

  subscribe(listener: (event: ApprovalStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listPending(): PendingApprovalSnapshot[] {
    return [...this.pending.values()].map((entry) => entry.snapshot);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  createApprovalHandler(): ApprovalHandler {
    return async (req, signal) => {
      const { outcome, reason } = await this.requestApprovalInternal(req, signal);
      if (reason === "timeout") {
        throw new TauError(
          "APPROVAL_TIMEOUT",
          `Approval request "${req.summary}" timed out after ${this.timeoutMs}ms`,
          { details: { toolName: req.toolName, timeoutMs: this.timeoutMs } }
        );
      }
      return outcome;
    };
  }

  requestApproval(req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalOutcome> {
    return this.requestApprovalInternal(req, signal).then((res) => res.outcome);
  }

  private requestApprovalInternal(
    req: ApprovalRequest,
    signal: AbortSignal
  ): Promise<{ readonly outcome: ApprovalOutcome; readonly reason: "user" | "timeout" | "abort" }> {
    if (signal.aborted) {
      return Promise.resolve({ outcome: "deny", reason: "abort" });
    }

    const approvalId = `appr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const createdAt = Date.now();
    const expiresAt = createdAt + this.timeoutMs;
    const snapshot: PendingApprovalSnapshot = {
      approvalId,
      createdAt,
      expiresAt,
      toolName: req.toolName,
      riskLevel: req.riskLevel,
      summary: req.summary,
      reason: req.reason,
      details: req.details,
      ...(req.grantKey ? { grantKey: req.grantKey } : {}),
      ...(req.command ? { command: req.command } : {}),
      ...(req.targetPath ? { targetPath: req.targetPath } : {}),
      ...(req.diff ? { diff: req.diff } : {}),
    };

    return new Promise<{
      readonly outcome: ApprovalOutcome;
      readonly reason: "user" | "timeout" | "abort";
    }>((resolvePromise) => {
      const settle = (
        outcome: ApprovalOutcome,
        reason: "user" | "timeout" | "abort" = "user"
      ): void => {
        const entry = this.pending.get(approvalId);
        if (!entry) return;
        this.pending.delete(approvalId);
        clearTimeout(entry.timer);
        entry.cleanupAbort();
        this.emit({
          type: "approval_resolved",
          approvalId,
          approved: outcome !== "deny",
          outcome,
        });
        resolvePromise({ outcome, reason });
      };

      const timer = setTimeout(() => {
        settle("deny", "timeout");
      }, this.timeoutMs);
      timer.unref();

      const onAbort = (): void => {
        settle("deny", "abort");
      };
      signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(approvalId, {
        snapshot,
        resolve: settle,
        timer,
        cleanupAbort: () => {
          signal.removeEventListener("abort", onAbort);
        },
      });

      this.emit({
        type: "approval_required",
        approvalId: snapshot.approvalId,
        toolName: snapshot.toolName,
        riskLevel: snapshot.riskLevel,
        summary: snapshot.summary,
        reason: snapshot.reason,
        details: snapshot.details,
        ...(snapshot.grantKey ? { grantKey: snapshot.grantKey } : {}),
        ...(snapshot.command ? { command: snapshot.command } : {}),
        ...(snapshot.targetPath ? { targetPath: snapshot.targetPath } : {}),
        ...(snapshot.diff ? { diff: snapshot.diff } : {}),
        expiresAt: snapshot.expiresAt,
      });
    });
  }

  resolve(approvalId: string, decision: boolean | ApprovalOutcome): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry) {
      return false;
    }
    const outcome = normalizeApprovalOutcome(decision);
    entry.resolve(outcome);
    return true;
  }

  cancelAll(): void {
    const ids = [...this.pending.keys()];
    for (const id of ids) {
      this.resolve(id, "deny");
    }
  }

  private emit(event: ApprovalStreamEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}
