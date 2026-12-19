import type { AgentTool, ToolResult } from "../core/tool.js";
import type {
  ExtensionAPI,
  ExtensionCommand,
  ExtensionCommandContext,
  ExtensionCommandResult,
  ExtensionContextProvider,
  ExtensionContextProviderInput,
  ExtensionErrorSource,
  ExtensionEventMap,
  HookHandler,
  TauExtension,
} from "./types.js";

type HandlerBuckets = {
  [K in keyof ExtensionEventMap]: Array<HookHandler<K>>;
};

export const RESERVED_BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  "help",
  "plan",
  "code",
  "mode",
  "model",
  "compact",
  "undo",
  "backups",
  "grants",
  "context",
  "stats",
  "reload",
  "mcp",
  "todos",
  "tree",
  "checkout",
  "memory",
  "skills",
  "exit",
  "quit",
]);

const VALID_COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

function normalizeCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/, "").toLowerCase();
}

export interface ExtensionRegistryOptions {
  /** Called when an extension hook, context provider, or command throws */
  onHookError?: (event: ExtensionErrorSource, error: unknown) => void;
  /** Called when an extension registration is rejected or shadowed (e.g. reserved built-in command) */
  onWarning?: (message: string) => void;
  /** Override built-in command names protected against extension hijacking */
  reservedCommands?: ReadonlySet<string>;
}

export interface CollectedContextContributions {
  readonly systemChunks: readonly string[];
  readonly ephemeralChunks: readonly string[];
}

export class ExtensionRegistry implements ExtensionAPI {
  private readonly handlers: HandlerBuckets = {
    before_llm_call: [],
    before_tool_call: [],
    after_tool_result: [],
  };
  private readonly registeredTools: AgentTool[] = [];
  private readonly registeredCommands: ExtensionCommand[] = [];
  private readonly registeredContextProviders: ExtensionContextProvider[] = [];
  private readonly reservedCommands: ReadonlySet<string>;
  private readonly onHookError?: (event: ExtensionErrorSource, error: unknown) => void;
  private readonly onWarning?: (message: string) => void;

  constructor(options?: ExtensionRegistryOptions) {
    this.reservedCommands = options?.reservedCommands ?? RESERVED_BUILTIN_COMMANDS;
    if (options?.onHookError) {
      this.onHookError = options.onHookError;
    }
    if (options?.onWarning) {
      this.onWarning = options.onWarning;
    }
  }

  on<K extends keyof ExtensionEventMap>(event: K, handler: HookHandler<K>): () => void {
    const bucket = this.handlers[event] as Array<HookHandler<K>>;
    bucket.push(handler);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const idx = bucket.lastIndexOf(handler);
      if (idx !== -1) {
        bucket.splice(idx, 1);
      }
    };
  }

  registerTool(tool: AgentTool): void {
    this.registeredTools.push(tool);
  }

  unregisterTool(tool: AgentTool): boolean {
    const idx = this.registeredTools.lastIndexOf(tool);
    if (idx === -1) {
      return false;
    }
    this.registeredTools.splice(idx, 1);
    return true;
  }

  getRegisteredTools(): readonly AgentTool[] {
    return this.registeredTools;
  }

  registerCommand(command: ExtensionCommand): () => void {
    const normalized = normalizeCommandName(command.name);
    if (!VALID_COMMAND_NAME_RE.test(normalized)) {
      this.onWarning?.(
        `Ignored extension command "${command.name}": name must match /^[a-z0-9][a-z0-9_-]*$/`
      );
      return () => {};
    }
    if (this.reservedCommands.has(normalized)) {
      this.onWarning?.(
        `Ignored extension command "/${normalized}": built-in core commands cannot be overridden.`
      );
      return () => {};
    }

    const entry: ExtensionCommand = {
      ...command,
      name: normalized,
    };
    this.registeredCommands.push(entry);

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const idx = this.registeredCommands.lastIndexOf(entry);
      if (idx !== -1) {
        this.registeredCommands.splice(idx, 1);
      }
    };
  }

  getRegisteredCommands(): readonly ExtensionCommand[] {
    const byName = new Map<string, ExtensionCommand>();
    for (const cmd of this.registeredCommands) {
      byName.set(cmd.name, cmd);
    }
    return [...byName.values()];
  }

  getCommand(name: string): ExtensionCommand | undefined {
    const normalized = normalizeCommandName(name);
    for (let i = this.registeredCommands.length - 1; i >= 0; i--) {
      const cmd = this.registeredCommands[i];
      if (cmd && cmd.name === normalized) {
        return cmd;
      }
    }
    return undefined;
  }

  async executeCommand(
    name: string,
    args: string,
    ctx: ExtensionCommandContext
  ): Promise<ExtensionCommandResult> {
    const cmd = this.getCommand(name);
    if (!cmd) {
      return { error: `Unknown extension command "/${normalizeCommandName(name)}"` };
    }
    try {
      const raw = await cmd.handler(args, ctx);
      if (raw === undefined) {
        return {};
      }
      if (typeof raw === "string") {
        return { output: raw };
      }
      return raw;
    } catch (err) {
      this.onHookError?.("command", err);
      const message = err instanceof Error ? err.message : String(err);
      return { error: `Command "/${cmd.name}" failed: ${message}` };
    }
  }

  registerContextProvider(provider: ExtensionContextProvider): () => void {
    this.registeredContextProviders.push(provider);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const idx = this.registeredContextProviders.lastIndexOf(provider);
      if (idx !== -1) {
        this.registeredContextProviders.splice(idx, 1);
      }
    };
  }

  getContextProviders(): readonly ExtensionContextProvider[] {
    return this.registeredContextProviders;
  }

  async collectContextContributions(
    input: ExtensionContextProviderInput
  ): Promise<CollectedContextContributions> {
    const systemChunks: string[] = [];
    const ephemeralChunks: string[] = [];

    for (const provider of [...this.registeredContextProviders]) {
      try {
        const raw = await provider.provide(input);
        const trimmed = raw?.trim();
        if (!trimmed) {
          continue;
        }
        const formatted = `[Extension Context: ${provider.id}]\n${trimmed}`;
        if (provider.placement === "system") {
          systemChunks.push(formatted);
        } else {
          ephemeralChunks.push(formatted);
        }
      } catch (err) {
        this.onHookError?.("context_provider", err);
      }
    }

    return { systemChunks, ephemeralChunks };
  }

  async use(extension: TauExtension): Promise<void> {
    await extension(this);
  }

  /**
   * Registers an extension within an isolated, reversible scope.
   * Calling the returned disposer removes every hook, tool, command, and context provider
   * registered by this extension and runs its optional cleanup function.
   * If initialization throws, partial registrations are rolled back automatically.
   */
  async useScoped(extension: TauExtension): Promise<() => void> {
    const disposers: Array<() => void> = [];
    let disposed = false;

    const disposeAll = (): void => {
      if (disposed) {
        return;
      }
      disposed = true;
      for (let i = disposers.length - 1; i >= 0; i--) {
        const fn = disposers[i];
        if (!fn) continue;
        try {
          fn();
        } catch {
          // Ensure a failing cleanup never prevents remaining registrations from unloading
        }
      }
      disposers.length = 0;
    };

    const scopedApi: ExtensionAPI = {
      on: (event, handler) => {
        const unsub = this.on(event, handler);
        let removed = false;
        const wrappedUnsub = (): void => {
          if (removed) return;
          removed = true;
          unsub();
        };
        disposers.push(wrappedUnsub);
        return wrappedUnsub;
      },
      registerTool: (tool) => {
        this.registerTool(tool);
        let removed = false;
        disposers.push(() => {
          if (removed) return;
          removed = true;
          this.unregisterTool(tool);
        });
      },
      registerCommand: (command) => {
        const unsub = this.registerCommand(command);
        let removed = false;
        const wrappedUnsub = (): void => {
          if (removed) return;
          removed = true;
          unsub();
        };
        disposers.push(wrappedUnsub);
        return wrappedUnsub;
      },
      registerContextProvider: (provider) => {
        const unsub = this.registerContextProvider(provider);
        let removed = false;
        const wrappedUnsub = (): void => {
          if (removed) return;
          removed = true;
          unsub();
        };
        disposers.push(wrappedUnsub);
        return wrappedUnsub;
      },
    };

    try {
      const cleanup = await extension(scopedApi);
      if (typeof cleanup === "function") {
        disposers.push(cleanup);
      }
    } catch (err) {
      disposeAll();
      throw err;
    }

    return disposeAll;
  }

  async runBeforeLlmCall(
    initial: ExtensionEventMap["before_llm_call"]["payload"]
  ): Promise<ExtensionEventMap["before_llm_call"]["payload"]> {
    let current = { ...initial };
    for (const handler of [...this.handlers.before_llm_call]) {
      try {
        const res = await handler(current);
        if (res) {
          current = {
            systemPrompt: res.systemPrompt ?? current.systemPrompt,
            messages: res.messages ?? current.messages,
          };
        }
      } catch (err) {
        this.onHookError?.("before_llm_call", err);
      }
    }
    return current;
  }

  async runBeforeToolCall(
    payload: ExtensionEventMap["before_tool_call"]["payload"]
  ): Promise<{ action: "allow" } | { action: "block"; reason: string }> {
    for (const handler of [...this.handlers.before_tool_call]) {
      try {
        const res = await handler(payload);
        if (res && res.action === "block") {
          return res;
        }
      } catch (err) {
        this.onHookError?.("before_tool_call", err);
      }
    }
    return { action: "allow" };
  }

  async runAfterToolResult(
    initial: ExtensionEventMap["after_tool_result"]["payload"]
  ): Promise<ToolResult> {
    let currentResult = initial.result;
    for (const handler of [...this.handlers.after_tool_result]) {
      try {
        const res = await handler({ toolName: initial.toolName, result: currentResult });
        if (res?.result) {
          currentResult = res.result;
        }
      } catch (err) {
        this.onHookError?.("after_tool_result", err);
      }
    }
    return currentResult;
  }
}
