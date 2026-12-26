import type { LLMProvider, ReasoningEffort } from "@tau/ai";
import {
  DynamicExtensionManager,
  ExtensionRegistry,
  SessionCompactor,
  type AgentTool,
  type ExtensionCommandResult,
  type ExtensionErrorSource,
  type TauAgent,
  type ToolResultExternalizer,
} from "@tau/core";
import {
  createAskUserTool,
  createBashTool,
  createDefaultCommandExecutor,
  createJitiModuleLoader,
  createLoadSkillTool,
  createSubagentTool,
  createTodoWriteTool,
  createToolResultExternalizer,
  createWebSearchProvider,
  createWebTools,
  editTool,
  globTool,
  grepTool,
  McpManager,
  readTool,
  writeTool,
  type AskUserHandler,
  type CommandExecutor,
  type MCPServerConfig,
  type SandboxMode,
  type SkillRegistry,
  type TodoStore,
  type WebSearchProvider,
} from "@tau/agent";

export interface SurfaceModelBinding {
  readonly provider: LLMProvider;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort;
}

export interface SurfaceExtensionMcpOptions {
  readonly cwd: string;
  readonly skipExtensions?: boolean;
  readonly skipMcp?: boolean;
  readonly extraMcpServers?: readonly MCPServerConfig[];
  readonly onHookError?: (event: ExtensionErrorSource, err: unknown) => void;
  readonly onExtensionWarning?: (message: string, filePath?: string) => void;
  readonly onExtensionError?: (filePath: string, err: unknown) => void;
  readonly onMcpWarning?: (message: string) => void;
  readonly onMcpError?: (serverName: string, err: unknown) => void;
}

export interface SurfaceExtensionMcpBundle {
  readonly extensions: ExtensionRegistry;
  readonly extensionManager: DynamicExtensionManager | null;
  readonly mcpManager: McpManager | null;
  readonly dispose: () => Promise<void>;
}

/**
 * Bootstraps `ExtensionRegistry`, optional `DynamicExtensionManager` (with `jiti`), and
 * optional `McpManager` uniformly across interactive CLI, `-p` pipe, ACP, and HTTP Server.
 */
export async function createSurfaceExtensionsAndMcp(
  options: SurfaceExtensionMcpOptions
): Promise<SurfaceExtensionMcpBundle> {
  const extensions = new ExtensionRegistry({
    ...(options.onHookError ? { onHookError: options.onHookError } : {}),
    ...(options.onExtensionWarning
      ? { onWarning: (message) => options.onExtensionWarning?.(message) }
      : {}),
  });

  const extensionManager = options.skipExtensions
    ? null
    : new DynamicExtensionManager(options.cwd, extensions, {
        moduleLoader: createJitiModuleLoader(),
        ...(options.onExtensionWarning
          ? { onWarning: (filePath, message) => options.onExtensionWarning?.(message, filePath) }
          : {}),
        ...(options.onExtensionError ? { onError: options.onExtensionError } : {}),
      });

  const mcpManager = options.skipMcp
    ? null
    : new McpManager(extensions, {
        ...(options.onMcpWarning ? { onWarning: options.onMcpWarning } : {}),
        ...(options.onMcpError ? { onError: options.onMcpError } : {}),
      });

  if (extensionManager) {
    await extensionManager.loadAll();
  }
  if (mcpManager) {
    await mcpManager.loadFromConfig(options.cwd, options.extraMcpServers ?? []);
  }

  return {
    extensions,
    extensionManager,
    mcpManager,
    dispose: async () => {
      if (mcpManager) {
        await mcpManager.closeAll();
      }
      extensionManager?.unloadAll();
    },
  };
}

export interface StandardToolSetOptions {
  readonly cwd: string;
  readonly executor?: CommandExecutor;
  readonly sandboxMode?: SandboxMode;
  /** When true (headless container mode), tunes bash defaults/guidance for container workflows. */
  readonly containerMode?: boolean;
  /** Whether to attach web_fetch / web_search tools (default: true). */
  readonly includeWebTools?: boolean;
  readonly searchProvider?: WebSearchProvider | null;
  readonly exploreModel?: SurfaceModelBinding;
  readonly skillRegistry?: SkillRegistry;
  readonly todoStore?: TodoStore;
  readonly onAskUser?: AskUserHandler;
  readonly externalizer?: ToolResultExternalizer;
  readonly onWarning?: (message: string) => void;
}

/**
 * Assembles the canonical Tau built-in toolset shared by CLI, `-p` pipe, ACP, and WebUI Server.
 */
export function createStandardToolSet(options: StandardToolSetOptions): {
  readonly tools: AgentTool[];
  readonly executor: CommandExecutor;
} {
  const executor =
    options.executor ??
    createDefaultCommandExecutor({
      ...(options.sandboxMode ? { mode: options.sandboxMode } : {}),
      ...(options.onWarning ? { onFallbackWarning: options.onWarning } : {}),
    });

  const searchProvider =
    options.searchProvider !== undefined
      ? options.searchProvider
      : createWebSearchProvider({
          ...(options.onWarning ? { onWarning: options.onWarning } : {}),
        });

  const externalizer = options.externalizer ?? createToolResultExternalizer(options.cwd);

  const tools: AgentTool[] = [
    readTool,
    globTool,
    grepTool,
    writeTool,
    editTool,
    createBashTool({
      executor,
      ...(options.containerMode ? { containerMode: true } : {}),
    }),
  ];

  if (options.todoStore) {
    tools.push(createTodoWriteTool({ store: options.todoStore }));
  }
  if (options.onAskUser) {
    tools.push(createAskUserTool({ onAsk: options.onAskUser }));
  }
  if (options.exploreModel) {
    tools.push(
      createSubagentTool({
        provider: options.exploreModel.provider,
        model: options.exploreModel.model,
        ...(options.exploreModel.reasoningEffort
          ? { reasoningEffort: options.exploreModel.reasoningEffort }
          : {}),
        readonlyTools: [readTool, globTool, grepTool],
        externalizer,
      })
    );
  }

  if (options.includeWebTools !== false) {
    tools.push(...createWebTools(searchProvider));
  }

  if (options.skillRegistry && options.skillRegistry.list().length > 0) {
    const registryRef = options.skillRegistry;
    tools.push(createLoadSkillTool(() => registryRef));
  }

  return { tools, executor };
}

export interface SurfaceCompactorOptions {
  readonly contextWindow?: number;
  readonly maxEstimatedTokens?: number;
}

/**
 * Builds a `SessionCompactor` from a resolved compact model binding.
 */
export function createSurfaceCompactor(
  compactModel: SurfaceModelBinding,
  options?: SurfaceCompactorOptions
): SessionCompactor {
  return new SessionCompactor({
    provider: compactModel.provider,
    model: compactModel.model,
    ...(compactModel.reasoningEffort ? { reasoningEffort: compactModel.reasoningEffort } : {}),
    ...(options?.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options?.maxEstimatedTokens !== undefined
      ? { maxEstimatedTokens: options.maxEstimatedTokens }
      : {}),
  });
}

/**
 * Parses a leading `/command [args]` line and executes a matching registered extension command.
 * Returns `null` if the input does not match a registered extension command.
 */
export async function tryExecuteExtensionCommand(
  agent: TauAgent,
  trimmedInput: string
): Promise<{ readonly name: string; readonly result: ExtensionCommandResult } | null> {
  if (!trimmedInput.startsWith("/")) {
    return null;
  }
  const registry = agent.getExtensions();
  if (!registry) {
    return null;
  }
  const spaceIdx = trimmedInput.indexOf(" ");
  const rawCmd = spaceIdx === -1 ? trimmedInput.slice(1) : trimmedInput.slice(1, spaceIdx);
  const cmdArgs = spaceIdx === -1 ? "" : trimmedInput.slice(spaceIdx + 1).trim();
  const extCmd = registry.getCommand(rawCmd);
  if (!extCmd) {
    return null;
  }
  const result = await registry.executeCommand(extCmd.name, cmdArgs, agent.getCommandContext());
  return { name: extCmd.name, result };
}
