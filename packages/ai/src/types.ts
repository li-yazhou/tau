export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; content: string; isError: boolean };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
}

export type Message =
  | { role: "user"; content: ContentBlock[]; timestamp: number }
  | {
      role: "assistant";
      content: ContentBlock[];
      model: string;
      usage?: TokenUsage;
      timestamp: number;
    };

export type LLMStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_call_complete"; id: string; name: string; input: Record<string, unknown> }
  | { type: "message_done"; message: Extract<Message, { role: "assistant" }> }
  | { type: "error"; error: Error };

export interface JSONSchemaToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
