import type { Message } from "../ai/types.js";
import type { AgentTool, ToolResult } from "../core/tool.js";

export interface ExtensionEventMap {
  before_llm_call: {
    payload: { systemPrompt: string; messages: Message[] };
    result: { systemPrompt?: string; messages?: Message[] } | void;
  };
  before_tool_call: {
    payload: { toolName: string; input: Record<string, unknown> };
    /** 返回 block 即可在不改动核心循环的情况下实现人工审批或安全拦截 */
    result: { action: "allow" } | { action: "block"; reason: string } | void;
  };
  after_tool_result: {
    payload: { toolName: string; result: ToolResult };
    result: { result?: ToolResult } | void;
  };
}

export type HookHandler<K extends keyof ExtensionEventMap> = (
  payload: ExtensionEventMap[K]["payload"]
) => Promise<ExtensionEventMap[K]["result"]> | ExtensionEventMap[K]["result"];

export interface ExtensionAPI {
  on<K extends keyof ExtensionEventMap>(event: K, handler: HookHandler<K>): () => void;
  registerTool(tool: AgentTool): void;
}

export type ExtensionCleanup = () => void;

export type TauExtension = (
  api: ExtensionAPI
) => void | ExtensionCleanup | Promise<void | ExtensionCleanup>;
