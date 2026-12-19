export {
  classifyProviderError,
  getTauErrorCode,
  isTauError,
  TauError,
} from "@tau/ai";
export type { TauErrorCode, TauErrorOptions } from "@tau/ai";
export { getTauVersion, TAU_VERSION } from "./version.js";
export {
  defineTool,
  executeToolSafely,
  toJSONSchemaToolDef,
  zodToJsonSchema,
} from "./core/tool.js";
export type { AgentTool, ToolContext, ToolResult } from "./core/tool.js";
export { AgentControlQueue } from "./core/queue.js";
export { canonicalizeToolArgs, DoomLoopDetector } from "./core/doom-loop.js";
export type {
  DoomLoopConfig,
  DoomLoopDecision,
  DoomLoopObservation,
} from "./core/doom-loop.js";
export { TauAgent } from "./core/agent-loop.js";
export type { AgentLoopConfig, AgentModelState, SwitchModelOptions } from "./core/agent-loop.js";
export type {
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
} from "./core/decisions.js";
export type { AgentEvent, AgentPrompt, AgentRuntime } from "./core/types.js";
export {
  analyzeBashAst,
  analyzeBashAstWithParser,
  backupBeforeWrite,
  DefaultSecurityPolicy,
  deriveBashGrantKey,
  FORBIDDEN_BASH_RULES,
  getProtectedPathReason,
  isPrivateIpAddress,
  isStrictReadOnlyBashCommand,
  listBackups,
  matchForbiddenBashCommand,
  normalizeApprovalOutcome,
  resolveSafePath,
  restoreBackup,
  SessionGrantStore,
  validatePublicHttpUrl,
  validatePublicHttpUrlWithDns,
  warmupBashAstParser,
} from "./security/index.js";
export type {
  ApprovalHandler,
  ApprovalOutcome,
  ApprovalRequest,
  BackupRecord,
  BackupSummary,
  BashAstAnalysis,
  BashAstParserAdapter,
  DefaultSecurityPolicyOptions,
  DnsLookupEntry,
  DnsLookupFn,
  ExecutionMode,
  ForbiddenCommandRule,
  ParsedBashCommand,
  PathAccessMode,
  PolicyDecision,
  PolicyEvaluationContext,
  RestoreBackupResult,
  RiskLevel,
  SafePathOptions,
  SecurityGuardConfig,
  SecurityPolicy,
  SessionGrantReaderWriter,
} from "./security/index.js";
export { JsonlSessionStore } from "./session/jsonl-store.js";
export type { JsonlSessionStoreOptions } from "./session/jsonl-store.js";
export {
  AttachmentStore,
  detectImageMimeType,
  isValidAttachmentId,
  MAX_IMAGE_BYTES,
  mimeTypeFromAttachmentId,
  stripImageData,
  stripImageDataFromMessages,
} from "./session/attachments.js";
export type { AttachmentStoreOptions } from "./session/attachments.js";
export {
  appendProjectMemory,
  composeSystemPrompt,
  composeSystemPromptWithSections,
  discoverProjectInstructions,
  loadProjectContext,
  parseSystemPromptSections,
  readProjectMemory,
} from "./session/memory.js";
export type {
  DiscoverInstructionsOptions,
  ProjectContextBundle,
  SystemPromptSections,
} from "./session/memory.js";
export {
  estimateMessagesTokens,
  estimateTextTokens,
  estimateToolsTokens,
  SessionCompactor,
} from "./session/compactor.js";
export type { CompactorOptions } from "./session/compactor.js";
export {
  extractExistingExternalizedPath,
  sliceCodePointsHead,
  sliceCodePointsTail,
  ToolResultPruner,
} from "./session/pruner.js";
export type {
  PruneProjectionResult,
  PrunerStats,
  ToolResultExternalizer,
  ToolResultPrunerOptions,
} from "./session/pruner.js";
export {
  formatContextBudgetReport,
  inspectContextBudget,
} from "./session/context-budget.js";
export type {
  CacheTrendPoint,
  ContextBudgetReport,
  ContextBudgetSection,
  ContextBudgetSectionKey,
  InspectContextBudgetParams,
} from "./session/context-budget.js";
export type { SessionEntry } from "./session/types.js";
export type { SessionStore } from "./session/store.js";
export { ExtensionRegistry, RESERVED_BUILTIN_COMMANDS } from "./extensions/registry.js";
export type {
  CollectedContextContributions,
  ExtensionRegistryOptions,
} from "./extensions/registry.js";
export {
  discoverExtensionFiles,
  DynamicExtensionManager,
  loadExtensionsFromDir,
} from "./extensions/loader.js";
export type {
  DynamicExtensionLoaderOptions,
  ExtensionModuleLoader,
  LoadedExtensionHandle,
} from "./extensions/loader.js";
export {
  createApprovalExtension,
  DEFAULT_DANGEROUS_BASH_PATTERNS,
  matchDangerousCommand,
} from "./extensions/builtin/approval.js";
export type { ApprovalExtensionOptions, DangerousPattern } from "./extensions/builtin/approval.js";
export type {
  ContextProviderPlacement,
  ExtensionAPI,
  ExtensionCleanup,
  ExtensionCommand,
  ExtensionCommandContext,
  ExtensionCommandResult,
  ExtensionContextProvider,
  ExtensionContextProviderInput,
  ExtensionErrorSource,
  ExtensionEventMap,
  HookHandler,
  TauExtension,
} from "./extensions/types.js";
export {
  createReplayProviderFromFile,
  exportSessionTimeline,
  formatSessionTimeline,
  loadSessionTimeline,
  readTraceFile,
  ReplayProvider,
  SessionTracer,
} from "./observability/index.js";
export type {
  ReplayTimelineStep,
  SessionStats,
  SessionTracerOptions,
  ToolBreakdownStats,
  ToolMetrics,
  TraceRecord,
  TurnMetrics,
  TurnStopReason,
} from "./observability/index.js";
