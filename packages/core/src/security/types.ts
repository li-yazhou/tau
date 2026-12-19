export type RiskLevel = "read" | "write" | "exec" | "forbidden";

/**
 * Execution mode enforced at the kernel security policy layer:
 * - `code`: normal read/write/exec with Fail-Closed L1/L2 approvals
 * - `plan`: read-only planning mode; L1/L2 mutations & outbound tools are blocked
 */
export type ExecutionMode = "code" | "plan";

/**
 * Structured approval outcome aligned with ACP `session/request_permission` semantics:
 * - `allow_once`: approve only this single tool call
 * - `allow_session`: approve and remember `request.grantKey` in-memory for the current session
 * - `deny`: reject execution
 */
export type ApprovalOutcome = "allow_once" | "allow_session" | "deny";

export interface ApprovalRequest {
  readonly toolName: string;
  readonly riskLevel: Exclude<RiskLevel, "read" | "forbidden">;
  /** Concise one-line summary shown to the user, e.g. `edit src/core/agent-loop.ts` */
  readonly summary: string;
  /** Full command or structured diff/content preview */
  readonly details: string;
  readonly reason: string;
  /**
   * Optional scoped session grant key (e.g. `workspace:write`, `bash:pnpm test`).
   * Omitted for compound/redirected shell commands that must only be approved once.
   */
  readonly grantKey?: string;
  readonly targetPath?: string;
  readonly command?: string;
  /** Optional concise unified diff for write/edit approval previews (shared across CLI/ACP/WebUI) */
  readonly diff?: string;
}

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal: AbortSignal
) => Promise<boolean | ApprovalOutcome> | boolean | ApprovalOutcome;

export type PolicyDecision =
  | { readonly action: "allow"; readonly riskLevel: "read" }
  | { readonly action: "ask"; readonly request: ApprovalRequest }
  | { readonly action: "deny"; readonly reason: string };

export interface PolicyEvaluationContext {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly cwd: string;
  readonly toolReadOnly?: boolean;
  /** Execution mode (defaults to `"code"` when omitted). */
  readonly mode?: ExecutionMode;
  /** Skip disk read & unified-diff computation (e.g. when `workspace:write` is already granted or in Plan Mode). */
  readonly skipDiffPreview?: boolean;
}

export interface SecurityPolicy {
  evaluate(ctx: PolicyEvaluationContext): PolicyDecision | Promise<PolicyDecision>;
}

export interface SessionGrantReaderWriter {
  has(key: string): boolean;
  grant(key: string): void;
  revoke(key: string): boolean;
  list(): readonly string[];
  clear(): void;
  readonly size: number;
}

export interface SecurityGuardConfig {
  /** Security policy engine (defaults to DefaultSecurityPolicy) */
  policy?: SecurityPolicy;
  /** Surface-provided approval callback. When omitted, Fail-Closed denies all L1/L2 actions. */
  onApproval?: ApprovalHandler;
  /** Optional shared in-memory session grant store (defaults to a fresh per-agent SessionGrantStore) */
  grants?: SessionGrantReaderWriter;
}

export function normalizeApprovalOutcome(result: boolean | ApprovalOutcome): ApprovalOutcome {
  if (result === true) return "allow_once";
  if (result === false) return "deny";
  return result;
}
