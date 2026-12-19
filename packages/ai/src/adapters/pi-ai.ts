import {
  normalizeContext,
  type Api,
  type AssistantMessage as PiAssistantMessage,
  type AssistantMessageEvent as PiAssistantMessageEvent,
  type Context as PiContext,
  type ImageContent as PiImageContent,
  type JsonObject,
  type Message as PiMessage,
  type Model as PiModel,
  type Models as PiModels,
  type ProviderStreams,
  type SimpleStreamOptions,
  type TextContent as PiTextContent,
  type ThinkingContent as PiThinkingContent,
  type Tool as PiTool,
  type ToolCall as PiToolCall,
  type Usage as PiUsage,
} from "@earendil-works/pi-ai";
import { classifyProviderError, TauError } from "../errors.js";
import type { LLMProvider, LLMStreamParams } from "../provider.js";
import type {
  ContentBlock,
  JSONSchemaToolDef,
  LLMStreamEvent,
  Message,
  TokenUsage,
} from "../types.js";

export type PiAiStreamSimpleFn = (
  model: PiModel<Api>,
  context: PiContext,
  options?: SimpleStreamOptions
) => AsyncIterable<PiAssistantMessageEvent>;

export interface PiAiAdapterOptions {
  /** Upstream provider id (e.g. "deepseek", "google", "openai", "openrouter", "ollama-cloud") */
  readonly provider: string;
  /** Explicit API key forwarded to pi-ai (overrides pi-ai env resolution when set) */
  readonly apiKey?: string;
  /** Optional base URL override or custom OpenAI-compatible endpoint */
  readonly baseUrl?: string;
  /** Wire API override for models not in pi-ai's catalog (default: inferred or "openai-completions") */
  readonly api?: Api;
  /** Optional custom HTTP headers forwarded to pi-ai */
  readonly headers?: Record<string, string>;
  /** Custom fetch implementation for testing or proxying */
  readonly fetchFn?: typeof fetch;
  /** Optional injected pi-ai `Models` collection (e.g. faux provider in unit tests) */
  readonly models?: PiModels;
  /** Optional low-level stream override for deterministic unit tests */
  readonly streamSimpleFn?: PiAiStreamSimpleFn;
}

const ZERO_PI_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let sharedBuiltinModelsPromise: Promise<PiModels> | null = null;

async function getSharedBuiltinModels(): Promise<PiModels> {
  if (!sharedBuiltinModelsPromise) {
    sharedBuiltinModelsPromise = import("@earendil-works/pi-ai/providers/all")
      .then((mod) => mod.builtinModels())
      .catch((err) => {
        sharedBuiltinModelsPromise = null;
        throw err;
      });
  }
  return sharedBuiltinModelsPromise;
}

async function loadLazyApiStreams(api: Api): Promise<ProviderStreams> {
  switch (api) {
    case "openai-completions":
      return (await import("@earendil-works/pi-ai/api/openai-completions.lazy")).openAICompletionsApi();
    case "openai-responses":
      return (await import("@earendil-works/pi-ai/api/openai-responses.lazy")).openAIResponsesApi();
    case "google-generative-ai":
      return (await import("@earendil-works/pi-ai/api/google-generative-ai.lazy")).googleGenerativeAIApi();
    case "mistral-conversations":
      return (await import("@earendil-works/pi-ai/api/mistral-conversations.lazy")).mistralConversationsApi();
    default:
      throw new TauError(
        "INVALID_STATE",
        `Unsupported pi-ai wire API "${api}" for custom model; use a built-in provider catalog model or one of: openai-completions, openai-responses, google-generative-ai, mistral-conversations`
      );
  }
}

/**
 * Converts Tau's conversation history, system prompt, and JSON Schema tool definitions
 * into a `@earendil-works/pi-ai` `Context`.
 */
export function toPiContext(params: {
  readonly systemPrompt: string;
  readonly messages: readonly Message[];
  readonly tools: readonly JSONSchemaToolDef[];
  readonly modelMeta: { readonly api: Api; readonly provider: string };
}): PiContext {
  const piMessages: PiMessage[] = [];
  const toolNameById = new Map<string, string>();

  for (const msg of params.messages) {
    if (msg.role === "assistant") {
      const blocks: Array<PiTextContent | PiThinkingContent | PiToolCall> = [];
      let hasToolCall = false;

      for (const block of msg.content) {
        if (block.type === "text") {
          blocks.push({ type: "text", text: block.text });
        } else if (block.type === "thinking") {
          blocks.push({ type: "thinking", thinking: block.thinking });
        } else if (block.type === "tool_use") {
          hasToolCall = true;
          toolNameById.set(block.id, block.name);
          blocks.push({
            type: "toolCall",
            id: block.id,
            name: block.name,
            arguments: block.input as JsonObject,
          });
        }
      }

      const cacheRead = msg.usage?.cacheReadTokens ?? 0;
      const usage: PiUsage = msg.usage
        ? {
            input: Math.max(0, msg.usage.inputTokens - cacheRead),
            output: msg.usage.outputTokens,
            cacheRead,
            cacheWrite: 0,
            totalTokens: msg.usage.inputTokens + msg.usage.outputTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          }
        : ZERO_PI_USAGE;

      const assistantMsg: PiAssistantMessage = {
        role: "assistant",
        content: blocks,
        api: params.modelMeta.api,
        provider: params.modelMeta.provider,
        model: msg.model,
        usage,
        stopReason: hasToolCall ? "toolUse" : "stop",
        timestamp: msg.timestamp,
      };
      piMessages.push(assistantMsg);
      continue;
    }

    // User message: split tool_result blocks (which are standalone ToolResultMessages in pi-ai)
    // from user text/image blocks.
    const userContent: Array<PiTextContent | PiImageContent> = [];
    for (const block of msg.content) {
      if (block.type === "tool_result") {
        piMessages.push({
          role: "toolResult",
          toolCallId: block.toolUseId,
          toolName: toolNameById.get(block.toolUseId) ?? "tool",
          content: [{ type: "text", text: block.content }],
          isError: block.isError,
          timestamp: msg.timestamp,
        });
      } else if (block.type === "text") {
        userContent.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        if (block.data) {
          userContent.push({
            type: "image",
            data: block.data,
            mimeType: block.mimeType,
          });
        } else {
          userContent.push({
            type: "text",
            text: `[image unavailable: ${block.sourcePath ?? block.attachmentId ?? "unknown"}]`,
          });
        }
      }
    }

    if (userContent.length > 0) {
      piMessages.push({
        role: "user",
        content: userContent,
        timestamp: msg.timestamp,
      });
    }
  }

  const tools: PiTool[] = params.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));

  return {
    ...(params.systemPrompt.trim() ? { systemPrompt: params.systemPrompt } : {}),
    messages: piMessages,
    ...(tools.length > 0 ? { tools } : {}),
  };
}

/**
 * Converts a finalized `@earendil-works/pi-ai` `AssistantMessage` into Tau's `Message`.
 */
export function fromPiAssistantMessage(
  piMsg: PiAssistantMessage,
  fallbackModel: string
): Extract<Message, { role: "assistant" }> {
  const content: ContentBlock[] = [];

  for (const block of piMsg.content) {
    if (block.type === "thinking") {
      if (block.thinking) {
        content.push({ type: "thinking", thinking: block.thinking });
      }
    } else if (block.type === "text") {
      if (block.text) {
        content.push({ type: "text", text: block.text });
      }
    } else if (block.type === "toolCall") {
      content.push({
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: normalizeToolArgs(block.arguments),
      });
    }
  }

  const rawInput = piMsg.usage?.input ?? 0;
  const rawOutput = piMsg.usage?.output ?? 0;
  const rawCacheRead = piMsg.usage?.cacheRead ?? 0;
  const rawCacheWrite = piMsg.usage?.cacheWrite ?? 0;
  // Normalize pi-ai's non-cached `usage.input` into Tau's total-prompt `inputTokens`
  // so `cacheHitRate = cacheReadTokens / inputTokens` stays consistent across adapters.
  const totalInputTokens = rawInput + rawCacheRead + rawCacheWrite;
  const usage: TokenUsage | undefined =
    piMsg.usage && (totalInputTokens > 0 || rawOutput > 0)
      ? {
          inputTokens: totalInputTokens,
          outputTokens: rawOutput,
          ...(rawCacheRead > 0 ? { cacheReadTokens: rawCacheRead } : {}),
        }
      : undefined;

  return {
    role: "assistant",
    content,
    model: piMsg.model || fallbackModel,
    timestamp: piMsg.timestamp || Date.now(),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function normalizeToolArgs(args: unknown): Record<string, unknown> {
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  return {};
}

/**
 * `@earendil-works/pi-ai` adapter implementing Tau's `LLMProvider` contract.
 * - Resolves models from pi-ai's built-in multi-vendor catalog when available (Google Gemini,
 *   DeepSeek, OpenAI, OpenRouter, Mistral, Groq, xAI, etc.).
 * - Falls back seamlessly to a synthesized custom `Model` for OpenAI-compatible endpoints
 *   such as Ollama Cloud or local Ollama so any custom model ID works without editing catalogs.
 */
export class PiAiProvider implements LLMProvider {
  readonly name: string;
  private readonly providerId: string;
  private readonly apiKey?: string;
  private readonly baseUrl?: string;
  private readonly apiOverride?: Api;
  private readonly headers?: Record<string, string>;
  private readonly fetchFn?: typeof fetch;
  private readonly injectedModels?: PiModels;
  private readonly streamSimpleFn?: PiAiStreamSimpleFn;

  constructor(options: PiAiAdapterOptions) {
    this.providerId = options.provider.trim();
    this.name = `pi-ai:${this.providerId}`;
    if (options.apiKey !== undefined) this.apiKey = options.apiKey;
    if (options.baseUrl !== undefined) this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    if (options.api !== undefined) this.apiOverride = options.api;
    if (options.headers !== undefined) this.headers = options.headers;
    if (options.fetchFn !== undefined) this.fetchFn = options.fetchFn;
    if (options.models !== undefined) this.injectedModels = options.models;
    if (options.streamSimpleFn !== undefined) this.streamSimpleFn = options.streamSimpleFn;
  }

  private async resolveModel(modelId: string): Promise<{
    readonly models: PiModels;
    readonly model: PiModel<Api>;
    readonly isCatalogModel: boolean;
  }> {
    const models = this.injectedModels ?? (await getSharedBuiltinModels());
    const catalogModel = models.getModel(this.providerId, modelId);

    if (catalogModel) {
      const resolvedModel: PiModel<Api> =
        this.baseUrl && this.baseUrl !== catalogModel.baseUrl
          ? { ...catalogModel, baseUrl: this.baseUrl }
          : catalogModel;
      return { models, model: resolvedModel, isCatalogModel: true };
    }

    // Custom / uncataloged model ID: inherit provider defaults when known, otherwise require baseUrl
    const registeredProvider = models.getProvider(this.providerId);
    const providerChatModels = registeredProvider
      ?.getModels()
      .filter((m): m is PiModel<Api> => m.type === undefined || m.type === "chat");
    const firstModel = providerChatModels?.[0];

    const resolvedApi: Api = this.apiOverride ?? firstModel?.api ?? "openai-completions";
    const resolvedBaseUrl = this.baseUrl ?? firstModel?.baseUrl;
    if (!resolvedBaseUrl) {
      throw new TauError(
        "INVALID_STATE",
        `Model "${modelId}" was not found in pi-ai provider "${this.providerId}" and no baseUrl was provided.`
      );
    }

    const customModel: PiModel<Api> = {
      id: modelId,
      name: modelId,
      api: resolvedApi,
      provider: this.providerId,
      baseUrl: resolvedBaseUrl,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8_192,
    };

    return { models, model: customModel, isCatalogModel: false };
  }

  private async openStream(
    resolved: {
      readonly models: PiModels;
      readonly model: PiModel<Api>;
      readonly isCatalogModel: boolean;
    },
    context: PiContext,
    streamOptions: SimpleStreamOptions
  ): Promise<AsyncIterable<PiAssistantMessageEvent>> {
    if (this.streamSimpleFn) {
      return this.streamSimpleFn(resolved.model, context, streamOptions);
    }
    if (resolved.isCatalogModel) {
      return resolved.models.streamSimple(resolved.model, context, streamOptions);
    }
    const apiStreams = await loadLazyApiStreams(resolved.model.api);
    const transcript = normalizeContext(context);
    return apiStreams.streamSimple(resolved.model, transcript, streamOptions);
  }

  async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
    const streamOptions: SimpleStreamOptions = {
      signal: params.signal,
      ...(this.apiKey !== undefined ? { apiKey: this.apiKey } : {}),
      ...(this.headers !== undefined ? { headers: this.headers } : {}),
      ...(this.fetchFn !== undefined ? { fetch: this.fetchFn } : {}),
      ...(params.reasoningEffort !== undefined ? { reasoning: params.reasoningEffort } : {}),
    };

    let events: AsyncIterable<PiAssistantMessageEvent>;
    try {
      const resolved = await this.resolveModel(params.model);
      const context = toPiContext({
        systemPrompt: params.systemPrompt,
        messages: params.messages,
        tools: params.tools,
        modelMeta: { api: resolved.model.api, provider: resolved.model.provider },
      });

      events = await this.openStream(resolved, context, streamOptions);
    } catch (err) {
      if (params.signal.aborted) {
        return;
      }
      yield { type: "error", error: classifyProviderError(err, { provider: this.providerId }) };
      return;
    }

    let settled = false;
    try {
      for await (const event of events) {
        if (params.signal.aborted) {
          return;
        }

        switch (event.type) {
          case "text_delta":
            if (event.delta) {
              yield { type: "text_delta", delta: event.delta };
            }
            break;

          case "thinking_delta":
            if (event.delta) {
              yield { type: "thinking_delta", delta: event.delta };
            }
            break;

          case "toolcall_end":
            yield {
              type: "tool_call_complete",
              id: event.toolCall.id,
              name: event.toolCall.name,
              input: normalizeToolArgs(event.toolCall.arguments),
            };
            break;

          case "done":
            settled = true;
            yield {
              type: "message_done",
              message: fromPiAssistantMessage(event.message, params.model),
            };
            return;

          case "error":
            settled = true;
            if (event.reason === "aborted" || params.signal.aborted) {
              return;
            }
            yield {
              type: "error",
              error: classifyProviderError(
                new Error(event.error.errorMessage || `pi-ai stream error (${this.providerId})`),
                { provider: this.providerId }
              ),
            };
            return;

          default:
            break;
        }
      }
      if (!settled && !params.signal.aborted) {
        yield {
          type: "error",
          error: new TauError(
            "PROVIDER_NETWORK",
            `pi-ai stream (${this.providerId}) ended unexpectedly without a terminal done/error event`,
            { retryable: true, details: { provider: this.providerId } }
          ),
        };
      }
    } catch (err) {
      if (params.signal.aborted) {
        return;
      }
      yield { type: "error", error: classifyProviderError(err, { provider: this.providerId }) };
    }
  }
}
