import type { Message } from "@tau/ai";
import type { AgentTool, ToolResult } from "../core/tool.js";
import type { ExecutionMode } from "../security/types.js";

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

export type ContextProviderPlacement = "system" | "turn_ephemeral";

export interface ExtensionContextProviderInput {
  readonly cwd: string;
  readonly mode: ExecutionMode;
  readonly model: string;
  readonly turnIndex: number;
  readonly messages: readonly Message[];
}

export interface ExtensionContextProvider {
  readonly id: string;
  readonly description?: string;
  /**
   * Injection slot for dynamic context:
   * - `"turn_ephemeral"` (default): appended only to the outgoing LLM request's tail
   *   without mutating `systemPrompt` or persisted conversation history, preserving KV Cache.
   * - `"system"`: appended to `systemPrompt` for stable session-wide context (visible in `/context`).
   */
  readonly placement?: ContextProviderPlacement;
  provide(
    ctx: ExtensionContextProviderInput
  ): Promise<string | null | undefined> | string | null | undefined;
}

export interface ExtensionCommandContext {
  readonly cwd: string;
  readonly mode: ExecutionMode;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly messages: readonly Message[];
}

export interface ExtensionCommandResult {
  /** Plain text or markdown output displayed directly to the user */
  readonly output?: string;
  /** Optional prompt dispatched to `agent.run(prompt)` (template-expansion command) */
  readonly prompt?: string;
  /** Optional error message displayed to the user */
  readonly error?: string;
}

export interface ExtensionCommand {
  /** Slash command name without leading `/` (e.g. `"review"` for `/review`) */
  readonly name: string;
  readonly description: string;
  readonly usage?: string;
  handler(
    args: string,
    ctx: ExtensionCommandContext
  ): Promise<ExtensionCommandResult | string | void> | ExtensionCommandResult | string | void;
}

export type ExtensionErrorSource = keyof ExtensionEventMap | "context_provider" | "command";

export interface ExtensionAPI {
  on<K extends keyof ExtensionEventMap>(event: K, handler: HookHandler<K>): () => void;
  registerTool(tool: AgentTool): void;
  registerCommand(command: ExtensionCommand): () => void;
  registerContextProvider(provider: ExtensionContextProvider): () => void;
}

export type ExtensionCleanup = () => void;

export type TauExtension = (
  api: ExtensionAPI
) => void | ExtensionCleanup | Promise<void | ExtensionCleanup>;
