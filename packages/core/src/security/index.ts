export {
  backupBeforeWrite,
  listBackups,
  restoreBackup,
  type BackupRecord,
  type BackupSummary,
  type RestoreBackupResult,
} from "./backup.js";
export {
  analyzeBashAst,
  analyzeBashAstWithParser,
  warmupBashAstParser,
  type BashAstAnalysis,
  type BashAstParserAdapter,
  type ParsedBashCommand,
} from "./bash-ast.js";
export { SessionGrantStore } from "./grants.js";
export {
  getProtectedPathReason,
  resolveSafePath,
  type PathAccessMode,
  type SafePathOptions,
} from "./path-guard.js";
export {
  isPrivateIpAddress,
  validatePublicHttpUrl,
  validatePublicHttpUrlWithDns,
  type DnsLookupEntry,
  type DnsLookupFn,
} from "./url-guard.js";
export {
  DefaultSecurityPolicy,
  deriveBashGrantKey,
  FORBIDDEN_BASH_RULES,
  isStrictReadOnlyBashCommand,
  matchForbiddenBashCommand,
  type DefaultSecurityPolicyOptions,
  type ForbiddenCommandRule,
} from "./policy.js";
export {
  normalizeApprovalOutcome,
  type ApprovalHandler,
  type ApprovalOutcome,
  type ApprovalRequest,
  type ExecutionMode,
  type PolicyDecision,
  type PolicyEvaluationContext,
  type RiskLevel,
  type SecurityGuardConfig,
  type SecurityPolicy,
  type SessionGrantReaderWriter,
} from "./types.js";
