import type { JSONSchemaToolDef, LLMStreamEvent, Message, ReasoningEffort } from "./types.js";

export interface LLMStreamParams {
  model: string;
  systemPrompt: string;
  messages: Message[];
  tools: JSONSchemaToolDef[];
  signal: AbortSignal;
  /** Optional reasoning effort hint; adapters that do not support it must ignore it */
  reasoningEffort?: ReasoningEffort;
}

export interface LLMProvider {
  readonly name: string;
  stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent>;
}
