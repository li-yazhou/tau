export type RiskLevel = "read" | "write" | "exec" | "forbidden";

export interface ApprovalRequest {
  readonly toolName: string;
  readonly riskLevel: Exclude<RiskLevel, "read" | "forbidden">;
  /** Concise one-line summary shown to the user, e.g. `edit src/core/agent-loop.ts` */
  readonly summary: string;
  /** Full command or structured diff/content preview */
  readonly details: string;
  readonly reason: string;
  readonly targetPath?: string;
  readonly command?: string;
}

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal: AbortSignal
) => Promise<boolean> | boolean;

export type PolicyDecision =
  | { readonly action: "allow"; readonly riskLevel: "read" }
  | { readonly action: "ask"; readonly request: ApprovalRequest }
  | { readonly action: "deny"; readonly reason: string };

export interface PolicyEvaluationContext {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly cwd: string;
  readonly toolReadOnly?: boolean;
}

export interface SecurityPolicy {
  evaluate(ctx: PolicyEvaluationContext): PolicyDecision;
}

export interface SecurityGuardConfig {
  /** Security policy engine (defaults to DefaultSecurityPolicy) */
  policy?: SecurityPolicy;
  /** Surface-provided approval callback. When omitted, Fail-Closed denies all L1/L2 actions. */
  onApproval?: ApprovalHandler;
}
