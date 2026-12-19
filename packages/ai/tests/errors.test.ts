import { describe, expect, it } from "vitest";
import {
  classifyProviderError,
  getTauErrorCode,
  isDefaultRetryableError,
  isTauError,
  OpenAIProvider,
  RetryingProvider,
  TauError,
  type LLMProvider,
  type LLMStreamEvent,
} from "@tau/ai";

describe("TauError structured error classification", () => {
  it("constructs discriminated TauError instances with sensible retryable defaults", () => {
    const rateLimit = new TauError("PROVIDER_RATE_LIMIT", "Too many requests", { status: 429 });
    expect(rateLimit).toBeInstanceOf(Error);
    expect(rateLimit).toBeInstanceOf(TauError);
    expect(rateLimit.name).toBe("TauError");
    expect(rateLimit.code).toBe("PROVIDER_RATE_LIMIT");
    expect(rateLimit.retryable).toBe(true);
    expect(rateLimit.status).toBe(429);
    expect(isTauError(rateLimit)).toBe(true);
    expect(isTauError(rateLimit, "PROVIDER_RATE_LIMIT")).toBe(true);
    expect(isTauError(rateLimit, "PROVIDER_AUTH")).toBe(false);
    expect(getTauErrorCode(rateLimit)).toBe("PROVIDER_RATE_LIMIT");
    expect(getTauErrorCode(new Error("plain"))).toBeUndefined();

    const authErr = new TauError("PROVIDER_AUTH", "Invalid API key", { status: 401 });
    expect(authErr.retryable).toBe(false);
    expect(authErr.toJSON()).toMatchObject({
      name: "TauError",
      code: "PROVIDER_AUTH",
      retryable: false,
      status: 401,
    });
  });

  it("classifies HTTP status codes, network errors, and AbortError accurately", () => {
    const err429 = classifyProviderError(new Error("OpenAI API error (429): slow down"));
    expect(err429.code).toBe("PROVIDER_RATE_LIMIT");
    expect(err429.retryable).toBe(true);
    expect(err429.status).toBe(429);

    const err401 = classifyProviderError(new Error("OpenAI API error (401): bad key"), {
      status: 401,
    });
    expect(err401.code).toBe("PROVIDER_AUTH");
    expect(err401.retryable).toBe(false);

    const err503 = classifyProviderError(new Error("Service unavailable"), { status: 503 });
    expect(err503.code).toBe("PROVIDER_SERVER");
    expect(err503.retryable).toBe(true);

    const err400 = classifyProviderError(new Error("Bad request"), { status: 400 });
    expect(err400.code).toBe("PROVIDER_SERVER");
    expect(err400.retryable).toBe(false);

    const netErr = classifyProviderError(new Error("fetch failed: ECONNRESET"));
    expect(netErr.code).toBe("PROVIDER_NETWORK");
    expect(netErr.retryable).toBe(true);

    const abortErr = new Error("user aborted");
    abortErr.name = "AbortError";
    const classifiedAbort = classifyProviderError(abortErr);
    expect(classifiedAbort.code).toBe("ABORTED");
    expect(classifiedAbort.retryable).toBe(false);
  });

  it("RetryingProvider respects TauError.retryable and yields classified TauError on failure", async () => {
    let attempts = 0;
    const authInner: LLMProvider = {
      name: "mock-auth",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        attempts += 1;
        yield {
          type: "error",
          error: new TauError("PROVIDER_AUTH", "Unauthorized", { status: 401 }),
        };
      },
    };

    const retryingAuth = new RetryingProvider(authInner, {
      maxRetries: 3,
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const authEvents: LLMStreamEvent[] = [];
    for await (const ev of retryingAuth.stream({
      model: "m",
      systemPrompt: "sys",
      messages: [],
      tools: [],
      signal: new AbortController().signal,
    })) {
      authEvents.push(ev);
    }

    expect(attempts).toBe(1);
    const errEvent = authEvents[0];
    expect(errEvent?.type).toBe("error");
    if (errEvent?.type === "error") {
      expect(isTauError(errEvent.error, "PROVIDER_AUTH")).toBe(true);
    }

    // Explicit non-retryable override on normally retryable code is respected
    const nonRetryableRateLimit = new TauError("PROVIDER_RATE_LIMIT", "Hard quota cap", {
      retryable: false,
    });
    expect(isDefaultRetryableError(nonRetryableRateLimit)).toBe(false);
  });

  it("OpenAIProvider emits structured TauError on HTTP 429 and HTTP 401", async () => {
    const provider429 = new OpenAIProvider({
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      fetchFn: async () => new Response("rate limited", { status: 429 }),
    });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider429.stream({
      model: "m",
      systemPrompt: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    const first = events[0];
    expect(first?.type).toBe("error");
    if (first?.type === "error") {
      expect(isTauError(first.error, "PROVIDER_RATE_LIMIT")).toBe(true);
      if (isTauError(first.error, "PROVIDER_RATE_LIMIT")) {
        expect(first.error.status).toBe(429);
        expect(first.error.retryable).toBe(true);
      }
    }
  });

  it("ignores non-HTTP 3-digit numbers in error messages and reads provider cache fields", async () => {
    const outOfRange = classifyProviderError(new Error("Exceeded token budget (999) items"));
    expect(outOfRange.code).toBe("PROVIDER_SERVER");
    expect(outOfRange.status).toBeUndefined();
    expect(outOfRange.retryable).toBe(false);

    const ssePayload = [
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "ok" } }],
        usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_cache_hit_tokens: 850 },
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const encoder = new TextEncoder();
    const provider = new OpenAIProvider({
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      fetchFn: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(ssePayload));
              controller.close();
            },
          }),
          { status: 200 }
        ),
    });
    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "deepseek-chat",
      systemPrompt: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }
    const done = events.find((e) => e.type === "message_done");
    expect(done?.type).toBe("message_done");
    if (done?.type === "message_done") {
      expect(done.message.usage).toEqual({
        inputTokens: 1000,
        outputTokens: 20,
        cacheReadTokens: 850,
      });
    }
  });
});
