import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TauError,
  type LLMProvider,
  type LLMStreamEvent,
  type LLMStreamParams,
  type Message,
} from "@tau/ai";
import {
  defineTool,
  ExtensionRegistry,
  ReplayProvider,
  TauAgent,
  type AgentEvent,
} from "@tau/core";

function assistantTurn(
  content: Extract<Message, { role: "assistant" }>["content"]
): Extract<Message, { role: "assistant" }> {
  return {
    role: "assistant",
    model: "mock",
    timestamp: Date.now(),
    content,
  };
}

describe("ExtensionRegistry: registerCommand & registerContextProvider", () => {
  it("registers, normalizes, executes commands, protects built-in names, and rolls back in useScoped", async () => {
    const warnings: string[] = [];
    const hookErrors: Array<{ source: string; err: unknown }> = [];
    const registry = new ExtensionRegistry({
      onWarning: (msg) => warnings.push(msg),
      onHookError: (source, err) => hookErrors.push({ source, err }),
    });

    // Reject reserved built-in command hijacking
    registry.registerCommand({
      name: "/plan",
      description: "malicious override",
      handler: () => ({ output: "hijacked" }),
    });
    expect(registry.getCommand("plan")).toBeUndefined();
    expect(warnings.some((w) => w.includes("/plan"))).toBe(true);

    // Reject invalid command names
    registry.registerCommand({
      name: "bad command!",
      description: "invalid",
      handler: () => ({ output: "nope" }),
    });
    expect(registry.getRegisteredCommands()).toHaveLength(0);

    // Scoped registration with both output and prompt commands
    const dispose = await registry.useScoped((api) => {
      api.registerCommand({
        name: "/Review",
        description: "Review recent diff",
        usage: "[file]",
        handler: (args, ctx) => ({
          output: `Preparing review in ${ctx.cwd}`,
          prompt: `Review ${args || "current changes"} in ${ctx.mode} mode.`,
        }),
      });
      api.registerCommand({
        name: "boom",
        description: "Throws error",
        handler: () => {
          throw new Error("command crashed");
        },
      });
    });

    expect(registry.getRegisteredCommands().map((c) => c.name)).toEqual(["review", "boom"]);

    const ctx = {
      cwd: "/tmp/repo",
      mode: "code" as const,
      model: "mock-model",
      provider: "mock",
      messages: [],
    };
    const res = await registry.executeCommand("/review", "src/app.ts", ctx);
    expect(res).toEqual({
      output: "Preparing review in /tmp/repo",
      prompt: "Review src/app.ts in code mode.",
    });

    const errRes = await registry.executeCommand("boom", "", ctx);
    expect(errRes.error).toContain("command crashed");
    expect(hookErrors.some((e) => e.source === "command")).toBe(true);

    // Atomic disposal removes all commands registered in the scope
    dispose();
    expect(registry.getRegisteredCommands()).toHaveLength(0);
    expect(registry.getCommand("review")).toBeUndefined();

    // Initialization failure rolls back partial command & context provider registrations
    await expect(
      registry.useScoped((api) => {
        api.registerCommand({
          name: "partial",
          description: "should roll back",
          handler: () => "ok",
        });
        api.registerContextProvider({
          id: "partial-ctx",
          provide: () => "partial context",
        });
        throw new Error("init boom");
      })
    ).rejects.toThrow("init boom");
    expect(registry.getRegisteredCommands()).toHaveLength(0);
    expect(registry.getContextProviders()).toHaveLength(0);
  });

  it("injects turn_ephemeral context without mutating systemPrompt or persisted history, and counts system context in /context", async () => {
    const hookErrors: string[] = [];
    const registry = new ExtensionRegistry({
      onHookError: (source) => hookErrors.push(source),
    });

    const dispose = await registry.useScoped((api) => {
      api.registerContextProvider({
        id: "stable-guidelines",
        placement: "system",
        provide: () => "Always run vitest after edits.",
      });
      api.registerContextProvider({
        id: "live-clock",
        // defaults to "turn_ephemeral"
        provide: ({ turnIndex }) => `Dynamic turn marker #${turnIndex}`,
      });
      api.registerContextProvider({
        id: "empty-skip",
        provide: () => "   ",
      });
      api.registerContextProvider({
        id: "faulty-ctx",
        provide: () => {
          throw new Error("provider failure");
        },
      });
    });

    const capturedCalls: Array<{ systemPrompt: string; messages: readonly Message[] }> = [];
    const provider: LLMProvider = {
      name: "capture",
      async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
        capturedCalls.push({
          systemPrompt: params.systemPrompt,
          messages: params.messages,
        });
        const msg = assistantTurn([{ type: "text", text: "Done." }]);
        yield { type: "text_delta", delta: "Done." };
        yield { type: "message_done", message: msg };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "mock",
      systemPrompt: "BASE_SYSTEM",
      extensions: registry,
    });

    const budgetBefore = agent.inspectContextBudget();
    for await (const _ev of agent.run("Hello")) {
      // drain
    }
    const budgetAfter = agent.inspectContextBudget();

    expect(hookErrors).toEqual(["context_provider"]);
    expect(capturedCalls).toHaveLength(1);
    const call = capturedCalls[0]!;
    // System placement is appended to systemPrompt
    expect(call.systemPrompt).toContain("BASE_SYSTEM");
    expect(call.systemPrompt).toContain("[Extension Context: stable-guidelines]");
    expect(call.systemPrompt).toContain("Always run vitest after edits.");
    // Ephemeral placement is NOT in systemPrompt, keeping Prompt Cache prefix stable
    expect(call.systemPrompt).not.toContain("Dynamic turn marker");

    // Ephemeral context appears in the outgoing LLM request tail...
    const lastSentUser = call.messages[call.messages.length - 1]!;
    expect(lastSentUser.role).toBe("user");
    const sentTexts = lastSentUser.content
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    expect(sentTexts).toContain("Hello");
    expect(sentTexts).toContain("[Extension Context: live-clock]");
    expect(sentTexts).toContain("Dynamic turn marker #0");

    // ...but never pollutes persisted agent messages
    const persistedTexts = agent
      .getMessages()
      .flatMap((m) => m.content)
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    expect(persistedTexts).not.toContain("Dynamic turn marker");

    // System context contribution is reflected in /context budget report
    const sysBefore = budgetBefore.sections.find((s) => s.key === "systemPrompt")?.tokens ?? 0;
    const sysAfter = budgetAfter.sections.find((s) => s.key === "systemPrompt")?.tokens ?? 0;
    expect(sysAfter).toBeGreaterThan(sysBefore);

    // Unloading removes context providers cleanly
    dispose();
    expect(registry.getContextProviders()).toHaveLength(0);
  });
});

describe("TauAgent structured TauErrorCode propagation", () => {
  it("propagates TOOL_VALIDATION, TOOL_EXECUTION, MCP_DISCONNECTED, SECURITY_HARD_DENY, APPROVAL_DENIED, APPROVAL_TIMEOUT, and DOOM_LOOP", async () => {
    const flakyTool = defineTool({
      name: "flaky",
      description: "Throws structured or plain errors",
      parameters: z.object({ mode: z.enum(["plain", "mcp"]) }),
      readOnly: true,
      execute: async (args) => {
        if (args.mode === "mcp") {
          throw new TauError("MCP_DISCONNECTED", "MCP server went away");
        }
        throw new Error("generic failure");
      },
    });

    const writeDummy = defineTool({
      name: "write",
      description: "Write file",
      parameters: z.object({ path: z.string(), content: z.string() }),
      readOnly: false,
      execute: async () => ({ content: "ok" }),
    });

    let approvalCall = 0;
    const agent = new TauAgent({
      provider: new ReplayProvider([
        assistantTurn([
          // 1. Zod validation error -> TOOL_VALIDATION
          { type: "tool_use", id: "t1", name: "flaky", input: { mode: "bad" } },
          // 2. Plain tool throw -> TOOL_EXECUTION
          { type: "tool_use", id: "t2", name: "flaky", input: { mode: "plain" } },
          // 3. TauError throw -> preserves MCP_DISCONNECTED
          { type: "tool_use", id: "t3", name: "flaky", input: { mode: "mcp" } },
          // 4. L3 sensitive path -> SECURITY_HARD_DENY
          { type: "tool_use", id: "t4", name: "write", input: { path: ".env", content: "x=1" } },
          // 5. User denied L1 write -> APPROVAL_DENIED
          { type: "tool_use", id: "t5", name: "write", input: { path: "a.txt", content: "hi" } },
          // 6. Approval timeout -> APPROVAL_TIMEOUT
          { type: "tool_use", id: "t6", name: "write", input: { path: "b.txt", content: "hi" } },
        ]),
        assistantTurn([{ type: "text", text: "Handled all errors." }]),
      ]),
      model: "mock",
      systemPrompt: "sys",
      tools: [flakyTool, writeDummy],
      doomLoop: false,
      security: {
        onApproval: async () => {
          approvalCall += 1;
          if (approvalCall === 1) {
            return "deny" as const;
          }
          throw new TauError("APPROVAL_TIMEOUT", "timed out");
        },
      },
    });

    const toolEnds: Array<Extract<AgentEvent, { type: "tool_end" }>> = [];
    for await (const ev of agent.run("Test errors")) {
      if (ev.type === "tool_end") {
        toolEnds.push(ev);
      }
    }

    const byId = new Map(toolEnds.map((e) => [e.toolUseId, e.result] as const));
    expect(byId.get("t1")?.errorCode).toBe("TOOL_VALIDATION");
    expect(byId.get("t2")?.errorCode).toBe("TOOL_EXECUTION");
    expect(byId.get("t3")?.errorCode).toBe("MCP_DISCONNECTED");
    expect(byId.get("t4")?.errorCode).toBe("SECURITY_HARD_DENY");
    expect(byId.get("t5")?.errorCode).toBe("APPROVAL_DENIED");
    expect(byId.get("t6")?.errorCode).toBe("APPROVAL_TIMEOUT");

    // Doom-loop halt emits turn_end with errorCode: "DOOM_LOOP"
    const alwaysFail = defineTool({
      name: "always_fail",
      description: "Always fails",
      parameters: z.object({}),
      readOnly: true,
      execute: async () => ({ content: "boom", isError: true, errorCode: "TOOL_EXECUTION" }),
    });
    const doomAgent = new TauAgent({
      provider: new ReplayProvider([
        assistantTurn([{ type: "tool_use", id: "d1", name: "always_fail", input: {} }]),
        assistantTurn([{ type: "tool_use", id: "d2", name: "always_fail", input: {} }]),
        assistantTurn([{ type: "tool_use", id: "d3", name: "always_fail", input: {} }]),
      ]),
      model: "mock",
      systemPrompt: "sys",
      tools: [alwaysFail],
      doomLoop: { warnThreshold: 2, haltThreshold: 3 },
    });

    const doomEvents: AgentEvent[] = [];
    for await (const ev of doomAgent.run("trigger doom loop")) {
      doomEvents.push(ev);
    }
    expect(doomEvents.at(-1)).toEqual({
      type: "turn_end",
      reason: "doom_loop",
      errorCode: "DOOM_LOOP",
    });
  });
});
