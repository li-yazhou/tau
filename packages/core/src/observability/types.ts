import type { AgentEvent } from "../core/types.js";

export type TurnStopReason = Extract<AgentEvent, { type: "turn_end" }>["reason"];

export interface ToolMetrics {
  readonly toolUseId: string;
  readonly name: string;
  readonly durationMs: number;
  readonly isError: boolean;
}

export interface TurnMetrics {
  readonly turnId: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  /** Time to first token / tool call in ms (null if no output arrived) */
  readonly ttftMs: number | null;
  readonly totalMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  /** Ratio in [0, 1]: cacheReadTokens / inputTokens */
  readonly cacheHitRate: number;
  readonly toolCalls: readonly ToolMetrics[];
  readonly stopReason?: TurnStopReason;
}

export interface ToolBreakdownStats {
  readonly count: number;
  readonly errors: number;
  readonly totalMs: number;
}

export interface SessionStats {
  readonly runCount: number;
  readonly turnCount: number;
  readonly totalMs: number;
  readonly avgTtftMs: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheHitRate: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  readonly toolBreakdown: Readonly<Record<string, ToolBreakdownStats>>;
}

export interface TraceRecord {
  readonly version: 1;
  readonly sessionId: string;
  readonly model: string;
  readonly recordedAt: number;
  readonly turn: TurnMetrics;
}

export interface ReplayTimelineStep {
  readonly index: number;
  readonly entryId: string;
  readonly parentId: string | null;
  readonly timestamp: number;
  readonly type: "message" | "compaction" | "branch_label" | "model_change";
  readonly role?: "user" | "assistant";
  readonly textPreview: string;
  readonly toolUses?: readonly string[];
  readonly toolResults?: ReadonlyArray<{ readonly toolUseId: string; readonly isError: boolean }>;
}
