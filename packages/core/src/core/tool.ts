import { z } from "zod";
import { getTauErrorCode, type JSONSchemaToolDef, type TauErrorCode } from "@tau/ai";

export interface ToolContext {
  readonly cwd: string;
  readonly signal: AbortSignal;
  /** 用于向 CLI/UI 实时推送 bash 等长耗时工具的增量输出 */
  onProgress?: (chunk: string) => void;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** Structured error classification when `isError` is true */
  errorCode?: TauErrorCode;
  details?: Record<string, unknown>;
}

export interface AgentTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchema;
  /** Optional raw JSON Schema passed directly to the LLM (e.g., for bridged MCP tools) */
  readonly rawInputSchema?: Record<string, unknown>;
  /** Marks a tool as strictly read-only (no filesystem or state mutation) */
  readonly readOnly?: boolean;
  execute(args: z.infer<TSchema>, ctx: ToolContext): Promise<ToolResult>;
}

/** 工厂函数：让 TS 自动从 parameters 推断 execute 中 args 的精确类型 */
export function defineTool<TSchema extends z.ZodTypeAny>(
  tool: AgentTool<TSchema>
): AgentTool<TSchema> {
  return tool;
}

/**
 * 将 Zod Schema 转换为标准 JSON Schema（覆盖 Agent 工具常用类型，零额外依赖）。
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const description = schema.description;
  const base = convertZodNode(schema);
  if (description && !("description" in base)) {
    base["description"] = description;
  }
  return base;
}

function convertZodNode(schema: z.ZodTypeAny): Record<string, unknown> {
  if (schema instanceof z.ZodOptional) {
    return zodToJsonSchema(schema.unwrap());
  }
  if (schema instanceof z.ZodDefault) {
    const inner = zodToJsonSchema(schema.removeDefault());
    inner["default"] = schema._def.defaultValue();
    return inner;
  }
  if (schema instanceof z.ZodNullable) {
    const inner = zodToJsonSchema(schema.unwrap());
    const typeVal = inner["type"];
    if (typeof typeVal === "string") {
      inner["type"] = [typeVal, "null"];
    }
    return inner;
  }
  if (schema instanceof z.ZodEffects) {
    return zodToJsonSchema(schema.innerType());
  }
  if (schema instanceof z.ZodString) {
    return { type: "string" };
  }
  if (schema instanceof z.ZodNumber) {
    const isInt = schema._def.checks.some((c) => c.kind === "int");
    return { type: isInt ? "integer" : "number" };
  }
  if (schema instanceof z.ZodBoolean) {
    return { type: "boolean" };
  }
  if (schema instanceof z.ZodEnum) {
    return { type: "string", enum: [...schema.options] };
  }
  if (schema instanceof z.ZodLiteral) {
    return { const: schema.value };
  }
  if (schema instanceof z.ZodArray) {
    return {
      type: "array",
      items: zodToJsonSchema(schema.element),
    };
  }
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    for (const [key, fieldSchema] of Object.entries(shape)) {
      properties[key] = zodToJsonSchema(fieldSchema);
      if (!fieldSchema.isOptional()) {
        required.push(key);
      }
    }

    const objSchema: Record<string, unknown> = {
      type: "object",
      properties,
      additionalProperties: false,
    };
    if (required.length > 0) {
      objSchema["required"] = required;
    }
    return objSchema;
  }
  if (schema instanceof z.ZodRecord) {
    return {
      type: "object",
      additionalProperties: zodToJsonSchema(schema.valueSchema),
    };
  }
  if (schema instanceof z.ZodUnion) {
    const options = schema._def.options as z.ZodTypeAny[];
    return {
      anyOf: options.map((opt) => zodToJsonSchema(opt)),
    };
  }

  return {};
}

export function toJSONSchemaToolDef(tool: AgentTool): JSONSchemaToolDef {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.rawInputSchema ?? zodToJsonSchema(tool.parameters),
  };
}

/**
 * 校验 LLM 传入参数并安全执行工具：校验失败或执行异常均返回结构化 ToolResult(isError: true)，
 * 交由模型下一轮自我修正，而不崩溃整个 Agent Loop。
 */
export async function executeToolSafely(
  tool: AgentTool,
  rawInput: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResult> {
  const parsed = tool.parameters.safeParse(rawInput);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    return {
      content: `Invalid arguments for tool "${tool.name}": ${issues}`,
      isError: true,
      errorCode: "TOOL_VALIDATION",
    };
  }

  try {
    return await tool.execute(parsed.data, ctx);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: `Tool "${tool.name}" failed: ${message}`,
      isError: true,
      errorCode: getTauErrorCode(err) ?? "TOOL_EXECUTION",
    };
  }
}
