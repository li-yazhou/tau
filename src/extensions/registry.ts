import type { AgentTool, ToolResult } from "../core/tool.js";
import type {
  ExtensionAPI,
  ExtensionEventMap,
  HookHandler,
  TauExtension,
} from "./types.js";

type HandlerBuckets = {
  [K in keyof ExtensionEventMap]: Array<HookHandler<K>>;
};

export interface ExtensionRegistryOptions {
  /** Called when an extension hook throws; keeps the main loop isolated from faulty plugins */
  onHookError?: (event: keyof ExtensionEventMap, error: unknown) => void;
}

export class ExtensionRegistry implements ExtensionAPI {
  private readonly handlers: HandlerBuckets = {
    before_llm_call: [],
    before_tool_call: [],
    after_tool_result: [],
  };
  private readonly registeredTools: AgentTool[] = [];
  private readonly onHookError?: (event: keyof ExtensionEventMap, error: unknown) => void;

  constructor(options?: ExtensionRegistryOptions) {
    if (options?.onHookError) {
      this.onHookError = options.onHookError;
    }
  }

  on<K extends keyof ExtensionEventMap>(event: K, handler: HookHandler<K>): () => void {
    const bucket = this.handlers[event] as Array<HookHandler<K>>;
    bucket.push(handler);
    return () => {
      const idx = bucket.indexOf(handler);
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

  async use(extension: TauExtension): Promise<void> {
    await extension(this);
  }

  /**
   * Registers an extension within an isolated, reversible scope.
   * Calling the returned disposer removes every hook and tool registered by
   * this extension and runs its optional cleanup function.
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
          // Ensure a failing cleanup never prevents remaining hooks/tools from unloading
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
