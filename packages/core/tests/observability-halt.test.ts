import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  isTauError,
  type ContentBlock,
  type LLMProvider,
  type LLMStreamEvent,
  type LLMStreamParams,
  type Message,
} from "@tau/ai";
import {
  defineTool,
  ExtensionRegistry,
  JsonlSessionStore,
  SessionCompactor,
  SessionTracer,
  TauAgent,
  type AgentEvent,
  type HarnessDecision,
  type HarnessObserverErrorDecision,
} from "@tau/core";

function createScriptedProvider(
  turns: Array<(params: LLMStreamParams) => LLMStreamEvent[]>
): { provider: LLMProvider; capturedMessages: Message[][] } {
  let callIndex = 0;
  const capturedMessages: Message[][] = [];
  const provider: LLMProvider = {
    name: "scripted",
    async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
      capturedMessages.push(params.messages.map((m) => ({ ...m, content: [...m.content] })));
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
  return { provider, capturedMessages };
}

function assistantDone(content: ContentBlock[], usage?: { inputTokens: number; outputTokens: number }): LLMStreamEvent {
  const message: Extract<Message, { role: "assistant" }> = {
    role: "assistant",
    content,
    model: "test-model",
    timestamp: Date.now(),
    ...(usage ? { usage } : {}),
  };
  return { type: "message_done", message };
}

async function collectEvents(gen: AsyncGenerator<AgentEvent, void, void>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  return events;
}

describe("Harness halt gating, compaction guards, and decision observability", () => {
  it("halts immediately before a trailing write tool with zero approvals, zero writes, and paired tool_results", async () => {
    let failCount = 0;
    let writeCount = 0;
    let approvalCount = 0;
    let beforeWriteHookCount = 0;

    const failTool = defineTool({
      name: "fail_op",
      description: "Always fails",
      readOnly: true,
      parameters: z.object({ target: z.string() }),
      async execute() {
        failCount += 1;
        return { content: "boom", isError: true };
      },
    });

    const writeTool = defineTool({
      name: "write_sim",
      description: "Simulated mutating tool",
      readOnly: false,
      parameters: z.object({ path: z.string(), content: z.string() }),
      async execute() {
        writeCount += 1;
        return { content: "written" };
      },
    });

    const extensions = new ExtensionRegistry();
    extensions.on("before_tool_call", ({ toolName }) => {
      if (toolName === "write_sim") {
        beforeWriteHookCount += 1;
      }
      return { action: "allow" };
    });

    const { provider } = createScriptedProvider([
      () => [
        assistantDone([
          { type: "tool_use", id: "f1", name: "fail_op", input: { target: "x" } },
        ]),
      ],
      () => [
        assistantDone([
          { type: "tool_use", id: "f2", name: "fail_op", input: { target: "x" } },
        ]),
      ],
      () => [
        assistantDone([
          { type: "tool_use", id: "f3", name: "fail_op", input: { target: "x" } },
          { type: "tool_use", id: "w1", name: "write_sim", input: { path: "a.txt", content: "hi" } },
        ]),
      ],
    ]);

    const decisions: HarnessDecision[] = [];
    const agent = new TauAgent({
      provider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [failTool, writeTool],
      extensions,
      doomLoop: { warnThreshold: 2, haltThreshold: 3 },
      security: {
        onApproval: async () => {
          approvalCount += 1;
          return "allow_once" as const;
        },
      },
      onDecision: (d) => decisions.push(d),
    });

    const events = await collectEvents(agent.run("trigger halt before write"));

    expect(failCount).toBe(3);
    expect(writeCount).toBe(0);
    expect(approvalCount).toBe(0);
    expect(beforeWriteHookCount).toBe(0);

    const turnEnds = events.filter((e) => e.type === "turn_end");
    expect(turnEnds).toEqual([{ type: "turn_end", reason: "doom_loop", errorCode: "DOOM_LOOP" }]);

    // Verify every tool_use in the final assistant message has a unique matching tool_result in one user message
    const msgs = agent.getMessages();
    const lastUser = msgs[msgs.length - 1];
    expect(lastUser?.role).toBe("user");
    const toolResults = lastUser?.content.filter((b) => b.type === "tool_result") ?? [];
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toMatchObject({ toolUseId: "f3", content: "boom", isError: true });
    expect(toolResults[1]).toMatchObject({
      toolUseId: "w1",
      content: "Skipped due to doom-loop halt",
      isError: true,
    });

    const haltDecision = decisions.find((d) => d.kind === "loop" && d.action === "halt");
    const skippedDecision = decisions.find((d) => d.kind === "skipped");
    expect(haltDecision).toMatchObject({
      kind: "loop",
      toolUseId: "f3",
      toolName: "fail_op",
      source: "streak",
      action: "halt",
      count: 3,
    });
    expect(skippedDecision).toMatchObject({
      kind: "skipped",
      toolUseId: "w1",
      toolName: "write_sim",
      reason: "halt",
    });
    expect(haltDecision!.seq).toBeLessThan(skippedDecision!.seq);
  });

  it("preserves real concurrent read-only batch outputs in declared order when one hits halt, and skips subsequent writes", async () => {
    let writeCount = 0;
    let approvalCount = 0;

    const slowFailRead = defineTool({
      name: "slow_fail_read",
      description: "Read-only tool that finishes slower and fails",
      readOnly: true,
      parameters: z.object({ id: z.string() }),
      async execute() {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { content: "slow-fail-error", isError: true };
      },
    });

    const fastOkRead = defineTool({
      name: "fast_ok_read",
      description: "Read-only tool that finishes faster and succeeds",
      readOnly: true,
      parameters: z.object({ id: z.string() }),
      async execute(args) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { content: `fast-ok:${args.id}`, isError: false };
      },
    });

    const writeTool = defineTool({
      name: "write_sim",
      description: "Simulated mutating tool",
      readOnly: false,
      parameters: z.object({ path: z.string() }),
      async execute() {
        writeCount += 1;
        return { content: "written" };
      },
    });

    const { provider } = createScriptedProvider([
      () => [
        assistantDone([
          { type: "tool_use", id: "sf1", name: "slow_fail_read", input: { id: "same" } },
        ]),
      ],
      () => [
        assistantDone([
          { type: "tool_use", id: "sf2", name: "slow_fail_read", input: { id: "same" } },
        ]),
      ],
      () => [
        assistantDone([
          // Concurrent read-only batch [sf3 (slower, hits halt), fast1 (faster, ok)], followed by write
          { type: "tool_use", id: "sf3", name: "slow_fail_read", input: { id: "same" } },
          { type: "tool_use", id: "fast1", name: "fast_ok_read", input: { id: "42" } },
          { type: "tool_use", id: "w1", name: "write_sim", input: { path: "blocked.txt" } },
        ]),
      ],
    ]);

    const agent = new TauAgent({
      provider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [slowFailRead, fastOkRead, writeTool],
      doomLoop: { warnThreshold: 2, haltThreshold: 3 },
      security: {
        onApproval: async () => {
          approvalCount += 1;
          return "allow_once" as const;
        },
      },
    });

    const events = await collectEvents(agent.run("concurrent read halt"));
    expect(writeCount).toBe(0);
    expect(approvalCount).toBe(0);
    expect(events[events.length - 1]).toEqual({
      type: "turn_end",
      reason: "doom_loop",
      errorCode: "DOOM_LOOP",
    });

    const lastUser = agent.getMessages().at(-1);
    const toolResults = lastUser?.content.filter((b) => b.type === "tool_result") ?? [];
    expect(toolResults).toHaveLength(3);
    // Both already-launched concurrent read-only calls keep real outputs in declared order
    expect(toolResults[0]).toMatchObject({ toolUseId: "sf3", content: "slow-fail-error", isError: true });
    expect(toolResults[1]).toMatchObject({ toolUseId: "fast1", content: "fast-ok:42", isError: false });
    // Trailing write tool after the batch is skipped by the halt gate
    expect(toolResults[2]).toMatchObject({
      toolUseId: "w1",
      content: "Skipped due to doom-loop halt",
      isError: true,
    });
  });

  it("enforces strict precedence doom_loop > steer and does not silently drop queued steer", async () => {
    let writeCount = 0;

    const failTool = defineTool({
      name: "fail_op",
      description: "Always fails",
      readOnly: true,
      parameters: z.object({ k: z.string() }),
      async execute() {
        return { content: "err", isError: true };
      },
    });

    const writeTool = defineTool({
      name: "write_sim",
      description: "Mutating tool",
      readOnly: false,
      parameters: z.object({ p: z.string() }),
      async execute() {
        writeCount += 1;
        return { content: "ok" };
      },
    });

    const { provider } = createScriptedProvider([
      () => [assistantDone([{ type: "tool_use", id: "f1", name: "fail_op", input: { k: "a" } }])],
      () => [assistantDone([{ type: "tool_use", id: "f2", name: "fail_op", input: { k: "a" } }])],
      () => [
        assistantDone([
          { type: "tool_use", id: "f3", name: "fail_op", input: { k: "a" } },
          { type: "tool_use", id: "w1", name: "write_sim", input: { p: "x" } },
        ]),
      ],
      // Second run should still observe the unconsumed queued steer when a tool finishes
      () => [
        assistantDone([
          { type: "tool_use", id: "f4", name: "fail_op", input: { k: "different" } },
        ]),
      ],
      () => [assistantDone([{ type: "text", text: "received steer on next run" }])],
    ]);

    const agent = new TauAgent({
      provider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [failTool, writeTool],
      doomLoop: { warnThreshold: 2, haltThreshold: 3 },
      security: { onApproval: async () => "allow_once" as const },
    });

    const firstEvents: AgentEvent[] = [];
    for await (const ev of agent.run("first")) {
      firstEvents.push(ev);
      if (ev.type === "tool_end" && ev.toolUseId === "f3") {
        // Enqueue steer at the exact boundary where f3 triggers doom-loop halt
        agent.steer("preserve-this-steer");
      }
    }

    expect(writeCount).toBe(0);
    expect(firstEvents.some((e) => e.type === "steered")).toBe(false);
    expect(firstEvents.at(-1)).toEqual({
      type: "turn_end",
      reason: "doom_loop",
      errorCode: "DOOM_LOOP",
    });

    // Steer was NOT silently dropped: running again delivers it cleanly
    const secondEvents = await collectEvents(agent.run("second"));
    const steeredEv = secondEvents.find((e) => e.type === "steered");
    expect(steeredEv).toMatchObject({ type: "steered", message: "preserve-this-steer" });
  });

  it("enforces strict precedence abort > doom_loop at the same boundary", async () => {
    let writeCount = 0;

    const failTool = defineTool({
      name: "fail_op",
      description: "Always fails",
      readOnly: true,
      parameters: z.object({ k: z.string() }),
      async execute() {
        return { content: "err", isError: true };
      },
    });

    const writeTool = defineTool({
      name: "write_sim",
      description: "Mutating tool",
      readOnly: false,
      parameters: z.object({ p: z.string() }),
      async execute() {
        writeCount += 1;
        return { content: "ok" };
      },
    });

    const { provider } = createScriptedProvider([
      () => [assistantDone([{ type: "tool_use", id: "f1", name: "fail_op", input: { k: "a" } }])],
      () => [assistantDone([{ type: "tool_use", id: "f2", name: "fail_op", input: { k: "a" } }])],
      () => [
        assistantDone([
          { type: "tool_use", id: "f3", name: "fail_op", input: { k: "a" } },
          { type: "tool_use", id: "w1", name: "write_sim", input: { p: "x" } },
        ]),
      ],
    ]);

    const decisions: HarnessDecision[] = [];
    const agent = new TauAgent({
      provider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [failTool, writeTool],
      doomLoop: { warnThreshold: 2, haltThreshold: 3 },
      security: { onApproval: async () => "allow_once" as const },
      onDecision: (d) => decisions.push(d),
    });

    const events: AgentEvent[] = [];
    for await (const ev of agent.run("abort vs halt")) {
      events.push(ev);
      if (ev.type === "tool_end" && ev.toolUseId === "f3") {
        agent.abort();
      }
    }

    expect(writeCount).toBe(0);
    expect(events.at(-1)).toEqual({
      type: "turn_end",
      reason: "aborted",
      errorCode: "ABORTED",
    });

    const lastUser = agent.getMessages().at(-1);
    const toolResults = lastUser?.content.filter((b) => b.type === "tool_result") ?? [];
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toMatchObject({ toolUseId: "f3", isError: true });
    expect(toolResults[1]).toMatchObject({
      toolUseId: "w1",
      content: "Skipped due to user abort",
      isError: true,
    });
    expect(decisions.find((d) => d.kind === "skipped")).toMatchObject({
      toolUseId: "w1",
      reason: "abort",
    });
  });

  it("preserves write barrier after normal concurrent read-only batch", async () => {
    const order: string[] = [];
    let approvalCount = 0;
    let writeCount = 0;

    const readTool = defineTool({
      name: "read_sim",
      description: "Read-only tool",
      readOnly: true,
      parameters: z.object({ id: z.string() }),
      async execute(args) {
        order.push(`read:${args.id}`);
        return { content: `ok:${args.id}` };
      },
    });

    const writeTool = defineTool({
      name: "write_sim",
      description: "Mutating tool",
      readOnly: false,
      parameters: z.object({ path: z.string() }),
      async execute(args) {
        order.push(`write:${args.path}`);
        writeCount += 1;
        return { content: "written" };
      },
    });

    const { provider } = createScriptedProvider([
      () => [
        assistantDone([
          { type: "tool_use", id: "r1", name: "read_sim", input: { id: "1" } },
          { type: "tool_use", id: "r2", name: "read_sim", input: { id: "2" } },
          { type: "tool_use", id: "w1", name: "write_sim", input: { path: "out.txt" } },
        ]),
      ],
      () => [assistantDone([{ type: "text", text: "done" }])],
    ]);

    const agent = new TauAgent({
      provider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [readTool, writeTool],
      security: {
        onApproval: async () => {
          approvalCount += 1;
          return "allow_once" as const;
        },
      },
    });

    const events = await collectEvents(agent.run("read then write"));
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "completed" });
    expect(approvalCount).toBe(1);
    expect(writeCount).toBe(1);
    expect(order.slice(0, 2).sort()).toEqual(["read:1", "read:2"]);
    expect(order[2]).toBe("write:out.txt");
  });

  it("refuses to overwrite session context on empty/whitespace summary and preserves state on auto-compaction failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tau-compact-empty-"));
    try {
      const store = new JsonlSessionStore(join(dir, "session.jsonl"));

      const emptySummaryProvider: LLMProvider = {
        name: "empty-summarizer",
        async *stream(): AsyncIterable<LLMStreamEvent> {
          yield { type: "text_delta", delta: "   \n\t  " };
          yield assistantDone([{ type: "text", text: "   \n\t  " }]);
        },
      };

      const compactor = new SessionCompactor({
        provider: emptySummaryProvider,
        model: "summary-model",
        maxEstimatedTokens: 10,
      });

      const { provider: mainProvider } = createScriptedProvider([
        () => [assistantDone([{ type: "text", text: "first turn reply with enough tokens to exceed 10" }])],
        (params) => {
          // Auto-compaction failed with empty summary, so original messages must still be intact
          const serialized = JSON.stringify(params.messages);
          expect(serialized).not.toContain("(empty summary)");
          expect(serialized).toContain("first turn reply");
          return [assistantDone([{ type: "text", text: "second turn completed" }])];
        },
      ]);

      const decisions: HarnessDecision[] = [];
      const agent = new TauAgent({
        provider: mainProvider,
        model: "main-model",
        systemPrompt: "sys",
        sessionStore: store,
        compactor,
        onDecision: (d) => decisions.push(d),
      });

      await collectEvents(agent.run("hello world message one"));
      const leafBefore = agent.getLeafId();
      const messagesBefore = agent.getMessages().length;

      // 1) Manual compactNow() rejects empty summary without mutating leafId, messages, or disk
      let caught: unknown;
      try {
        await agent.compactNow();
      } catch (err) {
        caught = err;
      }
      expect(isTauError(caught, "INVALID_STATE")).toBe(true);
      expect(agent.getLeafId()).toBe(leafBefore);
      expect(agent.getMessages()).toHaveLength(messagesBefore);
      const entriesAfterManual = await store.getAll();
      expect(entriesAfterManual.some((e) => e.type === "compaction")).toBe(false);

      // 2) Auto-compaction during run() records compact(outcome: "empty") and continues with original context
      const events = await collectEvents(agent.run("follow up message two"));
      expect(events.at(-1)).toEqual({ type: "turn_end", reason: "completed" });
      expect(decisions.some((d) => d.kind === "compact" && d.outcome === "empty")).toBe(true);
      const entriesAfterAuto = await store.getAll();
      expect(entriesAfterAuto.some((e) => e.type === "compaction")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("classifies aborted compaction stream as ABORTED without mutating context (manual and auto)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tau-compact-abort-"));
    try {
      const store = new JsonlSessionStore(join(dir, "session.jsonl"));

      const abortingSummaryProvider: LLMProvider = {
        name: "aborting-summarizer",
        async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
          yield { type: "text_delta", delta: "partial " };
          await new Promise<void>((resolve) => {
            if (params.signal.aborted) {
              resolve();
              return;
            }
            params.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      };

      const compactor = new SessionCompactor({
        provider: abortingSummaryProvider,
        model: "summary-model",
        maxEstimatedTokens: 5,
      });

      const { provider: mainProvider } = createScriptedProvider([
        () => [assistantDone([{ type: "text", text: "enough text to cross compaction threshold" }])],
      ]);

      const decisions: HarnessDecision[] = [];
      const agent = new TauAgent({
        provider: mainProvider,
        model: "main-model",
        systemPrompt: "sys",
        sessionStore: store,
        compactor,
        onDecision: (d) => decisions.push(d),
      });

      // Seed history without triggering compaction yet (user prompt alone crosses threshold only after reply)
      await agent.compactNow(); // empty messages -> null
      const manualAbort = new AbortController();
      const { provider: seedProvider } = createScriptedProvider([
        () => [assistantDone([{ type: "text", text: "seeded reply with some content" }])],
      ]);
      agent.switchModel({ provider: seedProvider, model: "seed", persist: false });
      await collectEvents(agent.run("hi"));

      const leafBefore = agent.getLeafId();
      const messagesBefore = agent.getMessages().length;

      // Manual compactNow aborted mid-stream
      setTimeout(() => manualAbort.abort(), 15);
      let caught: unknown;
      try {
        await agent.compactNow(manualAbort.signal);
      } catch (err) {
        caught = err;
      }
      expect(isTauError(caught, "ABORTED")).toBe(true);
      expect(agent.getLeafId()).toBe(leafBefore);
      expect(agent.getMessages()).toHaveLength(messagesBefore);

      // Auto-compaction aborted mid-stream during run()
      const autoAbort = new AbortController();
      setTimeout(() => autoAbort.abort(), 15);
      const runEvents = await collectEvents(agent.run("trigger auto compact", autoAbort.signal));
      expect(runEvents.at(-1)).toEqual({
        type: "turn_end",
        reason: "aborted",
        errorCode: "ABORTED",
      });
      expect(decisions.some((d) => d.kind === "compact" && d.outcome === "cancelled")).toBe(true);
      const persisted = await store.getAll();
      expect(persisted.some((e) => e.type === "compaction")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves prune -> compact decision timeline even after compaction resets pruner stats to 0", async () => {
    const bigBody = "A".repeat(2200);
    const bigTool = defineTool({
      name: "big_read",
      description: "Returns large text",
      readOnly: true,
      parameters: z.object({ step: z.number() }),
      async execute(args) {
        return { content: `STEP_${args.step}:${bigBody}` };
      },
    });

    const summaryProvider: LLMProvider = {
      name: "ok-summarizer",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        yield { type: "text_delta", delta: "Compact summary preserving key facts." };
        yield assistantDone([{ type: "text", text: "Compact summary preserving key facts." }]);
      },
    };

    const compactor = new SessionCompactor({
      provider: summaryProvider,
      model: "summary-model",
      // Trigger compaction only once multiple large results accumulate (turn 3), AFTER turn 2 prunes 1 block
      maxEstimatedTokens: 900,
    });

    const { provider } = createScriptedProvider([
      // Turn 0: emit first large result
      () => [assistantDone([{ type: "tool_use", id: "b1", name: "big_read", input: { step: 1 } }])],
      // Turn 1: emit second large result (now 2 tool-result turns exist; preserveRecentTurns: 1 makes b1 prunable on turn 2)
      () => [assistantDone([{ type: "tool_use", id: "b2", name: "big_read", input: { step: 2 } }])],
      // Turn 2: pruner prunes b1 (prunedThisPass: 1). Return small tool result so turn 3 keeps frozen prune with prunedThisPass: 0
      () => [assistantDone([{ type: "tool_use", id: "b3", name: "big_read", input: { step: 3 } }])],
      // Turn 3: b2 is pruned or context exceeds 900 -> compaction runs & resets pruner!
      () => [assistantDone([{ type: "text", text: "final answer after compact" }])],
    ]);

    // Tune thresholds so:
    // - Turn 2 prunes b1 (1 block), post-prune tokens < 900 (no compact yet)
    // - Turn 3 prunes b2 OR let's keep preserveRecentTurns=1 and use small tool on turn 2 so turn 3 has prunedThisPass=0 before turn 4 compacts!
    const smallTool = defineTool({
      name: "small_read",
      description: "Returns tiny text",
      readOnly: true,
      parameters: z.object({ step: z.number() }),
      async execute(args) {
        return { content: `small_${args.step}` };
      },
    });

    const hugeTool = defineTool({
      name: "huge_read",
      description: "Returns huge text to cross compaction threshold",
      readOnly: true,
      parameters: z.object({ step: z.number() }),
      async execute() {
        return { content: "H".repeat(5000) };
      },
    });

    const { provider: exactProvider } = createScriptedProvider([
      // Turn 0 -> big_read (2200 chars ~ 630 tok)
      () => [assistantDone([{ type: "tool_use", id: "t1", name: "big_read", input: { step: 1 } }])],
      // Turn 1 -> small_read (now 2 tool-result turns: t1 eligible, total > 500 soft watermark)
      () => [assistantDone([{ type: "tool_use", id: "t2", name: "small_read", input: { step: 2 } }])],
      // Turn 2 -> PRUNE triggers for t1 (prunedThisPass: 1)! Calls small_read so Turn 3 has prunedThisPass: 0 (no new prune)
      () => [assistantDone([{ type: "tool_use", id: "t3", name: "small_read", input: { step: 3 } }])],
      // Turn 3 -> NO new prune (frozen t1 reused); calls huge_read (5000 chars ~ 1430 tok > 900 compactor threshold)
      () => [assistantDone([{ type: "tool_use", id: "t4", name: "huge_read", input: { step: 4 } }])],
      // Turn 4 -> COMPACT triggers and resets pruner!
      () => [assistantDone([{ type: "text", text: "all done after prune and compact" }])],
    ]);

    void provider;
    const decisions: HarnessDecision[] = [];
    const turnStartIds: string[] = [];

    const agent = new TauAgent({
      provider: exactProvider,
      model: "main-model",
      systemPrompt: "sys",
      tools: [bigTool, smallTool, hugeTool],
      compactor,
      pruner: {
        preserveRecentTurns: 1,
        thresholdBytes: 1000,
        softThresholdTokens: 500,
      },
      onDecision: (d) => decisions.push(d),
    });

    const events = await collectEvents(agent.run("prune then compact"));
    for (const ev of events) {
      if (ev.type === "turn_start") {
        turnStartIds.push(ev.turnId);
      }
    }

    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "completed" });
    // After compaction resets pruner, live stats report 0 pruned blocks
    expect(agent.getPruner()?.getStats().prunedBlockCount).toBe(0);

    // Yet onDecision preserves exact causality with monotonic seq and matching turnIds
    const pruneDecisions = decisions.filter((d) => d.kind === "prune");
    const compactDecisions = decisions.filter((d) => d.kind === "compact");

    expect(pruneDecisions).toHaveLength(1);
    expect(pruneDecisions[0]).toMatchObject({
      v: 1,
      kind: "prune",
      turnId: turnStartIds[2],
      prunedThisPass: 1,
      totalPrunedBlocks: 1,
    });
    expect(pruneDecisions[0]!.activeSavedTokens).toBeGreaterThan(0);

    expect(compactDecisions).toHaveLength(1);
    expect(compactDecisions[0]).toMatchObject({
      v: 1,
      kind: "compact",
      turnId: turnStartIds[4],
      outcome: "applied",
    });
    expect(pruneDecisions[0]!.seq).toBeLessThan(compactDecisions[0]!.seq);
  });

  it("emits loop(delivered) with the receiving turnId only when warning reaches the next LLM call", async () => {
    const failTool = defineTool({
      name: "fail_op",
      description: "Fails",
      readOnly: true,
      parameters: z.object({ k: z.string() }),
      async execute() {
        return { content: "err", isError: true };
      },
    });

    // Case A: Turn 1 triggers warn -> Turn 2 delivers warning to provider.stream()
    const { provider: deliverProvider } = createScriptedProvider([
      () => [assistantDone([{ type: "tool_use", id: "f1", name: "fail_op", input: { k: "a" } }])],
      () => [assistantDone([{ type: "tool_use", id: "f2", name: "fail_op", input: { k: "a" } }])],
      () => [assistantDone([{ type: "text", text: "pivoted after warning" }])],
    ]);

    const decisionsA: HarnessDecision[] = [];
    const turnIdsA: string[] = [];
    const agentA = new TauAgent({
      provider: deliverProvider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [failTool],
      doomLoop: { warnThreshold: 2, haltThreshold: 4 },
      onDecision: (d) => decisionsA.push(d),
    });

    const eventsA = await collectEvents(agentA.run("deliver warning"));
    for (const ev of eventsA) {
      if (ev.type === "turn_start") turnIdsA.push(ev.turnId);
    }

    const warnEv = decisionsA.find((d) => d.kind === "loop" && d.action === "warn");
    const deliveredEv = decisionsA.find((d) => d.kind === "loop" && d.action === "delivered");
    expect(warnEv).toMatchObject({
      kind: "loop",
      turnId: turnIdsA[1],
      toolUseId: "f2",
      toolName: "fail_op",
      source: "streak",
      action: "warn",
      count: 2,
    });
    expect(deliveredEv).toMatchObject({
      kind: "loop",
      turnId: turnIdsA[2],
      toolUseId: "f2",
      toolName: "fail_op",
      source: "streak",
      action: "delivered",
      count: 2,
    });
    expect(warnEv!.seq).toBeLessThan(deliveredEv!.seq);

    // Case B: Turn 1 triggers warn, but maxTurns=2 cuts off before Turn 2 -> NO delivered event
    const { provider: cutoffProvider } = createScriptedProvider([
      () => [assistantDone([{ type: "tool_use", id: "f1", name: "fail_op", input: { k: "a" } }])],
      () => [assistantDone([{ type: "tool_use", id: "f2", name: "fail_op", input: { k: "a" } }])],
    ]);

    const decisionsB: HarnessDecision[] = [];
    const agentB = new TauAgent({
      provider: cutoffProvider,
      model: "test-model",
      systemPrompt: "sys",
      tools: [failTool],
      maxTurns: 2,
      doomLoop: { warnThreshold: 2, haltThreshold: 4 },
      onDecision: (d) => decisionsB.push(d),
    });

    const eventsB = await collectEvents(agentB.run("cutoff before delivery"));
    expect(eventsB.at(-1)).toEqual({ type: "turn_end", reason: "max_turns" });
    expect(decisionsB.some((d) => d.kind === "loop" && d.action === "warn")).toBe(true);
    expect(decisionsB.some((d) => d.kind === "loop" && d.action === "delivered")).toBe(false);
  });

  it("isolates throwing onDecision without altering LLM messages, tool order, AgentEvents, or SessionTracer stats", async () => {
    const runScenario = async (mode: "off" | "ok" | "throwing") => {
      const toolCalls: string[] = [];
      const failTool = defineTool({
        name: "flaky",
        description: "Fails twice then succeeds",
        readOnly: true,
        parameters: z.object({ step: z.string() }),
        async execute(args) {
          toolCalls.push(args.step);
          if (args.step === "bad") {
            return { content: "failed", isError: true };
          }
          return { content: "recovered" };
        },
      });

      const { provider, capturedMessages } = createScriptedProvider([
        () => [
          { type: "text_delta", delta: "t1" },
          assistantDone(
            [{ type: "tool_use", id: "c1", name: "flaky", input: { step: "bad" } }],
            { inputTokens: 100, outputTokens: 20 }
          ),
        ],
        () => [
          { type: "text_delta", delta: "t2" },
          assistantDone(
            [{ type: "tool_use", id: "c2", name: "flaky", input: { step: "bad" } }],
            { inputTokens: 150, outputTokens: 25 }
          ),
        ],
        () => [
          { type: "text_delta", delta: "t3" },
          assistantDone(
            [{ type: "tool_use", id: "c3", name: "flaky", input: { step: "good" } }],
            { inputTokens: 200, outputTokens: 30 }
          ),
        ],
        () => [
          { type: "text_delta", delta: "done" },
          assistantDone([{ type: "text", text: "done" }], { inputTokens: 250, outputTokens: 10 }),
        ],
      ]);

      const decisions: HarnessDecision[] = [];
      const observerErrors: HarnessObserverErrorDecision[] = [];
      let observerCalls = 0;

      const agent = new TauAgent({
        provider,
        model: "test-model",
        systemPrompt: "sys",
        tools: [failTool],
        doomLoop: { warnThreshold: 2, haltThreshold: 4 },
        ...(mode === "ok"
          ? { onDecision: (d) => decisions.push(d) }
          : mode === "throwing"
            ? {
                onDecision: () => {
                  observerCalls += 1;
                  throw new Error("observer exploded");
                },
                onDecisionError: (e) => observerErrors.push(e),
              }
            : {}),
      });

      let clock = 1000;
      const tracer = new SessionTracer({
        sessionId: "obs-test",
        model: "test-model",
        now: () => {
          clock += 10;
          return clock;
        },
      });
      const normalizedEvents: unknown[] = [];
      for await (const ev of agent.run("check isolation")) {
        tracer.observe(ev);
        if (ev.type === "turn_start") {
          normalizedEvents.push({ type: "turn_start" });
        } else if (ev.type === "tool_end") {
          normalizedEvents.push({
            type: "tool_end",
            toolUseId: ev.toolUseId,
            name: ev.name,
            result: ev.result,
          });
        } else if (ev.type === "llm_event" && ev.event.type === "message_done") {
          normalizedEvents.push({
            type: "llm_done",
            content: ev.event.message.content,
          });
        } else if (ev.type === "turn_end" || ev.type === "tool_start") {
          normalizedEvents.push(ev);
        }
      }

      const strippedMessages = capturedMessages.map((turnMsgs) =>
        turnMsgs.map((m) => ({ role: m.role, content: m.content }))
      );

      const stats = tracer.getStats();
      return {
        toolCalls,
        normalizedEvents,
        strippedMessages,
        tracerTotals: {
          runCount: stats.runCount,
          turnCount: stats.turnCount,
          avgTtftMs: stats.avgTtftMs,
          toolCallCount: stats.toolCallCount,
          toolErrorCount: stats.toolErrorCount,
          inputTokens: stats.inputTokens,
          outputTokens: stats.outputTokens,
        },
        decisions,
        observerErrors,
        observerCalls,
        decisionReport: agent.getLastDecisionReport(),
      };
    };

    const offRun = await runScenario("off");
    const okRun = await runScenario("ok");
    const throwingRun = await runScenario("throwing");

    expect(okRun.toolCalls).toEqual(offRun.toolCalls);
    expect(throwingRun.toolCalls).toEqual(offRun.toolCalls);
    expect(okRun.normalizedEvents).toEqual(offRun.normalizedEvents);
    expect(throwingRun.normalizedEvents).toEqual(offRun.normalizedEvents);
    expect(okRun.strippedMessages).toEqual(offRun.strippedMessages);
    expect(throwingRun.strippedMessages).toEqual(offRun.strippedMessages);
    expect(okRun.tracerTotals).toEqual(offRun.tracerTotals);
    expect(throwingRun.tracerTotals).toEqual(offRun.tracerTotals);

    expect(offRun.decisionReport.observerErrorCount).toBe(0);
    expect(okRun.decisionReport.observerErrorCount).toBe(0);
    expect(okRun.decisions.length).toBeGreaterThanOrEqual(2); // warn + delivered

    // Throwing observer did NOT re-enter onDecision for observer_error (exact same call count as okRun.decisions)
    expect(throwingRun.observerCalls).toBe(okRun.decisions.length);
    expect(throwingRun.decisionReport.observerErrorCount).toBe(okRun.decisions.length);
    expect(throwingRun.observerErrors).toHaveLength(okRun.decisions.length);
    expect(throwingRun.observerErrors[0]).toMatchObject({
      v: 1,
      kind: "observer_error",
      failedKind: "loop",
      message: "observer exploded",
    });
  });
});
