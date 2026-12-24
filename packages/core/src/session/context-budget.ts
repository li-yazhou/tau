import { findActiveUserTurnStartIndex, type JSONSchemaToolDef, type Message } from "@tau/ai";
import type { SessionTracer } from "../observability/tracer.js";
import {
  estimateMessagesTokens,
  estimateTextTokens,
  estimateToolsTokens,
} from "./compactor.js";
import { parseSystemPromptSections, type SystemPromptSections } from "./memory.js";
import type { PrunerStats } from "./pruner.js";

export type ContextBudgetSectionKey =
  | "systemPrompt"
  | "projectInstructions"
  | "projectMemory"
  | "skillsIndex"
  | "toolDefinitions"
  | "conversationText"
  | "toolResults";

export interface ContextBudgetSection {
  readonly key: ContextBudgetSectionKey;
  readonly label: string;
  readonly tokens: number;
  readonly percentOfWindow: number;
  readonly percentOfTotal: number;
}

export interface CacheTrendPoint {
  readonly turnIndex: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheHitRate: number;
}

export interface ContextBudgetReport {
  readonly contextWindow: number;
  /** Total estimated tokens sent to the LLM (after active tool-result pruning) */
  readonly totalEstimatedTokens: number;
  /** Fraction of `contextWindow` currently occupied (0..n) */
  readonly usageRatio: number;
  /** Estimated tokens of messages before pruning */
  readonly rawMessagesTokens: number;
  /** Estimated tokens currently saved by ToolResultPruner */
  readonly prunerSavedTokens: number;
  /** Number of tool_result blocks currently pruned in the projected prefix */
  readonly prunedToolResults: number;
  readonly messageCount: number;
  readonly toolCount: number;
  readonly sections: readonly ContextBudgetSection[];
  /** Recent per-turn prompt cache hit rates (up to 6 most recent turns) */
  readonly recentCacheTrend: readonly CacheTrendPoint[];
  /** Cumulative prompt cache hit rate across all recorded turns (null when no turns yet) */
  readonly overallCacheHitRate: number | null;
}

export interface InspectContextBudgetParams {
  readonly systemPrompt: string;
  readonly systemPromptSections?: SystemPromptSections;
  /** Optional dynamic addendum appended to the system prompt (e.g. Plan Mode instructions) */
  readonly systemPromptAddendum?: string;
  readonly tools: readonly JSONSchemaToolDef[];
  /** Raw in-memory conversation messages */
  readonly messages: readonly Message[];
  /** Projected messages actually sent to the LLM (when ToolResultPruner is active) */
  readonly projectedMessages?: readonly Message[];
  readonly prunerStats?: PrunerStats;
  readonly contextWindow: number;
  readonly tracer?: SessionTracer;
}

function estimateConversationAndToolResultTokens(messages: readonly Message[]): {
  readonly conversationText: number;
  readonly toolResults: number;
} {
  const activeUserTurnStart = findActiveUserTurnStartIndex(messages);
  let conversationChars = 0;
  let toolResultChars = 0;

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const msg = messages[msgIndex]!;
    for (const block of msg.content) {
      switch (block.type) {
        case "text":
          conversationChars += block.text.length;
          break;
        case "thinking":
          if (msgIndex > activeUserTurnStart) {
            conversationChars += block.thinking.length;
          }
          break;
        case "tool_use":
          conversationChars += block.name.length + JSON.stringify(block.input).length;
          break;
        case "tool_result":
          toolResultChars += block.content.length;
          break;
        case "image":
          conversationChars += 3500;
          break;
      }
    }
  }

  return {
    conversationText: Math.ceil(conversationChars / 3.5),
    toolResults: Math.ceil(toolResultChars / 3.5),
  };
}

/**
 * Inspects the current context window budget breakdown across static prompt sections,
 * tool schemas, conversation text, tool results, pruner savings, and recent cache hit rates.
 */
export function inspectContextBudget(params: InspectContextBudgetParams): ContextBudgetReport {
  const contextWindow = Math.max(1, Math.floor(params.contextWindow));
  const resolvedSections =
    params.systemPromptSections ?? parseSystemPromptSections(params.systemPrompt);

  const addendumTokens = params.systemPromptAddendum
    ? estimateTextTokens(params.systemPromptAddendum)
    : 0;
  const systemPromptTokens = estimateTextTokens(resolvedSections.basePrompt) + addendumTokens;
  const projectInstructionsTokens = estimateTextTokens(resolvedSections.projectInstructions);
  const projectMemoryTokens = estimateTextTokens(resolvedSections.projectMemory);
  const skillsIndexTokens = estimateTextTokens(resolvedSections.skillsIndex);
  const toolDefinitionsTokens = estimateToolsTokens(params.tools);

  const effectiveMessages = params.projectedMessages ?? params.messages;
  const { conversationText, toolResults } = estimateConversationAndToolResultTokens(
    effectiveMessages
  );

  const rawEntries: Array<{
    readonly key: ContextBudgetSectionKey;
    readonly label: string;
    readonly tokens: number;
  }> = [
    { key: "systemPrompt", label: "System Prompt", tokens: systemPromptTokens },
    { key: "projectInstructions", label: "Project Instructions", tokens: projectInstructionsTokens },
    { key: "skillsIndex", label: "Skills Index", tokens: skillsIndexTokens },
    { key: "projectMemory", label: "Project Memory", tokens: projectMemoryTokens },
    { key: "toolDefinitions", label: "Tool Schemas", tokens: toolDefinitionsTokens },
    { key: "conversationText", label: "Conversation", tokens: conversationText },
    { key: "toolResults", label: "Tool Results", tokens: toolResults },
  ];

  const totalEstimatedTokens = rawEntries.reduce((sum, item) => sum + item.tokens, 0);
  const rawMessagesTokens = estimateMessagesTokens(params.messages);
  const projectedMessagesTokens = estimateMessagesTokens(effectiveMessages);
  const prunerSavedTokens =
    params.prunerStats?.savedEstimatedTokens ??
    Math.max(0, rawMessagesTokens - projectedMessagesTokens);
  const prunedToolResults = params.prunerStats?.prunedBlockCount ?? 0;

  const sections: ContextBudgetSection[] = rawEntries.map((entry) => ({
    key: entry.key,
    label: entry.label,
    tokens: entry.tokens,
    percentOfWindow: entry.tokens / contextWindow,
    percentOfTotal: totalEstimatedTokens > 0 ? entry.tokens / totalEstimatedTokens : 0,
  }));

  const turns = params.tracer?.getTurns() ?? [];
  const recentSlice = turns.slice(-6);
  const startIdx = Math.max(0, turns.length - recentSlice.length);
  const recentCacheTrend: CacheTrendPoint[] = recentSlice.map((turn, idx) => ({
    turnIndex: startIdx + idx + 1,
    inputTokens: turn.inputTokens,
    cacheReadTokens: turn.cacheReadTokens,
    cacheHitRate: turn.cacheHitRate,
  }));

  const overallCacheHitRate =
    turns.length > 0 && params.tracer ? params.tracer.getStats().cacheHitRate : null;

  return {
    contextWindow,
    totalEstimatedTokens,
    usageRatio: totalEstimatedTokens / contextWindow,
    rawMessagesTokens,
    prunerSavedTokens,
    prunedToolResults,
    messageCount: params.messages.length,
    toolCount: params.tools.length,
    sections,
    recentCacheTrend,
    overallCacheHitRate,
  };
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function renderAsciiBar(ratio: number, width = 28): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `[${"#".repeat(filled)}${"-".repeat(Math.max(0, width - filled))}]`;
}

/**
 * Formats a `ContextBudgetReport` as a compact multi-line breakdown for CLI/TUI output.
 */
export function formatContextBudgetReport(report: ContextBudgetReport): string {
  const pct = `${(report.usageRatio * 100).toFixed(1)}%`;
  const lines: string[] = [
    `Context Window: ${formatCompactTokens(report.totalEstimatedTokens)} / ${formatCompactTokens(report.contextWindow)} tokens (${pct}) ${renderAsciiBar(report.usageRatio)}`,
    `Messages: ${report.messageCount} | Tools: ${report.toolCount}${
      report.prunedToolResults > 0
        ? ` | Pruned: ${report.prunedToolResults} result(s) (-${formatCompactTokens(report.prunerSavedTokens)} tok)`
        : ""
    }`,
  ];

  for (const sec of report.sections) {
    if (sec.tokens === 0) continue;
    const winPct = `${(sec.percentOfWindow * 100).toFixed(1)}%`;
    const sharePct = `${(sec.percentOfTotal * 100).toFixed(0)}%`;
    lines.push(
      `  - ${sec.label.padEnd(20, " ")} ${formatCompactTokens(sec.tokens).padStart(7, " ")} tok  (${winPct.padStart(5, " ")} win · ${sharePct.padStart(3, " ")} share)`
    );
  }

  if (report.recentCacheTrend.length > 0) {
    const overall =
      report.overallCacheHitRate !== null
        ? `${(report.overallCacheHitRate * 100).toFixed(1)}%`
        : "n/a";
    const trend = report.recentCacheTrend
      .map((pt) => `T${pt.turnIndex}:${(pt.cacheHitRate * 100).toFixed(0)}%`)
      .join(" -> ");
    lines.push(`Prompt Cache Hit Rate: overall ${overall} | recent: ${trend}`);
  } else {
    lines.push("Prompt Cache Hit Rate: n/a (no turns recorded yet)");
  }

  return lines.join("\n");
}
