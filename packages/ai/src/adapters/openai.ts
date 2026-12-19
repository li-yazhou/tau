import { classifyProviderError, TauError } from "../errors.js";
import type { LLMProvider, LLMStreamParams } from "../provider.js";
import type { ContentBlock, LLMStreamEvent, Message, TokenUsage } from "../types.js";
import { parseSSEStream } from "./sse.js";

export interface OpenAIAdapterOptions {
  apiKey: string;
  baseUrl?: string;
  /** Custom fetch implementation for testing or proxying */
  fetchFn?: typeof fetch;
}

type OpenAIUserContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | OpenAIUserContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface OpenAIChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cached_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  } | null;
}

/**
 * OpenAI-compatible streaming adapter (works with OpenAI, DeepSeek, OpenRouter, Ollama, etc.).
 */
export class OpenAIProvider implements LLMProvider {
  readonly name = "openai";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAIAdapterOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
    const body: Record<string, unknown> = {
      model: params.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: toOpenAIMessages(params.systemPrompt, params.messages),
    };

    if (params.reasoningEffort) {
      body["reasoning_effort"] = params.reasoningEffort;
    }

    if (params.tools.length > 0) {
      body["tools"] = params.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: params.signal,
      });
    } catch (err) {
      if (params.signal.aborted) {
        return;
      }
      yield { type: "error", error: classifyProviderError(err, { provider: this.name }) };
      return;
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      yield {
        type: "error",
        error: classifyProviderError(
          new Error(`OpenAI API error (${response.status}): ${errorText || response.statusText}`),
          { status: response.status, provider: this.name }
        ),
      };
      return;
    }

    if (!response.body) {
      yield {
        type: "error",
        error: new TauError("PROVIDER_SERVER", "OpenAI API returned an empty response body", {
          retryable: true,
          details: { provider: this.name },
        }),
      };
      return;
    }

    let textAcc = "";
    let thinkingAcc = "";
    let usage: TokenUsage | undefined;
    const toolCallMap = new Map<number, { id: string; name: string; argsJson: string }>();

    try {
      for await (const sse of parseSSEStream(response.body, params.signal)) {
        if (params.signal.aborted) {
          return;
        }
        if (sse.data === "[DONE]") {
          break;
        }

        let chunk: OpenAIChunk;
        try {
          chunk = JSON.parse(sse.data) as OpenAIChunk;
        } catch {
          continue;
        }

        if (chunk.usage) {
          const cacheReadTokens =
            chunk.usage.prompt_tokens_details?.cached_tokens ??
            chunk.usage.prompt_cache_hit_tokens ??
            chunk.usage.cached_tokens;
          usage = {
            inputTokens: chunk.usage.prompt_tokens ?? 0,
            outputTokens: chunk.usage.completion_tokens ?? 0,
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          };
        }

        const delta = chunk.choices?.[0]?.delta;
        if (!delta) {
          continue;
        }

        const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
        if (reasoningDelta) {
          thinkingAcc += reasoningDelta;
          yield { type: "thinking_delta", delta: reasoningDelta };
        }

        if (delta.content) {
          textAcc += delta.content;
          yield { type: "text_delta", delta: delta.content };
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            let acc = toolCallMap.get(tc.index);
            if (!acc) {
              acc = { id: tc.id ?? `call_${tc.index}`, name: "", argsJson: "" };
              toolCallMap.set(tc.index, acc);
            }
            if (tc.id) {
              acc.id = tc.id;
            }
            if (tc.function?.name) {
              acc.name += tc.function.name;
            }
            if (tc.function?.arguments) {
              acc.argsJson += tc.function.arguments;
            }
          }
        }
      }
    } catch (err) {
      if (params.signal.aborted) {
        return;
      }
      yield { type: "error", error: classifyProviderError(err, { provider: this.name }) };
      return;
    }

    if (params.signal.aborted) {
      return;
    }

    const contentBlocks: ContentBlock[] = [];
    if (thinkingAcc) {
      contentBlocks.push({ type: "thinking", thinking: thinkingAcc });
    }
    if (textAcc) {
      contentBlocks.push({ type: "text", text: textAcc });
    }

    const sortedIndices = [...toolCallMap.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const tc = toolCallMap.get(idx);
      if (!tc) continue;
      const parsedInput = safeParseToolArgs(tc.argsJson);
      contentBlocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: parsedInput,
      });
      yield {
        type: "tool_call_complete",
        id: tc.id,
        name: tc.name,
        input: parsedInput,
      };
    }

    const assistantMessage: Extract<Message, { role: "assistant" }> = {
      role: "assistant",
      content: contentBlocks,
      model: params.model,
      timestamp: Date.now(),
      ...(usage !== undefined ? { usage } : {}),
    };

    yield { type: "message_done", message: assistantMessage };
  }
}

export function toOpenAIMessages(systemPrompt: string, messages: Message[]): OpenAIMessage[] {
  const result: OpenAIMessage[] = [];
  if (systemPrompt.trim()) {
    result.push({ role: "system", content: systemPrompt });
  }

  for (const msg of messages) {
    if (msg.role === "user") {
      const textParts: string[] = [];
      const imageParts: OpenAIUserContentPart[] = [];
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          result.push({
            role: "tool",
            tool_call_id: block.toolUseId,
            content: block.content,
          });
        } else if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "image") {
          if (block.data) {
            imageParts.push({
              type: "image_url",
              image_url: { url: `data:${block.mimeType};base64,${block.data}` },
            });
          } else {
            textParts.push(`[image unavailable: ${block.sourcePath ?? block.attachmentId ?? "unknown"}]`);
          }
        }
      }
      if (imageParts.length > 0) {
        const parts: OpenAIUserContentPart[] = [];
        if (textParts.length > 0) {
          parts.push({ type: "text", text: textParts.join("\n") });
        }
        parts.push(...imageParts);
        result.push({ role: "user", content: parts });
      } else if (textParts.length > 0) {
        result.push({ role: "user", content: textParts.join("\n") });
      }
    } else {
      const textParts: string[] = [];
      const toolCalls: NonNullable<OpenAIMessage["tool_calls"]> = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        }
      }
      const assistantMsg: OpenAIMessage = {
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("\n") : null,
      };
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      result.push(assistantMsg);
    }
  }

  return result;
}

function safeParseToolArgs(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}
