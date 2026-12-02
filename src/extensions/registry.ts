import type { AgentTool, ToolResult } from "../core/tool.js";
import type {
  ExtensionAPI,
  ExtensionEventMap,
  HookHandler,
  NanoPiExtension,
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

  getRegisteredTools(): readonly AgentTool[] {
    return this.registeredTools;
  }

  async use(extension: NanoPiExtension): Promise<void> {
    await extension(this);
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
