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
  type BashForbiddenCategory,
  type BashForbiddenViolation,
  type ParsedBashCommand,
} from "./bash-ast.js";
export { SessionGrantStore } from "./grants.js";
export {
  getProtectedPathReason,
  resolveDefaultPathAccess,
  resolveSafePath,
  type PathAccessMode,
  type PathAccessPolicy,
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
  FORBIDDEN_BASH_RULES,
  matchForbiddenBashCommand,
  type DefaultSecurityPolicyOptions,
  type ForbiddenCommandRule,
  type SecurityEnvironmentProfile,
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
