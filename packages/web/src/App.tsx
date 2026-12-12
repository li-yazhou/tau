import { AlertCircle, FolderOpen, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  abortSession,
  answerAskUser,
  approveAction,
  checkoutSession,
  clearSessionGrants,
  compactSession,
  createSession,
  fetchHealth,
  fetchSessionContext,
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
  ContextBudgetReport,
  ExecutionMode,
  HealthResponse,
  ImageUploadPayload,
  SessionSummary,
} from "./api/types";
import { ApprovalCard } from "./components/ApprovalCard";
import { AskUserCard } from "./components/AskUserCard";
import { Composer } from "./components/Composer";
import { InspectorPanel, type InspectorTab } from "./components/InspectorPanel";
import { MessageList } from "./components/MessageList";
import { Sidebar } from "./components/Sidebar";
import { TauNautilusIcon } from "./components/TauNautilusIcon";
import { TopBar } from "./components/TopBar";

const SIDEBAR_WIDTH_KEY = "tau.web.sidebarWidth";
const DEFAULT_SIDEBAR_WIDTH = 268;
const MIN_SIDEBAR_WIDTH = 240;
const MAX_SIDEBAR_WIDTH = 380;

const QUICK_PROMPTS = [
  "用 glob 列出 packages/ 目录并简要总结各包职责",
  "读取 package.json 并总结常用开发与验证脚本",
];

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

function readStoredSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) {
      return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, parsed));
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_SIDEBAR_WIDTH;
}

function getWorkspaceLabel(cwd: string): string {
  if (!cwd) return "";
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function App() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() =>
    readSessionFromHash()
  );
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.innerWidth < 1024);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readStoredSidebarWidth());
  const [draggingSidebar, setDraggingSidebar] = useState(false);

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [bypassTakeover, setBypassTakeover] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [contextBudget, setContextBudget] = useState<ContextBudgetReport | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  const isMobile = viewportWidth < 768;
  const isInspectorDrawer = viewportWidth < 1100;

  useEffect(() => {
    const onResize = (): void => {
      setViewportWidth(window.innerWidth);
      if (window.innerWidth >= 768) {
        setMobileSidebarOpen(false);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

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

  const refreshContext = useCallback(async (): Promise<void> => {
    if (!activeSessionId) return;
    setContextLoading(true);
    try {
      const report = await fetchSessionContext(activeSessionId);
      setContextBudget(report);
    } catch {
      // Ignore transient errors while switching sessions
    } finally {
      setContextLoading(false);
    }
  }, [activeSessionId]);

  useEffect(() => {
    if (!activeSessionId) return;
    void refreshContext();
  }, [
    activeSessionId,
    snapshot?.model,
    snapshot?.mode,
    snapshot?.stats.turnCount,
    snapshot?.leafId,
    refreshContext,
  ]);

  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const pendingQuestions = snapshot?.pendingQuestions ?? [];
  const hasTakeover = pendingApprovals.length > 0 || pendingQuestions.length > 0;

  // Reset takeover bypass when approvals/questions clear
  useEffect(() => {
    if (!hasTakeover) {
      setBypassTakeover(false);
    }
  }, [hasTakeover]);

  // Sidebar drag resize
  const handleStartSidebarResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>): void => {
      e.preventDefault();
      dragStartRef.current = { startX: e.clientX, startWidth: sidebarWidth };
      setDraggingSidebar(true);

      const onMove = (ev: PointerEvent): void => {
        const drag = dragStartRef.current;
        if (!drag) return;
        const nextWidth = Math.max(
          MIN_SIDEBAR_WIDTH,
          Math.min(MAX_SIDEBAR_WIDTH, drag.startWidth + (ev.clientX - drag.startX))
        );
        if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
        rafRef.current = window.requestAnimationFrame(() => {
          setSidebarWidth(nextWidth);
        });
      };

      const onUp = (ev: PointerEvent): void => {
        const drag = dragStartRef.current;
        if (drag) {
          const finalWidth = Math.max(
            MIN_SIDEBAR_WIDTH,
            Math.min(MAX_SIDEBAR_WIDTH, drag.startWidth + (ev.clientX - drag.startX))
          );
          setSidebarWidth(finalWidth);
          try {
            window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(finalWidth)));
          } catch {
            // Ignore storage errors
          }
        }
        dragStartRef.current = null;
        setDraggingSidebar(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [sidebarWidth]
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
      await refreshContext();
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

  const handleToggleInspector = (tab?: InspectorTab): void => {
    if (tab) {
      if (inspectorOpen && inspectorTab === tab) {
        setInspectorOpen(false);
      } else {
        setInspectorTab(tab);
        setInspectorOpen(true);
      }
      return;
    }
    setInspectorOpen((v) => !v);
  };

  const handleOpenInspector = (tab: InspectorTab): void => {
    setInspectorTab(tab);
    setInspectorOpen(true);
  };

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const sessionTitle = activeSession?.title ?? activeSessionId ?? "Tau";
  const messages = snapshot?.messages ?? [];
  const liveActivity = snapshot?.liveActivity ?? null;
  const running = snapshot?.running ?? false;
  const cwd = snapshot?.cwd ?? health?.cwd ?? "";
  const version = health?.version ?? "";
  const workspaceLabel = getWorkspaceLabel(cwd);

  const isEmpty =
    messages.length === 0 && !liveActivity && !running && !hasTakeover;
  const showTakeover = hasTakeover && !bypassTakeover;
  const bannerError = actionError ?? streamError;

  const composerElement = (
    <Composer
      variant={isEmpty ? "hero" : "docked"}
      running={running}
      disabled={!activeSessionId}
      mode={snapshot?.mode ?? "code"}
      model={snapshot?.model ?? health?.model ?? "loading..."}
      profile={snapshot?.profile}
      reasoningEffort={snapshot?.reasoningEffort}
      profiles={snapshot?.profiles}
      supportsImages={snapshot?.supportsImages}
      hasPendingApproval={pendingApprovals.length > 0}
      todos={snapshot?.todos ?? []}
      stats={snapshot?.stats ?? null}
      contextBudget={contextBudget}
      treeCount={snapshot?.tree.length ?? 0}
      onSwitchMode={handleSwitchMode}
      onSwitchModel={handleSwitchModel}
      onOpenInspector={handleOpenInspector}
      onReturnToTakeover={hasTakeover ? () => setBypassTakeover(false) : undefined}
      onSend={handleSend}
      onSteer={handleSteer}
      onFollowUp={handleFollowUp}
      onAbort={handleAbort}
    />
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--tau-bg-canvas)] text-slate-900">
      {/* Left column: Sidebar */}
      <Sidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        cwd={cwd}
        version={version}
        collapsed={sidebarCollapsed}
        isMobile={isMobile}
        mobileOpen={mobileSidebarOpen}
        width={sidebarWidth}
        dragging={draggingSidebar}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onStartResize={handleStartSidebarResize}
        onSelectSession={handleSelectSession}
        onCreateSession={handleCreateSession}
      />

      {/* Center column: Main chat canvas */}
      <main className="relative flex min-w-0 flex-1 flex-col bg-[var(--tau-bg-canvas)]">
        <TopBar
          sessionTitle={sessionTitle}
          sessionId={activeSessionId}
          isEmpty={isEmpty}
          status={status}
          running={running}
          mode={snapshot?.mode ?? "code"}
          pendingApprovalsCount={pendingApprovals.length}
          grantsCount={snapshot?.grants.length ?? 0}
          isMobile={isMobile}
          inspectorOpen={inspectorOpen}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
          onToggleInspector={handleToggleInspector}
        />

        {bannerError && (
          <div className="mx-5 mt-2 flex items-center gap-2 rounded-xl bg-rose-50 px-3.5 py-2 text-xs text-rose-700 ring-1 ring-rose-200/80 sm:mx-8">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{bannerError}</span>
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                clearStreamError();
              }}
              className="rounded p-0.5 hover:bg-rose-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {isEmpty ? (
          /* Hero centered phase */
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-5 pb-12 sm:px-8">
            <div className="flex w-full max-w-[792px] flex-col items-center">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-slate-950/[0.04] text-slate-950">
                <TauNautilusIcon className="h-7 w-7" />
              </div>
              <h1 className="text-[24px] font-semibold tracking-tight text-slate-950">
                今天想一起推进什么？
              </h1>
              {workspaceLabel && (
                <div
                  className="mt-2 mb-6 inline-flex max-w-full items-center gap-1.5 rounded-full bg-slate-100/90 px-3 py-1 text-[11.5px] text-slate-500"
                  title={cwd}
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span className="truncate font-mono text-slate-700">{workspaceLabel}</span>
                </div>
              )}

              {composerElement}

              <div className="mt-5 flex flex-wrap justify-center gap-2">
                {QUICK_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => void handleSend(prompt)}
                    className="rounded-full bg-slate-50 px-3.5 py-1.5 text-[12px] text-slate-600 ring-1 ring-slate-200/80 transition hover:bg-slate-100/80 hover:text-slate-950"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          /* Active conversation phase */
          <>
            <MessageList
              messages={messages}
              liveActivity={liveActivity}
              running={running}
            />

            {/* Sticky floating composer / takeover dock with top fade mask */}
            <div className="relative shrink-0 bg-[var(--tau-bg-canvas)] px-4 pt-1 pb-3 sm:px-6">
              <div
                className="pointer-events-none absolute right-0 bottom-full left-0 h-8 bg-gradient-to-t from-[var(--tau-bg-canvas)] to-transparent"
                aria-hidden="true"
              />
              {showTakeover ? (
                <div className="space-y-2.5">
                  <ApprovalCard
                    approvals={pendingApprovals}
                    onDecision={handleApprove}
                    onSwitchToComposer={() => setBypassTakeover(true)}
                  />
                  <AskUserCard
                    questions={pendingQuestions}
                    onAnswer={handleAnswerAsk}
                    onCancel={handleCancelAsk}
                    onSwitchToComposer={() => setBypassTakeover(true)}
                  />
                </div>
              ) : (
                composerElement
              )}
            </div>
          </>
        )}
      </main>

      {/* Right column: Inspector panel */}
      <InspectorPanel
        open={inspectorOpen}
        activeTab={inspectorTab}
        isDrawer={isInspectorDrawer}
        sessionId={activeSessionId}
        running={running}
        model={snapshot?.model ?? health?.model ?? "loading..."}
        provider={snapshot?.provider ?? health?.provider ?? ""}
        profile={snapshot?.profile}
        cwd={cwd}
        version={version}
        stats={snapshot?.stats ?? null}
        contextBudget={contextBudget}
        contextLoading={contextLoading}
        tree={snapshot?.tree ?? []}
        leafId={snapshot?.leafId ?? null}
        grants={snapshot?.grants ?? []}
        canCompact={!running && (snapshot?.tree.length ?? 0) >= 2}
        onChangeTab={setInspectorTab}
        onClose={() => setInspectorOpen(false)}
        onRefreshContext={refreshContext}
        onCompact={handleCompact}
        onCheckout={handleCheckout}
        onRevokeGrant={handleRevokeGrant}
        onClearGrants={handleClearGrants}
      />
    </div>
  );
}
