export { createCliProgram } from "./bin.js";
export type { CliCommandHandlers, EvalCommandOptions } from "./bin.js";
export { resolveTauRepoRoot, resolveWebDistDir } from "./runtime-paths.js";
export { AcpStdioServer, createAcpServer, runAcpStdioServer } from "./surfaces/acp.js";
export type {
  AcpServerOptions,
  AcpSessionFactoryParams,
  AcpSessionHandle,
} from "./surfaces/acp.js";
export { formatCliUnifiedDiff, renderStartupBanner, supportsColor } from "./surfaces/banner.js";
export type { StartupBannerOptions } from "./surfaces/banner.js";
export { runInteractiveCli } from "./surfaces/cli.js";
export type { InteractiveCliOptions } from "./surfaces/cli.js";
export { SessionEventBus } from "./surfaces/event-bus.js";
export type {
  LiveActivitySnapshot,
  LiveToolActivity,
  SessionEventListener,
  SessionSnapshot,
  SessionSseEnvelope,
  SessionUpdatePayload,
} from "./surfaces/event-bus.js";
export { composePipePrompt, readPipedStdin, runPipePrompt } from "./surfaces/pipe.js";
export type {
  PipeDeniedApprovalRecord,
  PipeOutputFormat,
  PipeRunOptions,
  PipeRunResult,
  PipeToolCallRecord,
} from "./surfaces/pipe.js";
export {
  createTauApp,
  createTauRequestHandler,
  createTauServer,
  startTauHttpServer,
} from "./surfaces/server.js";
export type { StartTauHttpServerOptions, TauServerOptions } from "./surfaces/server.js";
