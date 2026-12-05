import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { LLMProvider, LLMStreamParams } from "../src/ai/provider.js";
import type { ContentBlock, LLMStreamEvent, Message } from "../src/ai/types.js";
import { TauAgent } from "../src/core/agent-loop.js";
import { defineTool, zodToJsonSchema } from "../src/core/tool.js";
import type { AgentEvent } from "../src/core/types.js";

function createScriptedProvider(
  turns: Array<(params: LLMStreamParams) => LLMStreamEvent[]>
): LLMProvider {
  let callIndex = 0;
  return {
    name: "scripted",
    async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
      const handler = turns[callIndex++];
      if (!handler) {
        throw new Error(`Unexpected LLM call #${callIndex}`);
      }
      for (const ev of handler(params)) {
        if (params.signal.aborted) return;
        yield ev;
      }
    },
  };
}

function assistantDone(content: ContentBlock[]): LLMStreamEvent {
  const message: Extract<Message, { role: "assistant" }> = {
    role: "assistant",
    content,
    model: "test-model",
    timestamp: Date.now(),
  };
  return { type: "message_done", message };
}

describe("zodToJsonSchema", () => {
  it("converts object with required/optional/default/enum/array fields", () => {
    const schema = z.object({
      path: z.string().describe("File path"),
      limit: z.number().int().optional(),
      mode: z.enum(["read", "write"]).default("read"),
      tags: z.array(z.string()).optional(),
    });

    const jsonSchema = zodToJsonSchema(schema);
    expect(jsonSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "File path" },
        limit: { type: "integer" },
        mode: { type: "string", enum: ["read", "write"], default: "read" },
        tags: { type: "array", items: { type: "string" } },
      },
    });
  });
});

describe("TauAgent", () => {
  it("executes multi-turn tool calling with live progress and validation", async () => {
    const echoTool = defineTool({
      name: "echo",
      description: "Echoes text with progress",
      readOnly: true,
      parameters: z.object({ text: z.string() }),
      async execute(args, ctx) {
        ctx.onProgress?.("step1 ");
        ctx.onProgress?.("step2");
        return { content: `echo:${args.text}` };
      },
    });

    const provider = createScriptedProvider([
      () => [
        assistantDone([
          { type: "tool_use", id: "t1", name: "echo", input: { text: "hello" } },
          { type: "tool_use", id: "t2", name: "echo", input: { wrongKey: 123 } },
        ]),
      ],
      (params) => {
        const lastMsg = params.messages[params.messages.length - 1];
        expect(lastMsg?.role).toBe("user");
        const results = lastMsg?.content.filter((b) => b.type === "tool_result") ?? [];
        expect(results).toHaveLength(2);
        expect(results[0]).toMatchObject({ toolUseId: "t1", content: "echo:hello", isError: false });
        expect(results[1]).toMatchObject({ toolUseId: "t2", isError: true });
        return [
          { type: "text_delta", delta: "All done." },
          assistantDone([{ type: "text", text: "All done." }]),
        ];
      },
    ]);

    const agent = new TauAgent({
      provider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [echoTool],
    });

    const events: AgentEvent[] = [];
    for await (const ev of agent.run("run echo")) {
      events.push(ev);
    }

    const progress = events
      .filter((e) => e.type === "tool_progress")
      .map((e) => e.chunk)
      .join("");
    expect(progress).toBe("step1 step2");
    expect(events[events.length - 1]).toEqual({ type: "turn_end", reason: "completed" });
  });

  it("synthesizes tool_result blocks when steered mid-tool-batch", async () => {
    let agentRef: TauAgent | null = null;
    const slowTool = defineTool({
      name: "work",
      description: "Does stateful work",
      readOnly: false,
      parameters: z.object({ id: z.string() }),
      async execute(args) {
        if (args.id === "1") {
          agentRef?.steer("Stop remaining tools and summarize instead");
        }
        return { content: `done:${args.id}` };
      },
    });

    const provider = createScriptedProvider([
      () => [
        assistantDone([
          { type: "tool_use", id: "call_1", name: "work", input: { id: "1" } },
          { type: "tool_use", id: "call_2", name: "work", input: { id: "2" } },
          { type: "tool_use", id: "call_3", name: "work", input: { id: "3" } },
        ]),
      ],
      (params) => {
        const lastMsg = params.messages[params.messages.length - 1];
        const toolResults = lastMsg?.content.filter((b) => b.type === "tool_result") ?? [];
        expect(toolResults).toHaveLength(3);
        expect(toolResults[0]).toMatchObject({ toolUseId: "call_1", isError: false });
        expect(toolResults[1]).toMatchObject({ toolUseId: "call_2", isError: true });
        expect(toolResults[2]).toMatchObject({ toolUseId: "call_3", isError: true });
        expect(lastMsg?.content.some((b) => b.type === "text" && b.text.includes("summarize"))).toBe(
          true
        );
        return [assistantDone([{ type: "text", text: "Summarized." }])];
      },
    ]);

    const agent = new TauAgent({
      provider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [slowTool],
      security: {
        onApproval: async () => "allow_once",
      },
    });
    agentRef = agent;

    const events: AgentEvent[] = [];
    for await (const ev of agent.run("do 3 tasks")) {
      events.push(ev);
    }

    expect(events).toContainEqual({
      type: "steered",
      skippedToolIds: ["call_2", "call_3"],
      message: "Stop remaining tools and summarize instead",
    });
    expect(events[events.length - 1]).toEqual({ type: "turn_end", reason: "completed" });
  });
});
