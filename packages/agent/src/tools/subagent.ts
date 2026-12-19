import { z } from "zod";
import type { LLMProvider, ReasoningEffort, TokenUsage } from "@tau/ai";
import {
  defineTool,
  TauAgent,
  type AgentTool,
  type ToolResultExternalizer,
} from "@tau/core";

const DEFAULT_SUBAGENT_MAX_TURNS = 8;
const MAX_SUBAGENT_TURNS = 15;

export interface SubagentToolOptions {
  readonly provider: LLMProvider;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort;
  /** Strictly read-only tools (e.g. read, glob, grep); non-readOnly or recursive tools are stripped */
  readonly readonlyTools: readonly AgentTool[];
  readonly defaultMaxTurns?: number;
  readonly systemPrompt?: string;
  /** Optional shared output externalizer so subagent pruning spills cleanly */
  readonly externalizer?: ToolResultExternalizer;
  /** Optional callback receiving aggregated subagent token usage without mutating parent active turn state */
  readonly onUsage?: (usage: TokenUsage) => void;
}

const DEFAULT_EXPLORE_SYSTEM_PROMPT =
  "You are a focused read-only codebase exploration subagent for tau. " +
  "Use only the provided read-only tools (glob, grep, read) to investigate the user's question thoroughly and concisely. " +
  "Cite exact relative file paths and line numbers for your findings. " +
  "Do not propose unnecessary speculation; report verified facts directly.";

const exploreParameters = z.object({
  task: z
    .string()
    .min(1)
    .describe("Clear codebase exploration task or question for the isolated read-only subagent"),
  focusPath: z
    .string()
    .optional()
    .describe("Optional relative directory or file path to focus exploration on"),
  maxTurns: z
    .number()
    .int()
    .min(1)
    .max(MAX_SUBAGENT_TURNS)
    .optional()
    .describe(`Maximum subagent reasoning turns (default: ${DEFAULT_SUBAGENT_MAX_TURNS}, max: ${MAX_SUBAGENT_TURNS})`),
});

/**
 * Creates the `delegate_explore` read-only subagent tool.
 * - Spawns an isolated `TauAgent` with a clean context window and strictly read-only tools
 *   (defense-in-depth: filters out any non-readOnly tool and forbids recursive `delegate_explore`).
 * - Cascades parent `AbortSignal` directly to the subagent for immediate cancellation.
 * - Streams concise progress updates back via `ctx.onProgress`.
 */
export function createSubagentTool(
  options: SubagentToolOptions
): AgentTool<typeof exploreParameters> {
  const safeReadOnlyTools = options.readonlyTools.filter(
    (t) => t.readOnly === true && t.name !== "delegate_explore"
  );
  const defaultMaxTurns = Math.min(
    MAX_SUBAGENT_TURNS,
    Math.max(1, options.defaultMaxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS)
  );
  const systemPrompt = options.systemPrompt ?? DEFAULT_EXPLORE_SYSTEM_PROMPT;

  return defineTool({
    name: "delegate_explore",
    description:
      "Delegate a focused read-only codebase exploration or research task to an isolated subagent with its own context window (has read, glob, grep only; cannot modify files or run shell commands). Use this to inspect multiple files or trace architecture without bloating the main conversation context.",
    readOnly: true,
    parameters: exploreParameters,
    async execute(args, ctx) {
      if (ctx.signal.aborted) {
        return {
          content: "Subagent exploration aborted before start.",
          isError: true,
        };
      }

      const maxTurns = args.maxTurns ?? defaultMaxTurns;
      const prompt = args.focusPath
        ? `Focus path: ${args.focusPath}\n\nTask:\n${args.task}`
        : args.task;

      const subAgent = new TauAgent({
        provider: options.provider,
        model: options.model,
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        cwd: ctx.cwd,
        tools: [...safeReadOnlyTools],
        maxTurns,
        systemPrompt,
        ...(options.externalizer ? { pruner: { externalizer: options.externalizer } } : {}),
      });

      let turns = 0;
      let toolCalls = 0;
      let stopReason: string = "completed";
      let lastError: string | undefined;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;

      ctx.onProgress?.(`[explore] started (${safeReadOnlyTools.map((t) => t.name).join(", ") || "no tools"})\n`);

      for await (const event of subAgent.run(prompt, ctx.signal)) {
        switch (event.type) {
          case "turn_start":
            turns += 1;
            break;
          case "tool_start":
            toolCalls += 1;
            ctx.onProgress?.(`[explore] ${event.name} ${JSON.stringify(event.input).slice(0, 100)}\n`);
            break;
          case "llm_event":
            if (event.event.type === "error") {
              lastError = event.event.error.message;
            } else if (event.event.type === "message_done" && event.event.message.usage) {
              inputTokens += event.event.message.usage.inputTokens;
              outputTokens += event.event.message.usage.outputTokens;
              cacheReadTokens += event.event.message.usage.cacheReadTokens ?? 0;
            }
            break;
          case "turn_end":
            stopReason = event.reason;
            break;
          default:
            break;
        }
      }

      const usage: TokenUsage | undefined =
        inputTokens > 0 || outputTokens > 0
          ? {
              inputTokens,
              outputTokens,
              ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
            }
          : undefined;
      if (usage) {
        options.onUsage?.(usage);
      }

      if (ctx.signal.aborted || stopReason === "aborted") {
        return {
          content: "Subagent exploration aborted.",
          isError: true,
          details: { turns, toolCalls, stopReason: "aborted" },
        };
      }

      if (stopReason === "error") {
        return {
          content: `Subagent exploration failed: ${lastError ?? "LLM stream error"}`,
          isError: true,
          details: { turns, toolCalls, stopReason },
        };
      }

      // Extract final assistant text message from subagent transcript
      const messages = subAgent.getMessages();
      let summary = "";
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (!msg || msg.role !== "assistant") continue;
        const text = msg.content
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text) {
          summary = text;
          break;
        }
      }

      ctx.onProgress?.(`[explore] finished (${turns} turn(s), ${toolCalls} tool call(s), ${stopReason})\n`);

      if (!summary) {
        summary =
          stopReason === "max_turns"
            ? "Subagent reached maxTurns before producing a final summary."
            : stopReason === "doom_loop"
              ? "Subagent stopped due to repeated identical tool calls (doom-loop)."
              : "(Subagent produced no summary)";
      }

      const header = `[delegate_explore | ${turns} turn(s), ${toolCalls} tool call(s), stopReason=${stopReason}]`;
      return {
        content: `${header}\n${summary}`,
        isError: stopReason === "doom_loop",
        details: {
          turns,
          toolCalls,
          stopReason,
          ...(usage ? { usage } : {}),
        },
      };
    },
  });
}
