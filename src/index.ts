export { getTauVersion, TAU_VERSION } from "./version.js";
export type {
  ContentBlock,
  JSONSchemaToolDef,
  LLMStreamEvent,
  Message,
  TokenUsage,
} from "./ai/types.js";
export type { LLMProvider, LLMStreamParams } from "./ai/provider.js";
export { isDefaultRetryableError, RetryingProvider } from "./ai/retry.js";
export type { RetryAttemptInfo, RetryPolicy } from "./ai/retry.js";
export { OpenAIProvider, toOpenAIMessages } from "./ai/adapters/openai.js";
export type { OpenAIAdapterOptions } from "./ai/adapters/openai.js";
export { parseSSEStream } from "./ai/adapters/sse.js";
export type { SSEEvent } from "./ai/adapters/sse.js";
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
export type { AgentLoopConfig } from "./core/agent-loop.js";
export type { AgentEvent, AgentRuntime } from "./core/types.js";
export {
  bashTool,
  buildDockerRunArgs,
  buildSeatbeltProfile,
  builtinTools,
  compileGlobRegExp,
  createBashTool,
  createDefaultCommandExecutor,
  createGrepTool,
  createLoadSkillTool,
  createSubagentTool,
  createWebSearchProvider,
  createWebTools,
  DEFAULT_MAX_INLINE_BYTES,
  DeepSeekSearchProvider,
  DockerExecutor,
  editTool,
  externalizeLargeOutput,
  getProtectedPathReason,
  globTool,
  grepTool,
  LocalExecutor,
  OllamaSearchProvider,
  probeDockerAvailable,
  probeSeatbeltAvailable,
  readonlyRetrievalTools,
  readTool,
  resolveSafePath,
  SeatbeltExecutor,
  wrapUntrustedWebContent,
  writeTool,
} from "./tools/index.js";
export type {
  BashToolOptions,
  CommandExecutor,
  CreateWebSearchProviderOptions,
  DockerExecutorOptions,
  ExecRequest,
  ExecResponse,
  ExecutorFactoryOptions,
  ExternalizedOutputResult,
  ExternalizeOutputOptions,
  GrepToolOptions,
  HttpSearchProviderOptions,
  PathAccessMode,
  SafePathOptions,
  SandboxMode,
  SeatbeltExecutorOptions,
  SeatbeltProbeResult,
  SubagentToolOptions,
  WebFetchOptions,
  WebFetchResponse,
  WebSearchOptions,
  WebSearchProvider,
  WebSearchProviderMode,
  WebSearchProviderName,
  WebSearchResponse,
  WebSearchResultItem,
} from "./tools/index.js";
export {
  backupBeforeWrite,
  DefaultSecurityPolicy,
  deriveBashGrantKey,
  FORBIDDEN_BASH_RULES,
  isStrictReadOnlyBashCommand,
  matchForbiddenBashCommand,
  normalizeApprovalOutcome,
  SessionGrantStore,
  validatePublicHttpUrl,
} from "./security/index.js";
export type {
  ApprovalHandler,
  ApprovalOutcome,
  ApprovalRequest,
  BackupRecord,
  ForbiddenCommandRule,
  PolicyDecision,
  PolicyEvaluationContext,
  RiskLevel,
  SecurityGuardConfig,
  SecurityPolicy,
  SessionGrantReaderWriter,
} from "./security/index.js";
export { JsonlSessionStore } from "./session/jsonl-store.js";
export {
  appendProjectMemory,
  composeSystemPrompt,
  discoverProjectInstructions,
  loadProjectContext,
  readProjectMemory,
} from "./session/memory.js";
export type {
  DiscoverInstructionsOptions,
  ProjectContextBundle,
} from "./session/memory.js";
export { estimateMessagesTokens, SessionCompactor } from "./session/compactor.js";
export type { CompactorOptions } from "./session/compactor.js";
export type { SessionEntry } from "./session/types.js";
export type { SessionStore } from "./session/store.js";
export { discoverSkills, parseSkillFrontmatter } from "./skills/index.js";
export type {
  DiscoverSkillsOptions,
  LoadedSkill,
  ParsedSkillDocument,
  SkillMetadata,
  SkillRegistry,
} from "./skills/index.js";
export { ExtensionRegistry } from "./extensions/registry.js";
export type { ExtensionRegistryOptions } from "./extensions/registry.js";
export {
  discoverExtensionFiles,
  DynamicExtensionManager,
  loadExtensionsFromDir,
} from "./extensions/loader.js";
export type {
  DynamicExtensionLoaderOptions,
  LoadedExtensionHandle,
} from "./extensions/loader.js";
export {
  createApprovalExtension,
  DEFAULT_DANGEROUS_BASH_PATTERNS,
  matchDangerousCommand,
} from "./extensions/builtin/approval.js";
export type { ApprovalExtensionOptions, DangerousPattern } from "./extensions/builtin/approval.js";
export type {
  ExtensionAPI,
  ExtensionCleanup,
  ExtensionEventMap,
  HookHandler,
  TauExtension,
} from "./extensions/types.js";
export {
  createMcpBridgeTool,
  createMcpExtension,
  formatMcpCallResult,
  formatMcpToolName,
  loadMcpConfig,
  McpManager,
  mergeMcpConfigs,
  parseAcpMcpServers,
  sanitizeMcpSegment,
  StdioMcpClient,
} from "./mcp/index.js";
export type {
  ConnectedMcpServer,
  JsonRpcErrorObject,
  JsonRpcId,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  MCPCallToolResult,
  MCPConfigFile,
  MCPConfigFileEntry,
  MCPContentBlock,
  MCPInitializeResult,
  McpManagerOptions,
  MCPServerConfig,
  MCPServerInfo,
  MCPToolDef,
  StdioMcpClientOptions,
} from "./mcp/index.js";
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
export { AcpStdioServer, createAcpServer } from "./surfaces/acp.js";
export type { AcpServerOptions, AcpSessionFactoryParams } from "./surfaces/acp.js";
export { ApprovalCoordinator } from "./surfaces/approval-coordinator.js";
export type {
  ApprovalCoordinatorOptions,
  ApprovalStreamEvent,
  PendingApprovalSnapshot,
} from "./surfaces/approval-coordinator.js";
export { isValidSessionId, SessionManager } from "./surfaces/session-manager.js";
export type {
  ManagedSession,
  SessionFactoryParams,
  SessionManagerOptions,
  SessionSummary,
} from "./surfaces/session-manager.js";
export { createTauRequestHandler, createTauServer } from "./surfaces/server.js";
export type { TauServerOptions } from "./surfaces/server.js";
