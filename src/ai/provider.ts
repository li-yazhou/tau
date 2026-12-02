import type { JSONSchemaToolDef, LLMStreamEvent, Message } from "./types.js";

export interface LLMStreamParams {
  model: string;
  systemPrompt: string;
  messages: Message[];
  tools: JSONSchemaToolDef[];
  signal: AbortSignal;
}

export interface LLMProvider {
  readonly name: string;
  stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent>;
}
