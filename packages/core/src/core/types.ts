import type { LLMStreamEvent, TauErrorCode, UserInputBlock } from "@tau/ai";
import type { ToolResult } from "./tool.js";

/** A user prompt: plain text or text + image blocks. */
export type AgentPrompt = string | readonly UserInputBlock[];

export type AgentEvent =
  | { type: "turn_start"; turnId: string }
  | { type: "llm_event"; event: LLMStreamEvent }
  | { type: "tool_start"; toolUseId: string; name: string; input: Record<string, unknown> }
  | { type: "tool_progress"; toolUseId: string; chunk: string }
  | {
      type: "tool_end";
      toolUseId: string;
      name: string;
      result: ToolResult;
      durationMs: number;
    }
  | {
      type: "approval_required";
      approvalId: string;
      toolName: string;
      riskLevel: "write" | "exec";
      summary: string;
      reason: string;
      details: string;
      grantKey?: string;
      command?: string;
      targetPath?: string;
      diff?: string;
      expiresAt?: number;
    }
  | {
      type: "approval_resolved";
      approvalId: string;
      approved: boolean;
      outcome: "allow_once" | "allow_session" | "deny";
    }
  | {
      type: "ask_user_required";
      askId: string;
      question: string;
      options?: readonly string[];
      allowFreeText: boolean;
      expiresAt?: number;
    }
  | {
      type: "ask_user_resolved";
      askId: string;
      answer?: string;
      cancelled: boolean;
    }
  | { type: "steered"; skippedToolIds: string[]; message: string }
  | {
      type: "turn_end";
      reason: "completed" | "aborted" | "max_turns" | "error" | "doom_loop";
      errorCode?: TauErrorCode;
    };

export interface AgentRuntime {
  /** 驱动一次完整的“推理 -> 工具执行 -> 再推理”循环 */
  run(prompt: AgentPrompt, signal?: AbortSignal): AsyncGenerator<AgentEvent, void, void>;
  /** 运行中插入纠偏指令：当前工具结束后跳过未执行的工具，直接进入下一轮 LLM 推理 */
  steer(text: string): void;
  /** 排队指令：等本轮任务彻底完成后自动发起下一轮 */
  followUp(text: string): void;
  /** 立即中断当前 LLM 请求或正在运行的子进程 */
  abort(): void;
}
