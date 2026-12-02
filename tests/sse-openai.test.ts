import { describe, expect, it } from "vitest";
import { OpenAIProvider } from "../src/ai/adapters/openai.js";
import { parseSSEStream } from "../src/ai/adapters/sse.js";
import type { LLMStreamEvent } from "../src/ai/types.js";

function makeStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("parseSSEStream", () => {
  it("parses events split across arbitrary chunk boundaries and CRLF", async () => {
    const stream = makeStream([
      "event: delta\r\ndata: {\"a\":",
      "1}\r\n\r\n: keepalive\n\ndata: [DONE]\n\n",
    ]);

    const events = [];
    for await (const ev of parseSSEStream(stream)) {
      events.push(ev);
    }

    expect(events).toEqual([
      { event: "delta", data: '{"a":1}' },
      { data: "[DONE]" },
    ]);
  });
});

describe("OpenAIProvider", () => {
  it("streams thinking, text, incremental tool calls, and usage", async () => {
    const sseChunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Let me check. " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Checking " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "now." } }] })}\n\n`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"pa' } }],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 25,
          prompt_tokens_details: { cached_tokens: 80 },
        },
      })}\n\n`,
      "data: [DONE]\n\n",
    ];

    const mockFetch: typeof fetch = async () =>
      new Response(makeStream(sseChunks), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const provider = new OpenAIProvider({ apiKey: "test-key", fetchFn: mockFetch });
    const events: LLMStreamEvent[] = [];

    for await (const ev of provider.stream({
      model: "gpt-4o-mini",
      systemPrompt: "You are helpful.",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 1 }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events.filter((e) => e.type === "thinking_delta")).toHaveLength(1);
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.delta).join("")).toBe(
      "Checking now."
    );
    expect(events).toContainEqual({
      type: "tool_call_complete",
      id: "call_1",
      name: "read",
      input: { path: "README.md" },
    });

    const done = events.find((e) => e.type === "message_done");
    expect(done?.type).toBe("message_done");
    if (done?.type === "message_done") {
      expect(done.message.usage).toEqual({
        inputTokens: 100,
        outputTokens: 25,
        cacheReadTokens: 80,
      });
      expect(done.message.content).toHaveLength(3);
    }
  });

  it("yields structured error event on non-200 response", async () => {
    const mockFetch: typeof fetch = async () => new Response("invalid api key", { status: 401 });
    const provider = new OpenAIProvider({ apiKey: "bad", fetchFn: mockFetch });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "gpt-4o-mini",
      systemPrompt: "",
      messages: [],
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");
  });
});
