import { describe, expect, it } from "vitest";
import { OpenAIProvider, type LLMStreamEvent } from "@tau/ai";
import { toOpenAIMessages } from "../src/adapters/openai.js";
import { parseSSEStream } from "../src/adapters/sse.js";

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

  it("serializes image blocks into OpenAI image_url parts and forwards reasoning_effort", async () => {
    const msgs = toOpenAIMessages("sys", [
      {
        role: "user",
        timestamp: 1,
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image", mimeType: "image/png", data: "AAAA", sourcePath: "shot.png" },
        ],
      },
      {
        role: "user",
        timestamp: 2,
        content: [{ type: "image", mimeType: "image/png", data: "", sourcePath: "missing.png" }],
      },
    ]);

    expect(msgs[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "What is in this image?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    });
    expect(msgs[2]).toEqual({
      role: "user",
      content: "[image unavailable: missing.png]",
    });

    const bodies: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(makeStream(["data: [DONE]\n\n"]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const provider = new OpenAIProvider({ apiKey: "k", fetchFn: mockFetch });
    for await (const _ev of provider.stream({
      model: "m",
      systemPrompt: "",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      tools: [],
      signal: new AbortController().signal,
      reasoningEffort: "high",
    })) {
      // drain
    }
    for await (const _ev of provider.stream({
      model: "m",
      systemPrompt: "",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 2 }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      // drain
    }

    expect(bodies[0]?.["reasoning_effort"]).toBe("high");
    expect(bodies[1]?.["reasoning_effort"]).toBeUndefined();
  });

  it("replays reasoning_content within the active user turn and strips it from prior user turns", () => {
    const msgs = toOpenAIMessages("sys", [
      // Turn 1 (completed prior user turn)
      { role: "user", timestamp: 1, content: [{ type: "text", text: "First question" }] },
      {
        role: "assistant",
        model: "deepseek",
        timestamp: 2,
        content: [
          { type: "thinking", thinking: "Old turn reasoning step 1" },
          { type: "tool_use", id: "c1", name: "read", input: { path: "a.txt" } },
        ],
      },
      {
        role: "user",
        timestamp: 3,
        content: [{ type: "tool_result", toolUseId: "c1", content: "file-a", isError: false }],
      },
      {
        role: "assistant",
        model: "deepseek",
        timestamp: 4,
        content: [
          { type: "thinking", thinking: "Old turn final reasoning" },
          { type: "text", text: "Answer 1" },
        ],
      },
      // Turn 2 (active user turn with multi-step tool loop + appended warning text)
      { role: "user", timestamp: 5, content: [{ type: "text", text: "Second question" }] },
      {
        role: "assistant",
        model: "deepseek",
        timestamp: 6,
        content: [
          { type: "thinking", thinking: "Active step 1 reasoning" },
          { type: "tool_use", id: "c2", name: "read", input: { path: "b.txt" } },
        ],
      },
      {
        role: "user",
        timestamp: 7,
        content: [
          { type: "tool_result", toolUseId: "c2", content: "file-b", isError: false },
          // Appended doom-loop/ephemeral hint inside tool_result user message must NOT break active turn
          { type: "text", text: "[ephemeral hint]" },
        ],
      },
      {
        role: "assistant",
        model: "deepseek",
        timestamp: 8,
        content: [
          { type: "thinking", thinking: "Active step 2 reasoning" },
          { type: "tool_use", id: "c3", name: "bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        timestamp: 9,
        content: [{ type: "tool_result", toolUseId: "c3", content: "ok", isError: false }],
      },
      // Non-thinking assistant message must not emit reasoning_content
      {
        role: "assistant",
        model: "gpt-4o",
        timestamp: 10,
        content: [{ type: "text", text: "plain response" }],
      },
    ]);

    const assistants = msgs.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(5);
    // Prior user turn's assistant messages omit reasoning_content
    expect("reasoning_content" in assistants[0]!).toBe(false);
    expect("reasoning_content" in assistants[1]!).toBe(false);
    // Active user turn's assistant messages preserve reasoning_content verbatim (even across tool_result+text)
    expect(assistants[2]?.reasoning_content).toBe("Active step 1 reasoning");
    expect(assistants[3]?.reasoning_content).toBe("Active step 2 reasoning");
    // Non-thinking assistant message emits no reasoning_content key
    expect("reasoning_content" in assistants[4]!).toBe(false);
  });
});
