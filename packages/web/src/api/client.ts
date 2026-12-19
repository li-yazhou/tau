import { useEffect, useRef, useState } from "react";
import type {
  AgentEvent,
  ApprovalOutcome,
  BackupSummary,
  ContextBudgetReport,
  ExecutionMode,
  HealthResponse,
  ImageUploadPayload,
  LiveActivitySnapshot,
  PendingApprovalSnapshot,
  PendingAskSnapshot,
  RestoreBackupResponse,
  SessionSnapshot,
  SessionSseEnvelope,
  SessionSummary,
} from "./types";

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    const msg = typeof data["error"] === "string" ? data["error"] : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as T;
}

export async function fetchHealth(): Promise<HealthResponse> {
  return requestJson<HealthResponse>("/health");
}

export async function fetchSessionContext(sessionId: string): Promise<ContextBudgetReport> {
  return requestJson<ContextBudgetReport>(
    `/sessions/${encodeURIComponent(sessionId)}/context`
  );
}

export async function listSessions(): Promise<SessionSummary[]> {
  const data = await requestJson<{ sessions: SessionSummary[] }>("/sessions");
  return data.sessions ?? [];
}

export async function createSession(id?: string): Promise<SessionSummary> {
  const data = await requestJson<{ session: SessionSummary }>("/sessions", {
    method: "POST",
    body: JSON.stringify(id ? { id } : {}),
  });
  return data.session;
}

export async function runSessionAsync(
  sessionId: string,
  prompt: string,
  images?: readonly ImageUploadPayload[]
): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/run`, {
    method: "POST",
    body: JSON.stringify({
      prompt,
      async: true,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  });
}

export async function switchSessionModel(sessionId: string, profile: string): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/model`, {
    method: "POST",
    body: JSON.stringify({ profile }),
  });
}

export async function switchSessionMode(sessionId: string, mode: ExecutionMode): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/mode`, {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
}

export async function listBackups(limit = 12): Promise<BackupSummary[]> {
  const data = await requestJson<{ backups: BackupSummary[] }>(
    `/backups?limit=${encodeURIComponent(String(limit))}`
  );
  return data.backups ?? [];
}

export async function undoBackup(id?: string): Promise<RestoreBackupResponse> {
  return requestJson<RestoreBackupResponse>("/backups/undo", {
    method: "POST",
    body: JSON.stringify(id ? { id } : {}),
  });
}

export async function steerSession(sessionId: string, text: string): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/steer`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export async function followUpSession(sessionId: string, text: string): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/followup`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export async function abortSession(sessionId: string): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/abort`, {
    method: "POST",
  });
}

export async function approveAction(
  sessionId: string,
  approvalId: string,
  outcome: ApprovalOutcome
): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/approve`, {
    method: "POST",
    body: JSON.stringify({ approvalId, outcome }),
  });
}

export async function answerAskUser(
  sessionId: string,
  askId: string,
  payload: { answer?: string; cancelled?: boolean }
): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/ask`, {
    method: "POST",
    body: JSON.stringify({ askId, ...payload }),
  });
}

export async function checkoutSession(sessionId: string, entryId: string): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/checkout`, {
    method: "POST",
    body: JSON.stringify({ entryId }),
  });
}

export async function compactSession(
  sessionId: string
): Promise<{ compacted: boolean; messageCount: number }> {
  return requestJson(`/sessions/${encodeURIComponent(sessionId)}/compact`, {
    method: "POST",
  });
}

export async function revokeSessionGrant(sessionId: string, grantKey: string): Promise<void> {
  await requestJson(
    `/sessions/${encodeURIComponent(sessionId)}/grants/${encodeURIComponent(grantKey)}`,
    { method: "DELETE" }
  );
}

export async function clearSessionGrants(sessionId: string): Promise<void> {
  await requestJson(`/sessions/${encodeURIComponent(sessionId)}/grants`, {
    method: "DELETE",
  });
}

export type ConnectionStatus = "connecting" | "connected" | "reconnecting";

function applyAgentEvent(prev: SessionSnapshot, event: AgentEvent): SessionSnapshot {
  switch (event.type) {
    case "turn_start": {
      const existing = prev.liveActivity;
      const nextActivity: LiveActivitySnapshot = existing
        ? {
            ...existing,
            turnId: event.turnId,
            streamingText: "",
            streamingThinking: "",
            tools: [],
          }
        : {
            turnId: event.turnId,
            startedAt: Date.now(),
            streamingText: "",
            streamingThinking: "",
            tools: [],
          };
      return { ...prev, running: true, liveActivity: nextActivity };
    }

    case "llm_event": {
      const base: LiveActivitySnapshot = prev.liveActivity ?? {
        turnId: "live",
        startedAt: Date.now(),
        streamingText: "",
        streamingThinking: "",
        tools: [],
      };
      if (event.event.type === "text_delta") {
        return {
          ...prev,
          running: true,
          liveActivity: {
            ...base,
            streamingText: base.streamingText + event.event.delta,
          },
        };
      }
      if (event.event.type === "thinking_delta") {
        return {
          ...prev,
          running: true,
          liveActivity: {
            ...base,
            streamingThinking: base.streamingThinking + event.event.delta,
          },
        };
      }
      return prev;
    }

    case "tool_start": {
      const base: LiveActivitySnapshot = prev.liveActivity ?? {
        turnId: "live",
        startedAt: Date.now(),
        streamingText: "",
        streamingThinking: "",
        tools: [],
      };
      return {
        ...prev,
        running: true,
        liveActivity: {
          ...base,
          tools: [
            ...base.tools,
            {
              toolUseId: event.toolUseId,
              name: event.name,
              input: event.input,
              status: "running",
              startedAt: Date.now(),
              progress: "",
            },
          ],
        },
      };
    }

    case "tool_progress": {
      if (!prev.liveActivity) return prev;
      return {
        ...prev,
        liveActivity: {
          ...prev.liveActivity,
          tools: prev.liveActivity.tools.map((tool) =>
            tool.toolUseId === event.toolUseId
              ? { ...tool, progress: (tool.progress + event.chunk).slice(-4000) }
              : tool
          ),
        },
      };
    }

    case "tool_end": {
      if (!prev.liveActivity) return prev;
      return {
        ...prev,
        liveActivity: {
          ...prev.liveActivity,
          tools: prev.liveActivity.tools.map((tool) =>
            tool.toolUseId === event.toolUseId
              ? {
                  ...tool,
                  status: event.result.isError ? "error" : "done",
                  durationMs: event.durationMs,
                  resultContent: event.result.content.slice(0, 4000),
                }
              : tool
          ),
        },
      };
    }

    case "approval_required": {
      if (prev.pendingApprovals.some((a) => a.approvalId === event.approvalId)) {
        return prev;
      }
      const next: PendingApprovalSnapshot = {
        approvalId: event.approvalId,
        createdAt: Date.now(),
        expiresAt: event.expiresAt ?? Date.now() + 300_000,
        toolName: event.toolName,
        riskLevel: event.riskLevel,
        summary: event.summary,
        reason: event.reason,
        details: event.details,
        ...(event.grantKey ? { grantKey: event.grantKey } : {}),
        ...(event.command ? { command: event.command } : {}),
        ...(event.targetPath ? { targetPath: event.targetPath } : {}),
        ...(event.diff ? { diff: event.diff } : {}),
      };
      return {
        ...prev,
        pendingApprovals: [...prev.pendingApprovals, next],
      };
    }

    case "approval_resolved": {
      return {
        ...prev,
        pendingApprovals: prev.pendingApprovals.filter(
          (a) => a.approvalId !== event.approvalId
        ),
      };
    }

    case "ask_user_required": {
      if (prev.pendingQuestions.some((q) => q.askId === event.askId)) {
        return prev;
      }
      const next: PendingAskSnapshot = {
        askId: event.askId,
        createdAt: Date.now(),
        expiresAt: event.expiresAt ?? Date.now() + 300_000,
        question: event.question,
        ...(event.options ? { options: event.options } : {}),
        allowFreeText: event.allowFreeText,
      };
      return {
        ...prev,
        pendingQuestions: [...prev.pendingQuestions, next],
      };
    }

    case "ask_user_resolved": {
      return {
        ...prev,
        pendingQuestions: prev.pendingQuestions.filter((q) => q.askId !== event.askId),
      };
    }

    case "turn_end": {
      return {
        ...prev,
        running: false,
        liveActivity: null,
      };
    }

    default:
      return prev;
  }
}

export function useSessionStream(
  sessionId: string | null,
  onSessionsDirty?: () => void
): {
  snapshot: SessionSnapshot | null;
  status: ConnectionStatus;
  streamError: string | null;
  clearStreamError: () => void;
} {
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [streamError, setStreamError] = useState<string | null>(null);
  const onDirtyRef = useRef(onSessionsDirty);
  onDirtyRef.current = onSessionsDirty;

  useEffect(() => {
    if (!sessionId) return;

    let active = true;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = (): void => {
      if (!active) return;
      setStatus(attempt === 0 ? "connecting" : "reconnecting");

      const url = `/sessions/${encodeURIComponent(sessionId)}/events`;
      const es = new EventSource(url);
      source = es;

      const handleEnvelope = (raw: string): void => {
        if (!active) return;
        let envelope: SessionSseEnvelope;
        try {
          envelope = JSON.parse(raw) as SessionSseEnvelope;
        } catch {
          return;
        }

        if (envelope.type === "snapshot") {
          attempt = 0;
          setStatus("connected");
          setStreamError(null);
          setSnapshot(envelope.data);
          return;
        }

        if (envelope.type === "agent_event") {
          if (envelope.event.type === "turn_start") {
            setStreamError(null);
          } else if (
            envelope.event.type === "llm_event" &&
            envelope.event.event.type === "error"
          ) {
            const msg = envelope.event.event.error?.message;
            if (msg) setStreamError(msg);
          } else if (
            envelope.event.type === "turn_end" &&
            envelope.event.reason === "error"
          ) {
            setStreamError((prev) => prev ?? "模型调用失败，请检查网络连接或 API Key 配置");
          }
          setSnapshot((prev) => (prev ? applyAgentEvent(prev, envelope.event) : prev));
          if (
            envelope.event.type === "turn_end" ||
            envelope.event.type === "approval_required" ||
            envelope.event.type === "approval_resolved"
          ) {
            onDirtyRef.current?.();
          }
          return;
        }

        if (envelope.type === "session_updated") {
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  running: envelope.data.running,
                  mode: envelope.data.mode,
                  leafId: envelope.data.leafId,
                  model: envelope.data.model,
                  provider: envelope.data.provider,
                  profile: envelope.data.profile,
                  reasoningEffort: envelope.data.reasoningEffort,
                  supportsImages: envelope.data.supportsImages,
                  messages: envelope.data.messages,
                  tree: envelope.data.tree,
                  grants: envelope.data.grants,
                  todos: envelope.data.todos,
                  stats: envelope.data.stats,
                  ...(envelope.data.running ? {} : { liveActivity: null }),
                }
              : prev
          );
          onDirtyRef.current?.();
          return;
        }

        if (envelope.type === "error") {
          setStreamError(envelope.message);
        }
      };

      es.addEventListener("snapshot", (ev) => handleEnvelope((ev as MessageEvent<string>).data));
      es.addEventListener("agent_event", (ev) => handleEnvelope((ev as MessageEvent<string>).data));
      es.addEventListener("session_updated", (ev) =>
        handleEnvelope((ev as MessageEvent<string>).data)
      );
      es.addEventListener("error", (ev) => {
        const msgEvent = ev as MessageEvent<string>;
        if (typeof msgEvent.data === "string" && msgEvent.data.startsWith("{")) {
          handleEnvelope(msgEvent.data);
          return;
        }
        if (!active) return;
        es.close();
        setStatus("reconnecting");
        const delayMs = Math.min(8000, 600 * Math.pow(1.6, Math.min(attempt, 6)));
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delayMs);
      });
    };

    connect();

    return () => {
      active = false;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [sessionId]);

  return {
    snapshot,
    status,
    streamError,
    clearStreamError: () => setStreamError(null),
  };
}
