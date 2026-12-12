import type { AgentTool } from "@tau/core";
import { bashTool, createBashTool } from "./bash.js";
import { editTool } from "./edit.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { readTool } from "./read.js";
import { writeTool } from "./write.js";

export {
  AskUserCoordinator,
  createAskUserTool,
  type AskUserCoordinatorOptions,
  type AskUserHandler,
  type AskUserRequest,
  type AskUserResponse,
  type AskUserStreamEvent,
  type AskUserToolOptions,
  type PendingAskSnapshot,
} from "./ask-user.js";
export { bashTool, createBashTool, type BashToolOptions } from "./bash.js";
export { editTool } from "./edit.js";
export { GitIgnoreFilter } from "./gitignore.js";
export { compileGlobRegExp, globTool } from "./glob.js";
export { createGrepTool, grepTool, type GrepToolOptions } from "./grep.js";
export {
  extractHtmlToMarkdown,
  fetchWebPageLocally,
  LocalWebFetchHttpError,
  WebFetchSsrfError,
  type LocalWebFetchOptions,
  type LocalWebFetchResult,
} from "./local-web-fetch.js";
export {
  createToolResultExternalizer,
  DEFAULT_MAX_INLINE_BYTES,
  externalizeLargeOutput,
  type ExternalizedOutputResult,
  type ExternalizeOutputOptions,
} from "./output-store.js";
export {
  buildDockerRunArgs,
  buildSeatbeltProfile,
  createDefaultCommandExecutor,
  DockerExecutor,
  LocalExecutor,
  probeDockerAvailable,
  probeSeatbeltAvailable,
  SeatbeltExecutor,
  type CommandExecutor,
  type DockerExecutorOptions,
  type ExecRequest,
  type ExecResponse,
  type ExecutorFactoryOptions,
  type SandboxMode,
  type SeatbeltExecutorOptions,
  type SeatbeltProbeResult,
} from "./executor.js";
export {
  getProtectedPathReason,
  resolveSafePath,
  type PathAccessMode,
  type SafePathOptions,
} from "./path-guard.js";
export { readTool } from "./read.js";
export { createLoadSkillTool } from "./skill.js";
export { createSubagentTool, type SubagentToolOptions } from "./subagent.js";
export {
  createTodoWriteTool,
  formatTodoChecklist,
  TodoStore,
  type TodoItem,
  type TodoStatus,
  type TodoWriteToolOptions,
} from "./todo.js";
export {
  createWebFetchTool,
  createWebTools,
  parseWebFetchMode,
  wrapUntrustedWebContent,
  type CreateWebFetchToolOptions,
  type CreateWebToolsOptions,
  type WebFetchMode,
} from "./web-search.js";
export {
  createWebSearchProvider,
  DeepSeekSearchProvider,
  OllamaSearchProvider,
  type CreateWebSearchProviderOptions,
  type HttpSearchProviderOptions,
  type WebFetchOptions,
  type WebFetchResponse,
  type WebSearchOptions,
  type WebSearchProvider,
  type WebSearchProviderMode,
  type WebSearchProviderName,
  type WebSearchResponse,
  type WebSearchResultItem,
} from "./web-search-provider.js";
export { writeTool } from "./write.js";

/** Pi-style minimal 4-tool coding suite */
export const builtinTools: AgentTool[] = [readTool, writeTool, editTool, bashTool];

/** Pure read-only retrieval tool suite (safe for L0 auto-allow and isolated subagents) */
export const readonlyRetrievalTools: AgentTool[] = [readTool, globTool, grepTool];
