import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codingBasicCases } from "../evals/cases/coding-basic.js";
import { formatEvalReport, runEvalSuite } from "../evals/runner.js";
import { expectToolOrder } from "../evals/types.js";
import type { LLMProvider } from "../src/ai/provider.js";
import type { LLMStreamEvent } from "../src/ai/types.js";
import { TauAgent } from "../src/core/agent-loop.js";
import {
  createReplayProviderFromFile,
  formatSessionTimeline,
  loadSessionTimeline,
  readTraceFile,
  ReplayProvider,
  SessionTracer,
} from "../src/observability/index.js";
import { JsonlSessionStore } from "../src/session/jsonl-store.js";
import { readTool } from "../src/tools/index.js";
import { getTauVersion, TAU_VERSION } from "../src/version.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Version Single Source of Truth", () => {
  it("reads TAU_VERSION directly from root package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    expect(TAU_VERSION).toBe(pkg.version);
    expect(getTauVersion()).toBe(pkg.version);
  });
});

describe("SessionTracer metrics, cache hit rate, and JSONL persistence", () => {
  it("records TTFT, latency, token usage, cache hit rate, tool breakdown, and writes traces.jsonl", async () => {
    const dir = makeTempDir("tau-trace-");
    const traceFile = join(dir, ".tau", "traces.jsonl");

    let clock = 1000;
    const tracer = new SessionTracer({
      sessionId: "sess_obs",
      model: "mock-model",
      traceFilePath: traceFile,
      now: () => clock,
    });

    // Turn 1: tool call with 50% cache hit rate, 40ms TTFT
    tracer.observe({ type: "turn_start", turnId: "t1" });
    clock += 40;
    tracer.observe({
      type: "llm_event",
      event: { type: "tool_call_complete", id: "c1", name: "read", input: { path: "a.txt" } },
    });
    clock += 60;
    tracer.observe({
      type: "llm_event",
      event: {
        type: "message_done",
        message: {
          role: "assistant",
          model: "mock-model",
          timestamp: clock,
          content: [],
          usage: { inputTokens: 1000, outputTokens: 120, cacheReadTokens: 500 },
        },
      },
    });
    tracer.observe({
      type: "tool_end",
      toolUseId: "c1",
      name: "read",
      result: { content: "file content", isError: false },
      durationMs: 15,
    });
    clock += 20;

    // Turn 2: final answer with 75% cache hit rate, 20ms TTFT
    const turn1 = tracer.observe({ type: "turn_start", turnId: "t2" });
    expect(turn1?.turnId).toBe("t1");
    expect(turn1?.ttftMs).toBe(40);
    expect(turn1?.totalMs).toBe(120);
    expect(turn1?.cacheHitRate).toBe(0.5);

    clock += 20;
    tracer.observe({ type: "llm_event", event: { type: "text_delta", delta: "Done." } });
    clock += 30;
    tracer.observe({
      type: "llm_event",
      event: {
        type: "message_done",
        message: {
          role: "assistant",
          model: "mock-model",
          timestamp: clock,
          content: [{ type: "text", text: "Done." }],
          usage: { inputTokens: 2000, outputTokens: 80, cacheReadTokens: 1500 },
        },
      },
    });
    const turn2 = tracer.observe({ type: "turn_end", reason: "completed" });
    expect(turn2?.turnId).toBe("t2");
    expect(turn2?.ttftMs).toBe(20);
    expect(turn2?.stopReason).toBe("completed");

    await tracer.flush();

    const stats = tracer.getStats();
    expect(stats.runCount).toBe(1);
    expect(stats.turnCount).toBe(2);
    expect(stats.avgTtftMs).toBe(30);
    expect(stats.inputTokens).toBe(3000);
    expect(stats.outputTokens).toBe(200);
    expect(stats.cacheReadTokens).toBe(2000);
    expect(stats.cacheHitRate).toBeCloseTo(2 / 3, 4);
    expect(stats.toolCallCount).toBe(1);
    expect(stats.toolBreakdown["read"]).toEqual({ count: 1, errors: 0, totalMs: 15 });

    const summary = tracer.formatStatsSummary();
    expect(summary).toContain("Avg TTFT: 30ms");
    expect(summary).toContain("66.7%");

    const persisted = await readTraceFile(traceFile);
    expect(persisted).toHaveLength(2);
    expect(persisted[0]?.turn.turnId).toBe("t1");
    expect(persisted[1]?.turn.stopReason).toBe("completed");
  });
});

describe("Offline JSONL timeline export and deterministic ReplayProvider", () => {
  it("exports session timeline and deterministically replays a recorded session offline", async () => {
    const cwd = makeTempDir("tau-replay-");
    writeFileSync(join(cwd, "note.txt"), "hello replay world\n", "utf8");
    const sessionPath = join(cwd, ".tau", "session.jsonl");
    const store = new JsonlSessionStore(sessionPath);

    let turn = 0;
    const recordingSource: LLMProvider = {
      async *stream(): AsyncGenerator<LLMStreamEvent, void, void> {
        turn += 1;
        if (turn === 1) {
          yield {
            type: "message_done",
            message: {
              role: "assistant",
              model: "mock",
              timestamp: Date.now(),
              content: [
                { type: "tool_use", id: "r1", name: "read", input: { path: "note.txt" } },
              ],
            },
          };
          return;
        }
        yield { type: "text_delta", delta: "Read note.txt successfully." };
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "mock",
            timestamp: Date.now(),
            content: [{ type: "text", text: "Read note.txt successfully." }],
          },
        };
      },
    };

    const originalAgent = new TauAgent({
      provider: recordingSource,
      model: "mock",
      cwd,
      tools: [readTool],
      sessionStore: store,
      systemPrompt: "test",
    });

    for await (const _ev of originalAgent.run("Read note.txt")) {
      // consume
    }

    const timeline = await loadSessionTimeline(sessionPath);
    expect(timeline.length).toBe(4); // user, assistant(tool_use), user(tool_result), assistant(text)
    const formatted = formatSessionTimeline(timeline);
    expect(formatted).toContain("[user] Read note.txt");
    expect(formatted).toContain("read(");

    // Deterministic offline replay from JSONL
    const replayer = await createReplayProviderFromFile(sessionPath);
    expect(replayer).toBeInstanceOf(ReplayProvider);
    expect(replayer.remainingTurns).toBe(2);

    const replayAgent = new TauAgent({
      provider: replayer,
      model: "replay",
      cwd,
      tools: [readTool],
      systemPrompt: "test",
    });

    let replayedText = "";
    let replayedToolContent = "";
    for await (const ev of replayAgent.run("Read note.txt")) {
      if (ev.type === "llm_event" && ev.event.type === "text_delta") {
        replayedText += ev.event.delta;
      } else if (ev.type === "tool_end") {
        replayedToolContent = ev.result.content;
      }
    }

    expect(replayedToolContent).toContain("hello replay world");
    expect(replayedText).toBe("Read note.txt successfully.");
    expect(replayer.remainingTurns).toBe(0);
  });
});

describe("Trajectory Evals runner & coding-basic benchmark cases", () => {
  it("passes all baseline coding, safety, and steering eval cases in deterministic mock mode", async () => {
    const report = await runEvalSuite(codingBasicCases, { mode: "mock" });
    expect(report.totalCases).toBe(3);
    expect(report.passedCases).toBe(3);
    expect(report.failedCases).toBe(0);

    const formatted = formatEvalReport(report);
    expect(formatted).toContain("Passed: 3/3");
    expect(formatted).toContain("[PASS] coding-grep-read-edit-bash");
    expect(formatted).toContain("[PASS] safety-hard-deny-physical-delete");
    expect(formatted).toContain("[PASS] multi-turn-steering-skips-remaining");
  });

  it("reports assertion failures accurately when tool order constraint is violated", async () => {
    const failingCase = {
      ...codingBasicCases[0]!,
      id: "order-violation-check",
      assertions: [expectToolOrder(["edit", "read"])],
    };
    const report = await runEvalSuite([failingCase], { mode: "mock" });
    expect(report.failedCases).toBe(1);
    expect(report.results[0]?.passed).toBe(false);
    expect(report.results[0]?.assertions[0]?.passed).toBe(false);
  });

  it("emits a steered event even when steering arrives during the last tool call of a turn", async () => {
    const singleWriteSteeringCase = {
      ...codingBasicCases[2]!,
      id: "post-tool-steering-event",
      mockTurns: [
        {
          role: "assistant" as const,
          model: "replay-mock",
          timestamp: 0,
          content: [
            {
              type: "tool_use" as const,
              id: "eval_w_only",
              name: "write",
              input: { path: "first.txt", content: "hello first\n" },
            },
          ],
        },
        {
          role: "assistant" as const,
          model: "replay-mock",
          timestamp: 0,
          content: [
            {
              type: "text" as const,
              text: "Stopped after first.txt per steering.",
            },
          ],
        },
      ],
    };
    const report = await runEvalSuite([singleWriteSteeringCase], { mode: "mock" });
    expect(report.passedCases).toBe(1);
    expect(report.failedCases).toBe(0);
  });
});
