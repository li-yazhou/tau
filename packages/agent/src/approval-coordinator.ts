import {
  normalizeApprovalOutcome,
  TauError,
  type AgentEvent,
  type ApprovalHandler,
  type ApprovalOutcome,
  type ApprovalRequest,
} from "@tau/core";
import { DeferredRequestCoordinator } from "./deferred-coordinator.js";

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

/**
 * Coordinates asynchronous Human-in-the-Loop (HITL) approvals for headless/SSE surfaces.
 * - Suspends tool execution via a Deferred Promise when TauAgent requests approval.
 * - Emits `approval_required` / `approval_resolved` events to active SSE listeners.
 * - Guarantees zero leaked Promises/Map entries via timeout auto-deny and AbortSignal cleanup.
 */
export class ApprovalCoordinator {
  private readonly timeoutMs: number;
  private readonly coordinator: DeferredRequestCoordinator<
    PendingApprovalSnapshot,
    ApprovalOutcome,
    ApprovalStreamEvent
  >;

  constructor(options: ApprovalCoordinatorOptions = {}) {
    this.timeoutMs =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_APPROVAL_TIMEOUT_MS;
    this.coordinator = new DeferredRequestCoordinator<
      PendingApprovalSnapshot,
      ApprovalOutcome,
      ApprovalStreamEvent
    >({
      idPrefix: "appr",
      timeoutMs: this.timeoutMs,
      onTimeoutOutcome: () => "deny",
      onAbortOutcome: () => "deny",
      buildRequiredEvent: (snapshot) => ({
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
      }),
      buildResolvedEvent: (approvalId, outcome) => ({
        type: "approval_resolved",
        approvalId,
        approved: outcome !== "deny",
        outcome,
      }),
    });
  }

  subscribe(listener: (event: ApprovalStreamEvent) => void): () => void {
    return this.coordinator.subscribe(listener);
  }

  listPending(): PendingApprovalSnapshot[] {
    return this.coordinator.listPending();
  }

  get pendingCount(): number {
    return this.coordinator.pendingCount;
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

  private requestApprovalInternal(req: ApprovalRequest, signal: AbortSignal) {
    return this.coordinator.request(
      ({ id, createdAt, expiresAt }) => ({
        approvalId: id,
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
      }),
      signal
    );
  }

  resolve(approvalId: string, decision: boolean | ApprovalOutcome): boolean {
    return this.coordinator.resolve(approvalId, normalizeApprovalOutcome(decision));
  }

  cancelAll(): void {
    this.coordinator.cancelAll(() => "deny");
  }
}
