import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { LLMProvider, Message } from "@tau/ai";
import { defineTool, ExtensionRegistry, TauAgent } from "@tau/core";
import { bashTool } from "@tau/agent";

describe("ExtensionRegistry & ApprovalExtension", () => {
  it("runs before_llm_call, before_tool_call, after_tool_result, isolates errors, and loads extension tools", async () => {
    const errors: unknown[] = [];
    const registry = new ExtensionRegistry({
      onHookError: (_ev, err) => errors.push(err),
    });

    await registry.use((api) => {
      api.registerTool(
        defineTool({
          name: "ping",
          description: "Returns pong",
          readOnly: true,
          parameters: z.object({}),
          async execute() {
            return { content: "pong" };
          },
        })
      );

      api.on("before_llm_call", ({ systemPrompt }) => ({
        systemPrompt: `${systemPrompt} [ext-injected]`,
      }));

      // Faulty hook must not crash the loop
      api.on("before_llm_call", () => {
        throw new Error("plugin bug");
      });

      api.on("after_tool_result", ({ result }) => ({
        result: { ...result, content: `${result.content}:audited` },
      }));
    });

    let seenSystemPrompt = "";
    let seenToolResult = "";
    let turn = 0;

    const provider: LLMProvider = {
      name: "mock",
      async *stream(params) {
        seenSystemPrompt = params.systemPrompt;
        turn++;
        if (turn === 1) {
          const msg: Extract<Message, { role: "assistant" }> = {
            role: "assistant",
            model: "test",
            timestamp: 1,
            content: [{ type: "tool_use", id: "c1", name: "ping", input: {} }],
          };
          yield { type: "message_done", message: msg };
          return;
        }
        const last = params.messages[params.messages.length - 1];
        const block = last?.content[0];
        if (block?.type === "tool_result") {
          seenToolResult = block.content;
        }
        const doneMsg: Extract<Message, { role: "assistant" }> = {
          role: "assistant",
          model: "test",
          timestamp: 2,
          content: [{ type: "text", text: "ok" }],
        };
        yield { type: "message_done", message: doneMsg };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "test",
      systemPrompt: "base",
      extensions: registry,
    });

    for await (const _ev of agent.run("call ping")) {
      // consume
    }

    expect(seenSystemPrompt).toBe("base [ext-injected]");
    expect(seenToolResult).toBe("pong:audited");
    // before_llm_call fires once per LLM turn (2 turns total) and isolates the faulty hook each time
    expect(errors).toHaveLength(2);
  });

  it("allows extensions to add custom bash approval rules on top of kernel security", async () => {
    const confirm = vi.fn(async () => false);
    const registry = new ExtensionRegistry();
    await registry.use((api) => {
      api.on("before_tool_call", async (ev) => {
        if (ev.toolName !== "bash") return;
        const cmd = typeof ev.input["command"] === "string" ? ev.input["command"] : "";
        if (!/\bdeploy\b/i.test(cmd)) return;
        const approved = await confirm();
        if (!approved) {
          return { action: "block", reason: "Blocked dangerous bash command: Custom deploy guard" };
        }
      });
    });

    let turn = 0;
    let blockedContent = "";

    const provider: LLMProvider = {
      name: "mock",
      async *stream(params) {
        turn++;
        if (turn === 1) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "test",
              timestamp: 1,
              content: [
                { type: "tool_use", id: "b1", name: "bash", input: { command: "echo deploy-prod" } },
                { type: "tool_use", id: "b2", name: "bash", input: { command: "echo safe" } },
              ],
            },
          };
          return;
        }
        const last = params.messages[params.messages.length - 1];
        const results = last?.content.filter((b) => b.type === "tool_result") ?? [];
        if (results[0]?.type === "tool_result") {
          blockedContent = results[0].content;
        }
        expect(results[1]).toMatchObject({ toolUseId: "b2", isError: false, content: "safe" });
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "test",
            timestamp: 2,
            content: [{ type: "text", text: "handled" }],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "test",
      systemPrompt: "sys",
      tools: [bashTool],
      extensions: registry,
    });

    for await (const _ev of agent.run("test approval")) {
      // consume
    }

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(blockedContent).toContain("Blocked dangerous bash command");
  });
});
