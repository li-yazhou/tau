import { AlertCircle, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  abortSession,
  answerAskUser,
  approveAction,
  checkoutSession,
  clearSessionGrants,
  compactSession,
  createSession,
  fetchHealth,
  followUpSession,
  listSessions,
  revokeSessionGrant,
  runSessionAsync,
  steerSession,
  switchSessionMode,
  switchSessionModel,
  useSessionStream,
} from "./api/client";
import type {
  ApprovalOutcome,
  ExecutionMode,
  HealthResponse,
  ImageUploadPayload,
  SessionSummary,
} from "./api/types";
import { ApprovalCard } from "./components/ApprovalCard";
import { AskUserCard } from "./components/AskUserCard";
import { Composer } from "./components/Composer";
import { MessageList } from "./components/MessageList";
import { Sidebar } from "./components/Sidebar";
import { TraceDrawer } from "./components/TraceDrawer";

function readSessionFromHash(): string | null {
  const hash = window.location.hash;
  const match = /session=([^&]+)/.exec(hash);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function writeSessionToHash(sessionId: string): void {
  const next = `#session=${encodeURIComponent(sessionId)}`;
  if (window.location.hash !== next) {
    window.history.replaceState(null, "", next);
  }
}

export function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() =>
    readSessionFromHash()
  );
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth >= 900);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const refreshSessions = useCallback(async (preferredId?: string): Promise<void> => {
    try {
      let list = await listSessions();
      if (list.length === 0) {
        await createSession("default");
        list = await listSessions();
      }
      setSessions(list);
      setActiveSessionId((current) => {
        const target = preferredId ?? current;
        if (target && list.some((s) => s.id === target)) {
          writeSessionToHash(target);
          return target;
        }
        const fallback = list[0]?.id ?? null;
        if (fallback) writeSessionToHash(fallback);
        return fallback;
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refreshSessions();
    void fetchHealth()
      .then(setHealth)
      .catch(() => {});

    const onFocus = (): void => {
      void refreshSessions();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshSessions]);

  const handleSessionsDirty = useCallback(() => {
    void refreshSessions();
  }, [refreshSessions]);

  const { snapshot, status, streamError, clearStreamError } = useSessionStream(
    activeSessionId,
    handleSessionsDirty
  );

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectSession = (id: string): void => {
    setActionError(null);
    setActiveSessionId(id);
    writeSessionToHash(id);
  };

  const handleCreateSession = (): void => {
    void runAction(async () => {
      const created = await createSession();
      await refreshSessions(created.id);
    });
  };

  const handleSend = async (
    prompt: string,
    images?: readonly ImageUploadPayload[]
  ): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await runSessionAsync(activeSessionId, prompt, images);
      await refreshSessions(activeSessionId);
    });
  };

  const handleSwitchMode = (mode: ExecutionMode): void => {
    if (!activeSessionId) return;
    void runAction(async () => {
      await switchSessionMode(activeSessionId, mode);
    });
  };

  const handleSwitchModel = (profile: string): void => {
    if (!activeSessionId) return;
    void runAction(async () => {
      await switchSessionModel(activeSessionId, profile);
    });
  };

  const handleSteer = async (text: string): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await steerSession(activeSessionId, text);
    });
  };

  const handleFollowUp = async (text: string): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await followUpSession(activeSessionId, text);
    });
  };

  const handleAbort = async (): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await abortSession(activeSessionId);
    });
  };

  const handleApprove = async (approvalId: string, outcome: ApprovalOutcome): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await approveAction(activeSessionId, approvalId, outcome);
    });
  };

  const handleAnswerAsk = async (askId: string, answer: string): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await answerAskUser(activeSessionId, askId, { answer });
    });
  };

  const handleCancelAsk = async (askId: string): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await answerAskUser(activeSessionId, askId, { cancelled: true });
    });
  };

  const handleCheckout = (entryId: string): void => {
    if (!activeSessionId) return;
    void runAction(async () => {
      await checkoutSession(activeSessionId, entryId);
      await refreshSessions(activeSessionId);
    });
  };

  const handleCompact = async (): Promise<void> => {
    if (!activeSessionId) return;
    await runAction(async () => {
      await compactSession(activeSessionId);
      await refreshSessions(activeSessionId);
    });
  };

  const handleRevokeGrant = (grantKey: string): void => {
    if (!activeSessionId) return;
    void runAction(async () => {
      await revokeSessionGrant(activeSessionId, grantKey);
    });
  };

  const handleClearGrants = (): void => {
    if (!activeSessionId) return;
    void runAction(async () => {
      await clearSessionGrants(activeSessionId);
    });
  };

  const bannerError = actionError ?? streamError;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-slate-50 text-slate-900">
      {sidebarOpen && (
        <Sidebar
          sessions={sessions}
          activeSessionId={activeSessionId}
          tree={snapshot?.tree ?? []}
          leafId={snapshot?.leafId ?? null}
          running={snapshot?.running ?? false}
          onSelectSession={handleSelectSession}
          onCreateSession={handleCreateSession}
          onCheckout={handleCheckout}
          onCompact={() => void handleCompact()}
        />
      )}

      <main className="flex min-w-0 flex-1 flex-col">
        <TraceDrawer
          sessionId={activeSessionId}
          status={status}
          running={snapshot?.running ?? false}
          mode={snapshot?.mode ?? "code"}
          model={snapshot?.model ?? health?.model ?? "loading..."}
          provider={snapshot?.provider ?? health?.provider ?? ""}
          profile={snapshot?.profile}
          reasoningEffort={snapshot?.reasoningEffort}
          profiles={snapshot?.profiles}
          cwd={snapshot?.cwd ?? health?.cwd ?? ""}
          version={health?.version ?? ""}
          stats={snapshot?.stats ?? null}
          grants={snapshot?.grants ?? []}
          todos={snapshot?.todos ?? []}
          sidebarOpen={sidebarOpen}
          canCompact={!snapshot?.running && (snapshot?.tree.length ?? 0) >= 2}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onSwitchMode={handleSwitchMode}
          onSwitchModel={handleSwitchModel}
          onRevokeGrant={handleRevokeGrant}
          onClearGrants={handleClearGrants}
          onCompact={handleCompact}
        />

        {bannerError && (
          <div className="flex items-center gap-2 border-b border-rose-200 bg-rose-50 px-5 py-2 text-xs text-rose-700">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{bannerError}</span>
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                clearStreamError();
              }}
              className="ml-auto rounded p-0.5 hover:bg-rose-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <MessageList
          messages={snapshot?.messages ?? []}
          liveActivity={snapshot?.liveActivity ?? null}
          running={snapshot?.running ?? false}
          onQuickPrompt={(prompt) => void handleSend(prompt)}
        />

        <ApprovalCard
          approvals={snapshot?.pendingApprovals ?? []}
          onDecision={handleApprove}
        />

        <AskUserCard
          questions={snapshot?.pendingQuestions ?? []}
          onAnswer={handleAnswerAsk}
          onCancel={handleCancelAsk}
        />

        <Composer
          running={snapshot?.running ?? false}
          disabled={!activeSessionId}
          mode={snapshot?.mode ?? "code"}
          supportsImages={snapshot?.supportsImages}
          hasPendingApproval={(snapshot?.pendingApprovals.length ?? 0) > 0}
          onSend={handleSend}
          onSteer={handleSteer}
          onFollowUp={handleFollowUp}
          onAbort={handleAbort}
        />
      </main>
    </div>
  );
}
