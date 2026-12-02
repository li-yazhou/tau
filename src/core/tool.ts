import type { z } from "zod";

export interface ToolContext {
  readonly cwd: string;
  readonly signal: AbortSignal;
  /** 用于向 CLI/UI 实时推送 bash 等长耗时工具的增量输出 */
  onProgress?: (chunk: string) => void;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  details?: Record<string, unknown>;
}

export interface AgentTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchema;
  execute(args: z.infer<TSchema>, ctx: ToolContext): Promise<ToolResult>;
}

/** 工厂函数：让 TS 自动从 parameters 推断 execute 中 args 的精确类型 */
export function defineTool<TSchema extends z.ZodTypeAny>(
  tool: AgentTool<TSchema>
): AgentTool<TSchema> {
  return tool;
}
