export { backupBeforeWrite, type BackupRecord } from "./backup.js";
export {
  getProtectedPathReason,
  resolveSafePath,
  type PathAccessMode,
  type SafePathOptions,
} from "./path-guard.js";
export {
  DefaultSecurityPolicy,
  FORBIDDEN_BASH_RULES,
  isStrictReadOnlyBashCommand,
  matchForbiddenBashCommand,
  type ForbiddenCommandRule,
} from "./policy.js";
export type {
  ApprovalHandler,
  ApprovalRequest,
  PolicyDecision,
  PolicyEvaluationContext,
  RiskLevel,
  SecurityGuardConfig,
  SecurityPolicy,
} from "./types.js";
