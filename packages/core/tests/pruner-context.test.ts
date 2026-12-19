import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { LLMProvider, LLMStreamEvent, LLMStreamParams, Message } from "@tau/ai";
import {
  composeSystemPromptWithSections,
  defineTool,
  extractExistingExternalizedPath,
  formatContextBudgetReport,
  inspectContextBudget,
  JsonlSessionStore,
  parseSystemPromptSections,
  SessionCompactor,
  SessionTracer,
  sliceCodePointsHead,
  sliceCodePointsTail,
  TauAgent,
  ToolResultPruner,
} from "@tau/core";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeToolTurn(id: string, toolName: string, resultContent: string): Message[] {
  return [
    {
      role: "assistant",
      model: "mock",
      timestamp: Date.now(),
      content: [
        {
          type: "tool_use",
          id,
          name: toolName,
          input: { target: id },
        },
      ],
    },
    {
      role: "user",
      timestamp: Date.now(),
      content: [
        {
          type: "tool_result",
          toolUseId: id,
          content: resultContent,
          isError: false,
        },
      ],
    },
  ];
}

describe("ToolResultPruner", () => {
  it("keeps messages untouched below soft watermark and preserves recent turns when triggered", async () => {
    const externalizedCalls: Array<{ toolName: string; toolUseId: string }> = [];
    const pruner = new ToolResultPruner({
      preserveRecentTurns: 2,
      thresholdBytes: 512,
      softThresholdTokens: 900,
      previewHeadChars: 80,
      previewTailChars: 40,
      externalizer: ({ toolName, toolUseId }) => {
        externalizedCalls.push({ toolName, toolUseId });
        return `.tau/outputs/pruned-${toolUseId}.txt`;
      },
    });

    const smallHistory: Message[] = [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "hi" }] },
      ...makeToolTurn("t1", "read", "small result"),
    ];
    const below = await pruner.project(smallHistory);
    expect(below.prunedThisPass).toBe(0);
    expect(below.messages).toBe(smallHistory);
    expect(externalizedCalls).toHaveLength(0);

    const big1 = `START_1\n${"line-alpha-1234567890\n".repeat(120)}END_1`;
    const big2 = `START_2\n${"line-beta-1234567890\n".repeat(120)}END_2`;
    const big3 = `START_3\n${"line-gamma-1234567890\n".repeat(120)}END_3`;

    const history: Message[] = [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "analyze repo" }] },
      ...makeToolTurn("t1", "read", big1),
      ...makeToolTurn("t2", "grep", big2),
      ...makeToolTurn("t3", "bash", big3),
    ];

    const res1 = await pruner.project(history);
    expect(res1.prunedThisPass).toBe(1);
    expect(res1.totalPrunedBlocks).toBe(1);
    expect(res1.savedEstimatedTokens).toBeGreaterThan(200);
    expect(externalizedCalls).toEqual([{ toolName: "read", toolUseId: "t1" }]);

    // Original message array & block content remain completely unmutated
    const rawBlock1 = history[2]!.content[0]!;
    expect(rawBlock1.type === "tool_result" && rawBlock1.content).toBe(big1);

    // Projected block 1 is pruned with path hint and head/tail preview
    const projBlock1 = res1.messages[2]!.content[0]!;
    expect(projBlock1.type).toBe("tool_result");
    if (projBlock1.type === "tool_result") {
      expect(projBlock1.content).toContain("[Pruned earlier read result:");
      expect(projBlock1.content).toContain(".tau/outputs/pruned-t1.txt");
      expect(projBlock1.content).toContain("START_1");
      expect(projBlock1.content).toContain("END_1");
    }

    // Recent 2 tool-result turns (t2 and t3) stay verbatim
    const projBlock2 = res1.messages[4]!.content[0]!;
    const projBlock3 = res1.messages[6]!.content[0]!;
    expect(projBlock2.type === "tool_result" && projBlock2.content).toBe(big2);
    expect(projBlock3.type === "tool_result" && projBlock3.content).toBe(big3);

    // Next turn: adding a small follow-up does NOT re-trigger anchor advance or re-call externalizer,
    // keeping prefix byte-identical for KV Cache stability
    const nextHistory: Message[] = [
      ...history,
      { role: "assistant", model: "mock", timestamp: 2, content: [{ type: "text", text: "ok" }] },
      { role: "user", timestamp: 3, content: [{ type: "text", text: "continue" }] },
    ];
    const res2 = await pruner.project(nextHistory);
    expect(res2.prunedThisPass).toBe(0);
    expect(externalizedCalls).toHaveLength(1);
    expect(res2.messages[2]).toEqual(res1.messages[2]);
  });

  it("reuses existing .tau/outputs/ path without duplicate externalization and slices surrogate pairs safely", async () => {
    let externalizerCalls = 0;
    const pruner = new ToolResultPruner({
      preserveRecentTurns: 1,
      thresholdBytes: 400,
      softThresholdTokens: 200,
      previewHeadChars: 15,
      previewTailChars: 10,
      externalizer: () => {
        externalizerCalls += 1;
        return ".tau/outputs/should-not-be-called.txt";
      },
    });

    const alreadyExternalized =
      `${"🔥🚀".repeat(160)}\n... [Output externalized: 99999 bytes (500 lines) saved to .tau/outputs/2026-bash-abc.txt. Use \`read\`] ...\n${"✨🎯".repeat(160)}`;

    expect(extractExistingExternalizedPath(alreadyExternalized)).toBe(
      ".tau/outputs/2026-bash-abc.txt"
    );

    const head = sliceCodePointsHead("🔥🚀abc", 2);
    const tail = sliceCodePointsTail("abc🔥🚀", 2);
    expect(head).toBe("🔥🚀");
    expect(tail).toBe("🔥🚀");

    const history: Message[] = [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "run" }] },
      ...makeToolTurn("t1", "bash", alreadyExternalized),
      ...makeToolTurn("t2", "read", "recent small output"),
    ];

    const res = await pruner.project(history);
    expect(res.prunedThisPass).toBe(1);
    expect(externalizerCalls).toBe(0);

    const block1 = res.messages[2]!.content[0]!;
    expect(block1.type).toBe("tool_result");
    if (block1.type === "tool_result") {
      expect(block1.content).toContain(".tau/outputs/2026-bash-abc.txt");
      // Verify no broken UTF-16 lone surrogates in preview
      expect(block1.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(block1.content).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });

  it("integrates with TauAgent ahead of SessionCompactor, preserves lossless JSONL, and resets on compaction", async () => {
    const dir = makeTempDir("tau-pruner-agent-");
    const sessionPath = join(dir, ".tau", "session.jsonl");
    const sessionStore = new JsonlSessionStore(sessionPath);

    const observedToolResultSizes: number[][] = [];
    let callIndex = 0;

    const provider: LLMProvider = {
      name: "mock",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        callIndex += 1;
        const sizes: number[] = [];
        for (const m of params.messages) {
          for (const b of m.content) {
            if (b.type === "tool_result") sizes.push(b.content.length);
          }
        }
        observedToolResultSizes.push(sizes);

        if (callIndex <= 3) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock",
              timestamp: Date.now(),
              usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: callIndex > 1 ? 600 : 0 },
              content: [
                {
                  type: "tool_use",
                  id: `call_${callIndex}`,
                  name: "dump_big",
                  input: { step: callIndex },
                },
              ],
            },
          };
          return;
        }

        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock",
            timestamp: Date.now(),
            usage: { inputTokens: 1200, outputTokens: 40, cacheReadTokens: 800 },
            content: [{ type: "text", text: "all done" }],
          },
        };
      },
    };

    const bigOutput = `HEADER\n${"0123456789abcdef\n".repeat(300)}FOOTER`; // ~5.1 KB
    const dumpBigTool = defineTool({
      name: "dump_big",
      description: "Returns a large deterministic payload",
      readOnly: true,
      parameters: z.object({ step: z.number() }),
      async execute(args) {
        return { content: `[step ${args.step}]\n${bigOutput}` };
      },
    });

    let compactInvocations = 0;
    const compactorProvider: LLMProvider = {
      name: "mock-compact",
      async *stream(): AsyncGenerator<LLMStreamEvent, void, void> {
        compactInvocations += 1;
        yield { type: "text_delta", delta: "Summary checkpoint" };
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock-compact",
            timestamp: Date.now(),
            content: [{ type: "text", text: "Summary checkpoint" }],
          },
        };
      },
    };

    const tracer = new SessionTracer({ sessionId: "test", model: "mock" });
    const agent = new TauAgent({
      provider,
      model: "mock",
      cwd: dir,
      contextWindow: 16_000,
      systemPrompt: "Base prompt",
      tools: [dumpBigTool],
      sessionStore,
      compactor: new SessionCompactor({
        provider: compactorProvider,
        model: "mock-compact",
        // High enough that pruning keeps projected context below compaction,
        // while unpruned 3x 5.1KB (~4400 tok) would have crossed if not pruned.
        maxEstimatedTokens: 4_000,
      }),
      pruner: {
        preserveRecentTurns: 2,
        thresholdBytes: 1024,
        softThresholdTokens: 3_000,
      },
    });

    for await (const ev of agent.run("inspect three steps")) {
      tracer.observe(ev);
    }

    // Call 4 had 3 tool results; call_1 was pruned while call_2 and call_3 stayed full
    expect(observedToolResultSizes).toHaveLength(4);
    const lastCallSizes = observedToolResultSizes[3]!;
    expect(lastCallSizes).toHaveLength(3);
    expect(lastCallSizes[0]!).toBeLessThan(1000);
    expect(lastCallSizes[1]!).toBeGreaterThan(5000);
    expect(lastCallSizes[2]!).toBeGreaterThan(5000);

    // Pruner kept projected tokens under compactor hard watermark
    expect(compactInvocations).toBe(0);

    // Persisted JSONL remains completely lossless (full step 1 content intact on disk)
    const rawJsonl = readFileSync(sessionPath, "utf8");
    expect(rawJsonl).toContain("[step 1]");
    expect(rawJsonl).toContain("0123456789abcdef");

    // Context budget report reflects pruner savings and cache trend
    const budget = agent.inspectContextBudget(tracer);
    expect(budget.prunedToolResults).toBe(1);
    expect(budget.prunerSavedTokens).toBeGreaterThan(500);
    expect(budget.recentCacheTrend.length).toBeGreaterThanOrEqual(3);
    expect(budget.overallCacheHitRate).toBeGreaterThan(0);

    // Explicit compactNow resets pruner anchor cleanly
    await agent.compactNow();
    expect(agent.getPruner()?.getStats().prunedBlockCount).toBe(0);
    expect(agent.getPruner()?.getStats().anchoredPruneCount).toBe(0);
  });
});

describe("inspectContextBudget & SystemPromptSections", () => {
  it("breaks down system prompt sections, tool schemas, messages, and cache hit trend", () => {
    const composed = composeSystemPromptWithSections({
      basePrompt: "You are tau, a coding assistant.",
      projectContext: {
        projectInstructions: "Follow TypeScript strict mode.",
        instructionFiles: ["/repo/AGENTS.md"],
        memoryNotes: "- [2026-12-12] Prefer pnpm.",
        memoryFilePath: "/repo/.tau/memory.md",
      },
      skillsIndex: "## Available Skills\n- demo: Demo skill (use load_skill)",
    });

    // Verify parseSystemPromptSections round-trips a flat composed prompt accurately
    const parsed = parseSystemPromptSections(composed.prompt);
    expect(parsed.basePrompt).toContain("You are tau");
    expect(parsed.projectInstructions).toContain("Follow TypeScript strict mode.");
    expect(parsed.skillsIndex).toContain("Available Skills");
    expect(parsed.projectMemory).toContain("Prefer pnpm.");

    const tracer = new SessionTracer({ sessionId: "ctx", model: "mock" });
    tracer.observe({ type: "turn_start", turnId: "t1" });
    tracer.observe({
      type: "llm_event",
      event: {
        type: "message_done",
        message: {
          role: "assistant",
          model: "mock",
          timestamp: 1,
          usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 },
          content: [{ type: "text", text: "done" }],
        },
      },
    });
    tracer.observe({ type: "turn_end", reason: "completed" });

    const report = inspectContextBudget({
      systemPrompt: composed.prompt,
      systemPromptSections: composed.sections,
      tools: [
        {
          name: "read",
          description: "Read file",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      messages: [
        { role: "user", timestamp: 1, content: [{ type: "text", text: "Hello Tau" }] },
        ...makeToolTurn("u1", "read", "a".repeat(700)),
      ],
      contextWindow: 128_000,
      tracer,
    });

    const byKey = new Map(report.sections.map((s) => [s.key, s]));
    expect(byKey.get("systemPrompt")!.tokens).toBeGreaterThan(0);
    expect(byKey.get("projectInstructions")!.tokens).toBeGreaterThan(0);
    expect(byKey.get("skillsIndex")!.tokens).toBeGreaterThan(0);
    expect(byKey.get("projectMemory")!.tokens).toBeGreaterThan(0);
    expect(byKey.get("toolDefinitions")!.tokens).toBeGreaterThan(0);
    expect(byKey.get("conversationText")!.tokens).toBeGreaterThan(0);
    expect(byKey.get("toolResults")!.tokens).toBe(200);
    expect(report.overallCacheHitRate).toBeCloseTo(0.8, 5);
    expect(report.recentCacheTrend).toEqual([
      { turnIndex: 1, inputTokens: 1000, cacheReadTokens: 800, cacheHitRate: 0.8 },
    ]);

    const formatted = formatContextBudgetReport(report);
    expect(formatted).toContain("Context Window:");
    expect(formatted).toContain("Tool Results");
    expect(formatted).toContain("T1:80%");
  });

  it("tail-overflow guard prunes excess oversized blocks in a single-turn multi-tool batch before compaction", async () => {
    const pruner = new ToolResultPruner({
      preserveRecentTurns: 1,
      thresholdBytes: 512,
      softThresholdTokens: 500,
    });

    const singleTurnBatch: Message[] = [
      { role: "user", timestamp: 1, content: [{ type: "text", text: "Read 3 huge files" }] },
      {
        role: "assistant",
        model: "mock",
        timestamp: 2,
        content: [
          { type: "tool_use", id: "t1", name: "read", input: { path: "a.txt" } },
          { type: "tool_use", id: "t2", name: "read", input: { path: "b.txt" } },
          { type: "tool_use", id: "t3", name: "read", input: { path: "c.txt" } },
        ],
      },
      {
        role: "user",
        timestamp: 3,
        content: [
          { type: "tool_result", toolUseId: "t1", content: "A".repeat(2500), isError: false },
          { type: "tool_result", toolUseId: "t2", content: "B".repeat(2500), isError: false },
          { type: "tool_result", toolUseId: "t3", content: "C".repeat(2500), isError: false },
        ],
      },
    ];

    const proj1 = await pruner.project(singleTurnBatch, { hardThresholdTokens: 1500 });
    expect(proj1.prunedThisPass).toBe(2);
    expect(proj1.estimatedTokens).toBeLessThan(1500);
    const tailMsg = proj1.messages[2]!;
    expect(tailMsg.content[0]?.type === "tool_result" && tailMsg.content[0].content).toContain(
      "[Pruned earlier read result:"
    );
    expect(tailMsg.content[1]?.type === "tool_result" && tailMsg.content[1].content).toContain(
      "[Pruned earlier read result:"
    );
    // Latest oversized block stays verbatim
    expect(tailMsg.content[2]?.type === "tool_result" && tailMsg.content[2].content).toBe(
      "C".repeat(2500)
    );

    // Subsequent turn reuses frozen replacements byte-identically (KV Cache safe)
    const nextTurn: Message[] = [
      ...singleTurnBatch,
      { role: "assistant", model: "mock", timestamp: 4, content: [{ type: "text", text: "ok" }] },
    ];
    const proj2 = await pruner.project(nextTurn, { hardThresholdTokens: 1500 });
    expect(proj2.prunedThisPass).toBe(0);
    expect(proj2.messages[2]).toEqual(proj1.messages[2]);
  });
});
