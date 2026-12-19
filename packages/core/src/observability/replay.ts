import type { LLMProvider, LLMStreamEvent, LLMStreamParams, Message } from "@tau/ai";
import { JsonlSessionStore } from "../session/jsonl-store.js";
import type { SessionEntry } from "../session/types.js";
import type { ReplayTimelineStep } from "./types.js";

/**
 * Converts a sequence of `SessionEntry` nodes into a structured timeline for inspection.
 */
export function exportSessionTimeline(entries: readonly SessionEntry[]): ReplayTimelineStep[] {
  return entries.map((entry, index) => {
    if (entry.type === "compaction") {
      return {
        index,
        entryId: entry.id,
        parentId: entry.parentId,
        timestamp: entry.timestamp,
        type: "compaction",
        textPreview: entry.summary.replace(/\s+/g, " ").trim().slice(0, 120),
      };
    }

    if (entry.type === "branch_label") {
      return {
        index,
        entryId: entry.id,
        parentId: entry.parentId,
        timestamp: entry.timestamp,
        type: "branch_label",
        textPreview: entry.label,
      };
    }

    if (entry.type === "model_change") {
      return {
        index,
        entryId: entry.id,
        parentId: entry.parentId,
        timestamp: entry.timestamp,
        type: "model_change",
        textPreview: `model -> ${entry.profile ? `${entry.profile} (${entry.model})` : entry.model}`,
      };
    }

    const msg = entry.message;
    const textParts: string[] = [];
    const toolUses: string[] = [];
    const toolResults: Array<{ toolUseId: string; isError: boolean }> = [];

    for (const block of msg.content) {
      if (block.type === "text") {
        textParts.push(block.text);
      } else if (block.type === "image") {
        textParts.push(`[image: ${block.sourcePath ?? block.attachmentId ?? block.mimeType}]`);
      } else if (block.type === "tool_use") {
        toolUses.push(`${block.name}(${JSON.stringify(block.input).slice(0, 60)})`);
      } else if (block.type === "tool_result") {
        toolResults.push({ toolUseId: block.toolUseId, isError: block.isError });
      }
    }

    const textPreview =
      textParts.join(" ").replace(/\s+/g, " ").trim().slice(0, 120) ||
      (toolUses.length > 0
        ? `[tool_use: ${toolUses.join(", ")}]`
        : toolResults.length > 0
          ? `[tool_result: ${toolResults.length} block(s)]`
          : "(empty)");

    return {
      index,
      entryId: entry.id,
      parentId: entry.parentId,
      timestamp: entry.timestamp,
      type: "message",
      role: msg.role,
      textPreview,
      ...(toolUses.length > 0 ? { toolUses } : {}),
      ...(toolResults.length > 0 ? { toolResults } : {}),
    };
  });
}

export function formatSessionTimeline(steps: readonly ReplayTimelineStep[]): string {
  if (steps.length === 0) {
    return "(empty timeline)";
  }
  return steps
    .map((step) => {
      const tag = step.type === "message" ? step.role ?? "message" : step.type.toUpperCase();
      const parentShort = step.parentId ? step.parentId.slice(0, 8) : "root    ";
      return `#${step.index + 1} ${step.entryId.slice(0, 8)} <- ${parentShort} [${tag}] ${step.textPreview}`;
    })
    .join("\n");
}

export async function loadSessionTimeline(jsonlPath: string): Promise<ReplayTimelineStep[]> {
  const store = new JsonlSessionStore(jsonlPath);
  const entries = await store.getAll();
  return exportSessionTimeline(entries);
}

/**
 * Deterministic offline `LLMProvider` that replays recorded assistant messages
 * turn-by-turn without making any network calls. Ideal for re-running captured
 * sessions against updated tool code or security policies.
 */
export class ReplayProvider implements LLMProvider {
  readonly name = "replay";
  private readonly assistantTurns: ReadonlyArray<Extract<Message, { role: "assistant" }>>;
  private cursor = 0;

  constructor(assistantTurns: ReadonlyArray<Extract<Message, { role: "assistant" }>>) {
    this.assistantTurns = [...assistantTurns];
  }

  get remainingTurns(): number {
    return Math.max(0, this.assistantTurns.length - this.cursor);
  }

  reset(): void {
    this.cursor = 0;
  }

  async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
    if (params.signal.aborted) {
      return;
    }

    const next = this.assistantTurns[this.cursor++];
    if (!next) {
      yield {
        type: "error",
        error: new Error(
          `ReplayProvider exhausted after ${this.assistantTurns.length} recorded assistant turn(s)`
        ),
      };
      return;
    }

    for (const block of next.content) {
      if (params.signal.aborted) return;
      if (block.type === "thinking" && block.thinking) {
        yield { type: "thinking_delta", delta: block.thinking };
      } else if (block.type === "text" && block.text) {
        yield { type: "text_delta", delta: block.text };
      } else if (block.type === "tool_use") {
        yield {
          type: "tool_call_complete",
          id: block.id,
          name: block.name,
          input: block.input,
        };
      }
    }

    yield {
      type: "message_done",
      message: {
        role: "assistant",
        model: next.model || params.model,
        content: [...next.content],
        usage: next.usage ?? {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
        },
        timestamp: Date.now(),
      },
    };
  }
}

/**
 * Builds a deterministic `ReplayProvider` from a persisted `.tau/session.jsonl` file,
 * extracting assistant messages along the target branch (or latest message entry).
 */
export async function createReplayProviderFromFile(
  jsonlPath: string,
  leafId?: string
): Promise<ReplayProvider> {
  const store = new JsonlSessionStore(jsonlPath);
  const entries = await store.getAll();

  let targetLeafId = leafId ?? null;
  if (targetLeafId === null) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (
        entry &&
        (entry.type === "message" || entry.type === "compaction" || entry.type === "model_change")
      ) {
        targetLeafId = entry.id;
        break;
      }
    }
  }

  const branchMessages = targetLeafId ? await store.buildContext(targetLeafId) : [];
  const assistantTurns = branchMessages.filter(
    (m): m is Extract<Message, { role: "assistant" }> => m.role === "assistant"
  );
  return new ReplayProvider(assistantTurns);
}
