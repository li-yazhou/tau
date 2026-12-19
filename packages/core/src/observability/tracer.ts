import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentEvent } from "../core/types.js";
import type {
  SessionStats,
  ToolBreakdownStats,
  ToolMetrics,
  TraceRecord,
  TurnMetrics,
  TurnStopReason,
} from "./types.js";

export interface SessionTracerOptions {
  readonly sessionId?: string;
  readonly model?: string;
  /** Optional JSONL file path (e.g. `.tau/traces.jsonl`) to persist per-turn traces */
  readonly traceFilePath?: string;
  /** Injectable clock for deterministic unit tests (default: Date.now) */
  readonly now?: () => number;
}

interface ActiveTurnState {
  readonly turnId: string;
  readonly startedAt: number;
  firstTokenAt: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  readonly toolCalls: ToolMetrics[];
}

/**
 * Passively observes `AgentEvent` streams to compute per-turn TTFT, latency,
 * token usage, prompt cache hit rate, and tool timings, optionally appending
 * structured JSONL records to `.tau/traces.jsonl`.
 */
export class SessionTracer {
  private readonly sessionId: string;
  private model: string;
  private readonly traceFilePath?: string;
  private readonly now: () => number;
  private readonly turns: TurnMetrics[] = [];
  private activeTurn: ActiveTurnState | null = null;
  private runCount = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: SessionTracerOptions = {}) {
    this.sessionId = options.sessionId ?? "default";
    this.model = options.model ?? "unknown";
    if (options.traceFilePath) {
      this.traceFilePath = options.traceFilePath;
    }
    this.now = options.now ?? (() => Date.now());
  }

  setModel(model: string): void {
    this.model = model;
  }

  /**
   * Feeds a single `AgentEvent` into the tracer.
   * Returns a finalized `TurnMetrics` whenever a turn completes (on next `turn_start` or `turn_end`).
   */
  observe(event: AgentEvent): TurnMetrics | null {
    switch (event.type) {
      case "turn_start": {
        let finalized: TurnMetrics | null = null;
        if (this.activeTurn) {
          finalized = this.finalizeActiveTurn();
        }
        this.activeTurn = {
          turnId: event.turnId,
          startedAt: this.now(),
          firstTokenAt: null,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          toolCalls: [],
        };
        return finalized;
      }

      case "llm_event": {
        if (!this.activeTurn) return null;
        const ev = event.event;
        if (
          this.activeTurn.firstTokenAt === null &&
          (ev.type === "text_delta" ||
            ev.type === "thinking_delta" ||
            ev.type === "tool_call_complete" ||
            ev.type === "message_done")
        ) {
          this.activeTurn.firstTokenAt = this.now();
        }
        if (ev.type === "message_done") {
          if (ev.message.model) {
            this.model = ev.message.model;
          }
          if (ev.message.usage) {
            this.activeTurn.inputTokens += ev.message.usage.inputTokens;
            this.activeTurn.outputTokens += ev.message.usage.outputTokens;
            this.activeTurn.cacheReadTokens += ev.message.usage.cacheReadTokens ?? 0;
          }
        }
        return null;
      }

      case "tool_end": {
        if (!this.activeTurn) return null;
        this.activeTurn.toolCalls.push({
          toolUseId: event.toolUseId,
          name: event.name,
          durationMs: event.durationMs,
          isError: Boolean(event.result.isError),
        });
        return null;
      }

      case "turn_end": {
        this.runCount += 1;
        if (!this.activeTurn) return null;
        return this.finalizeActiveTurn(event.reason);
      }

      default:
        return null;
    }
  }

  getTurns(): readonly TurnMetrics[] {
    return this.turns;
  }

  getStats(): SessionStats {
    let totalMs = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let toolCallCount = 0;
    let toolErrorCount = 0;
    const breakdown = Object.create(null) as Record<
      string,
      { count: number; errors: number; totalMs: number }
    >;

    for (const turn of this.turns) {
      totalMs += turn.totalMs;
      if (turn.ttftMs !== null) {
        ttftSum += turn.ttftMs;
        ttftCount += 1;
      }
      inputTokens += turn.inputTokens;
      outputTokens += turn.outputTokens;
      cacheReadTokens += turn.cacheReadTokens;

      for (const tc of turn.toolCalls) {
        toolCallCount += 1;
        if (tc.isError) toolErrorCount += 1;
        const bucket = breakdown[tc.name] ?? { count: 0, errors: 0, totalMs: 0 };
        bucket.count += 1;
        if (tc.isError) bucket.errors += 1;
        bucket.totalMs += tc.durationMs;
        breakdown[tc.name] = bucket;
      }
    }

    const cacheHitRate =
      inputTokens > 0 ? Math.min(1, Math.max(0, cacheReadTokens / inputTokens)) : 0;
    const avgTtftMs = ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null;

    return {
      runCount: this.runCount,
      turnCount: this.turns.length,
      totalMs,
      avgTtftMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheHitRate,
      toolCallCount,
      toolErrorCount,
      toolBreakdown: breakdown as Readonly<Record<string, ToolBreakdownStats>>,
    };
  }

  formatStatsSummary(): string {
    const s = this.getStats();
    if (s.turnCount === 0) {
      return "No turns recorded in this session yet.";
    }
    const cachePct = `${(s.cacheHitRate * 100).toFixed(1)}%`;
    const ttftText = s.avgTtftMs !== null ? `${s.avgTtftMs}ms` : "n/a";
    const lines = [
      `Runs: ${s.runCount} | LLM Turns: ${s.turnCount} | Total Time: ${s.totalMs}ms | Avg TTFT: ${ttftText}`,
      `Tokens: in=${s.inputTokens} | out=${s.outputTokens} | cache_read=${s.cacheReadTokens} (${cachePct})`,
      `Tools: ${s.toolCallCount} call(s), ${s.toolErrorCount} error(s)`,
    ];
    const toolNames = Object.keys(s.toolBreakdown).sort();
    if (toolNames.length > 0) {
      const details = toolNames
        .map((name) => {
          const b = s.toolBreakdown[name]!;
          return `${name}(${b.count}${b.errors > 0 ? `/${b.errors}err` : ""}, ${b.totalMs}ms)`;
        })
        .join(", ");
      lines.push(`Breakdown: ${details}`);
    }
    return lines.join("\n");
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  private finalizeActiveTurn(stopReason?: TurnStopReason): TurnMetrics {
    const current = this.activeTurn!;
    this.activeTurn = null;
    const finishedAt = this.now();
    const totalMs = Math.max(0, finishedAt - current.startedAt);
    const ttftMs =
      current.firstTokenAt !== null ? Math.max(0, current.firstTokenAt - current.startedAt) : null;
    const cacheHitRate =
      current.inputTokens > 0
        ? Math.min(1, Math.max(0, current.cacheReadTokens / current.inputTokens))
        : 0;

    const metrics: TurnMetrics = {
      turnId: current.turnId,
      startedAt: current.startedAt,
      finishedAt,
      ttftMs,
      totalMs,
      inputTokens: current.inputTokens,
      outputTokens: current.outputTokens,
      cacheReadTokens: current.cacheReadTokens,
      cacheHitRate,
      toolCalls: [...current.toolCalls],
      ...(stopReason ? { stopReason } : {}),
    };

    this.turns.push(metrics);

    if (this.traceFilePath) {
      const record: TraceRecord = {
        version: 1,
        sessionId: this.sessionId,
        model: this.model,
        recordedAt: finishedAt,
        turn: metrics,
      };
      this.enqueueWrite(this.traceFilePath, record);
    }

    return metrics;
  }

  private enqueueWrite(filePath: string, record: TraceRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        await appendFile(filePath, line, "utf8");
      })
      .catch(() => {
        // Never crash the main loop on trace persistence IO failure
      });
  }
}

/**
 * Reads persisted JSONL trace records, tolerating blank or truncated trailing lines.
 */
export async function readTraceFile(filePath: string): Promise<TraceRecord[]> {
  if (!existsSync(filePath)) {
    return [];
  }
  const raw = await readFile(filePath, "utf8");
  const records: TraceRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<TraceRecord>;
      if (parsed && parsed.version === 1 && parsed.turn) {
        records.push(parsed as TraceRecord);
      }
    } catch {
      // Ignore partial/corrupted trailing line
    }
  }
  return records;
}
