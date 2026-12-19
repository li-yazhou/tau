import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type AssistantMessageEvent,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { PiAiProvider, type LLMStreamEvent } from "@tau/ai";
import { fromPiAssistantMessage, toPiContext } from "../src/adapters/pi-ai.js";

describe("PiAiProvider", () => {
  it("converts Tau messages, images, tools, and tool results into pi-ai Context", () => {
    const ctx = toPiContext({
      systemPrompt: "Be concise.",
      tools: [
        {
          name: "read",
          description: "Read a file",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      modelMeta: { api: "openai-completions", provider: "deepseek" },
      messages: [
        {
          role: "user",
          timestamp: 100,
          content: [
            { type: "text", text: "Check screenshot" },
            { type: "image", mimeType: "image/png", data: "AAAA", sourcePath: "shot.png" },
            { type: "image", mimeType: "image/png", data: "", sourcePath: "missing.png" },
          ],
        },
        {
          role: "assistant",
          model: "deepseek-chat",
          timestamp: 200,
          content: [
            { type: "thinking", thinking: "Inspecting file" },
            { type: "text", text: "Let me read it." },
            { type: "tool_use", id: "call_1", name: "read", input: { path: "a.ts" } },
          ],
        },
        {
          role: "user",
          timestamp: 300,
          content: [
            { type: "tool_result", toolUseId: "call_1", content: "file body", isError: false },
            { type: "text", text: "Now summarize." },
          ],
        },
      ],
    });

    expect(ctx.systemPrompt).toBe("Be concise.");
    expect(ctx.tools).toHaveLength(1);
    expect(ctx.messages).toHaveLength(4);

    expect(ctx.messages[0]).toEqual({
      role: "user",
      timestamp: 100,
      content: [
        { type: "text", text: "Check screenshot" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: "[image unavailable: missing.png]" },
      ],
    });

    expect(ctx.messages[1]?.role).toBe("assistant");
    expect(ctx.messages[2]).toEqual({
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: "file body" }],
      isError: false,
      timestamp: 300,
    });
    expect(ctx.messages[3]).toEqual({
      role: "user",
      timestamp: 300,
      content: [{ type: "text", text: "Now summarize." }],
    });
  });

  it("streams thinking, text, tool calls, usage, and reasoningEffort via pi-ai Models", async () => {
    let seenOptions: SimpleStreamOptions | undefined;
    const faux = fauxProvider({
      provider: "faux-test",
      models: [{ id: "faux-reasoner", reasoning: true, input: ["text", "image"] }],
    });
    faux.setResponses([
      (_ctx, opts) => {
        seenOptions = opts;
        const msg = fauxAssistantMessage([
          fauxThinking("Planning step. "),
          fauxText("Reading README."),
          fauxToolCall("read", { path: "README.md" }, { id: "tc_1" }),
        ]);
        msg.stopReason = "toolUse";
        msg.usage = {
          input: 150,
          output: 40,
          cacheRead: 90,
          cacheWrite: 0,
          totalTokens: 190,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        return msg;
      },
    ]);

    const models = createModels();
    models.setProvider(faux.provider);

    const provider = new PiAiProvider({
      provider: "faux-test",
      apiKey: "test-key",
      models,
    });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "faux-reasoner",
      systemPrompt: "You are tau.",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 1 }],
      tools: [],
      signal: new AbortController().signal,
      reasoningEffort: "high",
    })) {
      events.push(ev);
    }

    expect(seenOptions?.reasoning).toBe("high");
    expect(seenOptions?.apiKey).toBe("test-key");

    const thinkingText = events
      .filter((e): e is Extract<LLMStreamEvent, { type: "thinking_delta" }> => e.type === "thinking_delta")
      .map((e) => e.delta)
      .join("");
    const replyText = events
      .filter((e): e is Extract<LLMStreamEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    expect(thinkingText).toBe("Planning step. ");
    expect(replyText).toBe("Reading README.");
    expect(events).toContainEqual({
      type: "tool_call_complete",
      id: "tc_1",
      name: "read",
      input: { path: "README.md" },
    });

    const done = events.find((e) => e.type === "message_done");
    expect(done?.type).toBe("message_done");
    if (done?.type === "message_done") {
      expect(done.message.usage?.inputTokens).toBeGreaterThan(0);
      expect(done.message.usage?.outputTokens).toBeGreaterThan(0);
      expect(done.message.content).toHaveLength(3);
    }
  });

  it("maps pi-ai error events to LLMStreamEvent error and suppresses aborted streams", async () => {
    const models = createModels();
    const errorProvider = new PiAiProvider({
      provider: "ollama-cloud",
      baseUrl: "https://ollama.com/v1",
      models,
      streamSimpleFn: async function* (): AsyncGenerator<AssistantMessageEvent> {
        yield {
          type: "error",
          reason: "error",
          error: fauxAssistantMessage([], { stopReason: "error", errorMessage: "rate limited" }),
        };
      },
    });

    const errEvents: LLMStreamEvent[] = [];
    for await (const ev of errorProvider.stream({
      model: "deepseek-v4.1-flash:1017",
      systemPrompt: "",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 1 }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      errEvents.push(ev);
    }
    expect(errEvents).toHaveLength(1);
    expect(errEvents[0]?.type).toBe("error");
    if (errEvents[0]?.type === "error") {
      expect(errEvents[0].error.message).toContain("rate limited");
    }

    const abortProvider = new PiAiProvider({
      provider: "ollama-cloud",
      baseUrl: "https://ollama.com/v1",
      models,
      streamSimpleFn: async function* (): AsyncGenerator<AssistantMessageEvent> {
        yield {
          type: "error",
          reason: "aborted",
          error: fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "aborted" }),
        };
      },
    });

    const abortEvents: LLMStreamEvent[] = [];
    for await (const ev of abortProvider.stream({
      model: "deepseek-v4.1-flash:1017",
      systemPrompt: "",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 1 }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      abortEvents.push(ev);
    }
    expect(abortEvents).toEqual([]);
  });

  it("synthesizes a custom OpenAI-compatible model and streams through pi-ai openai-completions with mock fetch", async () => {
    const sseBody = [
      `data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning: "Think." } }] })}\n\n`,
      `data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Answer." }, finish_reason: "stop" }] })}\n\n`,
      `data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");

    const mockFetch: typeof fetch = async () =>
      new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const provider = new PiAiProvider({
      provider: "ollama-cloud",
      apiKey: "test-key",
      baseUrl: "https://ollama.com/v1",
      models: createModels(),
      fetchFn: mockFetch,
    });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "deepseek-v4.1-flash:1017",
      systemPrompt: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(
      events
        .filter((e): e is Extract<LLMStreamEvent, { type: "thinking_delta" }> => e.type === "thinking_delta")
        .map((e) => e.delta)
        .join("")
    ).toBe("Think.");
    expect(
      events
        .filter((e): e is Extract<LLMStreamEvent, { type: "text_delta" }> => e.type === "text_delta")
        .map((e) => e.delta)
        .join("")
    ).toBe("Answer.");
    const done = events.find((e) => e.type === "message_done");
    expect(done?.type).toBe("message_done");
  });

  it("fromPiAssistantMessage maps usage (including cacheReadTokens), omits zero usage, and preserves fallback model", () => {
    const empty = fauxAssistantMessage(fauxText("ok"));
    empty.model = "";
    const mapped = fromPiAssistantMessage(empty, "fallback-model");
    expect(mapped.model).toBe("fallback-model");
    expect(mapped.usage).toBeUndefined();
    expect(mapped.content).toEqual([{ type: "text", text: "ok" }]);

    const withUsage = fauxAssistantMessage(fauxText("cached"));
    withUsage.usage = {
      input: 60,
      output: 40,
      cacheRead: 90,
      cacheWrite: 0,
      totalTokens: 190,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    expect(fromPiAssistantMessage(withUsage, "m").usage).toEqual({
      inputTokens: 150,
      outputTokens: 40,
      cacheReadTokens: 90,
    });
  });
});
