import type { Message, ReasoningEffort, TauErrorCode } from "@tau/ai";
import type { AgentEvent, ExecutionMode, SessionEntry, SessionStats } from "@tau/core";
import type {
  ModelProfileInfo,
  PendingApprovalSnapshot,
  PendingAskSnapshot,
  TodoItem,
} from "@tau/agent";

export interface LiveToolActivity {
  readonly toolUseId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly status: "running" | "done" | "error";
  readonly startedAt: number;
  readonly durationMs?: number;
  readonly progress: string;
  readonly resultContent?: string;
}

export interface LiveActivitySnapshot {
  readonly turnId: string;
  readonly startedAt: number;
  readonly streamingText: string;
  readonly streamingThinking: string;
  readonly tools: readonly LiveToolActivity[];
}

export interface SessionSnapshot {
  readonly sessionId: string;
  readonly running: boolean;
  readonly mode: ExecutionMode;
  readonly leafId: string | null;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportsImages?: boolean;
  readonly profiles?: readonly ModelProfileInfo[];
  readonly cwd: string;
  readonly messages: readonly Message[];
  readonly tree: readonly SessionEntry[];
  readonly pendingApprovals: readonly PendingApprovalSnapshot[];
  readonly pendingQuestions: readonly PendingAskSnapshot[];
  readonly todos: readonly TodoItem[];
  readonly grants: readonly string[];
  readonly stats: SessionStats;
  readonly liveActivity: LiveActivitySnapshot | null;
}

export interface SessionUpdatePayload {
  readonly running: boolean;
  readonly mode: ExecutionMode;
  readonly leafId: string | null;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportsImages?: boolean;
  readonly messages: readonly Message[];
  readonly tree: readonly SessionEntry[];
  readonly grants: readonly string[];
  readonly todos: readonly TodoItem[];
  readonly stats: SessionStats;
}

export type SessionSseEnvelope =
  | { readonly type: "snapshot"; readonly data: SessionSnapshot }
  | { readonly type: "agent_event"; readonly event: AgentEvent }
  | { readonly type: "session_updated"; readonly data: SessionUpdatePayload }
  | { readonly type: "error"; readonly message: string; readonly code?: TauErrorCode };

export type SessionEventListener = (envelope: SessionSseEnvelope) => void;

interface MutableLiveTool {
  readonly toolUseId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  status: "running" | "done" | "error";
  readonly startedAt: number;
  durationMs?: number;
  progress: string;
  resultContent?: string;
}

interface MutableLiveActivity {
  turnId: string;
  readonly startedAt: number;
  streamingText: string;
  streamingThinking: string;
  readonly tools: MutableLiveTool[];
}

const MAX_TOOL_PROGRESS_CHARS = 4_000;
const MAX_TOOL_RESULT_CHARS = 4_000;

function trimPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... (+${text.length - maxChars} chars)`;
}

/**
 * Lightweight per-session SSE fan-out bus with live in-flight turn tracking.
 * Allows newly connected or reconnecting clients to receive a lossless Snapshot-First
 * state (including mid-flight streaming text, thinking, and running tools).
 */
export class SessionEventBus {
  private readonly listeners = new Map<string, Set<SessionEventListener>>();
  private readonly activities = new Map<string, MutableLiveActivity>();

  subscribe(sessionId: string, listener: SessionEventListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  subscriberCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0;
  }

  publish(sessionId: string, envelope: SessionSseEnvelope): void {
    const set = this.listeners.get(sessionId);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(envelope);
      } catch {
        // Isolate subscriber errors so one broken stream never impacts others
      }
    }
  }

  trackAgentEvent(sessionId: string, event: AgentEvent): void {
    switch (event.type) {
      case "turn_start": {
        const existing = this.activities.get(sessionId);
        if (existing) {
          existing.turnId = event.turnId;
          existing.streamingText = "";
          existing.streamingThinking = "";
          existing.tools.length = 0;
        } else {
          this.activities.set(sessionId, {
            turnId: event.turnId,
            startedAt: Date.now(),
            streamingText: "",
            streamingThinking: "",
            tools: [],
          });
        }
        return;
      }

      case "llm_event": {
        const activity = this.activities.get(sessionId);
        if (!activity) return;
        if (event.event.type === "text_delta") {
          activity.streamingText += event.event.delta;
        } else if (event.event.type === "thinking_delta") {
          activity.streamingThinking += event.event.delta;
        }
        return;
      }

      case "tool_start": {
        const activity = this.activities.get(sessionId);
        if (!activity) return;
        activity.tools.push({
          toolUseId: event.toolUseId,
          name: event.name,
          input: event.input,
          status: "running",
          startedAt: Date.now(),
          progress: "",
        });
        return;
      }

      case "tool_progress": {
        const activity = this.activities.get(sessionId);
        if (!activity) return;
        const tool = activity.tools.find((t) => t.toolUseId === event.toolUseId);
        if (tool) {
          tool.progress = trimPreview(tool.progress + event.chunk, MAX_TOOL_PROGRESS_CHARS);
        }
        return;
      }

      case "tool_end": {
        const activity = this.activities.get(sessionId);
        if (!activity) return;
        const tool = activity.tools.find((t) => t.toolUseId === event.toolUseId);
        if (tool) {
          tool.status = event.result.isError ? "error" : "done";
          tool.durationMs = event.durationMs;
          tool.resultContent = trimPreview(event.result.content, MAX_TOOL_RESULT_CHARS);
        }
        return;
      }

      case "turn_end": {
        this.activities.delete(sessionId);
        return;
      }

      default:
        return;
    }
  }

  getLiveActivity(sessionId: string): LiveActivitySnapshot | null {
    const activity = this.activities.get(sessionId);
    if (!activity) return null;
    return {
      turnId: activity.turnId,
      startedAt: activity.startedAt,
      streamingText: activity.streamingText,
      streamingThinking: activity.streamingThinking,
      tools: activity.tools.map((t) => ({
        toolUseId: t.toolUseId,
        name: t.name,
        input: t.input,
        status: t.status,
        startedAt: t.startedAt,
        ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
        progress: t.progress,
        ...(t.resultContent !== undefined ? { resultContent: t.resultContent } : {}),
      })),
    };
  }

  clearLiveActivity(sessionId: string): void {
    this.activities.delete(sessionId);
  }
}
