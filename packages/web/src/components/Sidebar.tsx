import {
  FolderOpen,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  ShieldAlert,
  X,
} from "lucide-react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { SessionSummary } from "../api/types";
import { TauNautilusIcon } from "./TauNautilusIcon";

interface SidebarProps {
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: string | null;
  readonly cwd: string;
  readonly version: string;
  readonly collapsed: boolean;
  readonly isMobile: boolean;
  readonly mobileOpen: boolean;
  readonly width: number;
  readonly dragging: boolean;
  readonly onToggleCollapse: () => void;
  readonly onCloseMobile: () => void;
  readonly onStartResize: (e: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onSelectSession: (id: string) => void;
  readonly onCreateSession: () => void;
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}d`;
}

function getWorkspaceBasename(cwd: string): string {
  if (!cwd) return "workspace";
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function Sidebar({
  sessions,
  activeSessionId,
  cwd,
  version,
  collapsed,
  isMobile,
  mobileOpen,
  width,
  dragging,
  onToggleCollapse,
  onCloseMobile,
  onStartResize,
  onSelectSession,
  onCreateSession,
}: SidebarProps) {
  const workspaceName = getWorkspaceBasename(cwd);

  // Mobile drawer mode
  if (isMobile) {
    if (!mobileOpen) return null;
    return (
      <div className="fixed inset-0 z-50 flex">
        <div
          className="fixed inset-0 bg-slate-900/20 backdrop-blur-[1px] transition-opacity"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
        <aside
          className="relative z-10 flex h-full w-[280px] max-w-[calc(100vw-48px)] flex-col bg-[var(--tau-bg-sidebar)] shadow-xl tau-hairline-r"
          aria-label="会话侧边栏"
        >
          <div className="flex h-[54px] shrink-0 items-center justify-between px-3.5">
            <div className="flex min-w-0 items-center gap-2 select-none" title="Tau Harness (τ = 2π)">
              <TauNautilusIcon className="h-6 w-6 shrink-0 text-slate-950" />
              <span className="flex items-baseline gap-1.5 whitespace-nowrap leading-none">
                <span className="text-[16px] font-bold tracking-[0.06em] text-slate-950">TAU</span>
                <span className="text-[13px] font-medium tracking-[0.1em] text-slate-500">HARNESS</span>
              </span>
            </div>
            <button
              type="button"
              onClick={onCloseMobile}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-900/[0.06] hover:text-slate-900"
              title="关闭侧边栏"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="px-2.5 pb-2.5">
            <button
              type="button"
              onClick={() => {
                onCreateSession();
                onCloseMobile();
              }}
              className="flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-white px-3 text-[13px] font-medium text-slate-800 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_0_0_1px_rgba(15,23,42,0.08)] transition hover:bg-slate-50/80 hover:text-slate-950"
            >
              <Plus className="h-3.5 w-3.5" />
              新建会话
            </button>
          </div>

          <SessionListSection
            sessions={sessions}
            activeSessionId={activeSessionId}
            onSelectSession={(id) => {
              onSelectSession(id);
              onCloseMobile();
            }}
          />

          <SidebarFooter workspaceName={workspaceName} cwd={cwd} version={version} />
        </aside>
      </div>
    );
  }

  // Desktop collapsed icon rail (56px)
  if (collapsed) {
    return (
      <aside
        className="flex h-full w-[56px] shrink-0 flex-col items-center bg-[var(--tau-bg-sidebar)] py-2.5 tau-hairline-r transition-[width] duration-200"
        aria-label="已折叠侧边栏"
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          className="group relative flex h-9 w-9 items-center justify-center rounded-xl text-slate-950 transition hover:bg-slate-900/[0.06]"
          title="展开侧边栏"
        >
          <TauNautilusIcon className="h-6 w-6 transition-opacity duration-150 group-hover:opacity-0" />
          <PanelLeftOpen className="absolute h-4 w-4 text-slate-700 opacity-0 transition-opacity duration-150 group-hover:opacity-100" />
        </button>

        <button
          type="button"
          onClick={onCreateSession}
          className="mt-2.5 flex h-9 w-9 items-center justify-center rounded-xl bg-white text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_0_0_1px_rgba(15,23,42,0.08)] transition hover:bg-slate-50 hover:text-slate-950"
          title="新建隔离会话"
        >
          <Plus className="h-4 w-4" />
        </button>

        <div className="mt-4 flex flex-1 flex-col items-center gap-1.5 overflow-y-auto px-1.5">
          {sessions.slice(0, 8).map((s) => {
            const isActive = s.id === activeSessionId;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onSelectSession(s.id)}
                className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition ${
                  isActive
                    ? "bg-slate-900/[0.08] text-slate-950"
                    : "text-slate-500 hover:bg-slate-900/[0.05] hover:text-slate-800"
                }`}
                title={`${s.title ?? s.id} (${s.messageCount} 条)`}
              >
                <MessageSquare className="h-3.5 w-3.5" />
                {s.running && (
                  <span className="absolute top-1 right-1 h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
                )}
                {!s.running && s.pendingApprovals > 0 && (
                  <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-amber-500" />
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onToggleCollapse}
          className="mt-2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-900/[0.05] hover:text-slate-700"
          title={`${cwd || workspaceName}${version ? ` · v${version}` : ""}`}
        >
          <FolderOpen className="h-3.5 w-3.5" />
        </button>
      </aside>
    );
  }

  // Desktop expanded sidebar with drag-resize handle
  return (
    <aside
      style={{ width: `${width}px` }}
      className={`relative flex h-full shrink-0 flex-col bg-[var(--tau-bg-sidebar)] tau-hairline-r ${
        dragging ? "" : "transition-[width] duration-200"
      }`}
      aria-label="会话侧边栏"
    >
      {/* Brand header */}
      <div className="flex h-[54px] shrink-0 items-center justify-between px-3.5">
        <div
          className="flex min-w-0 items-center gap-2 select-none"
          title="Tau Harness (τ = 2π)"
        >
          <TauNautilusIcon className="h-6 w-6 shrink-0 text-slate-950" />
          <span className="flex items-baseline gap-1.5 whitespace-nowrap leading-none">
            <span className="text-[16px] font-bold tracking-[0.06em] text-slate-950">TAU</span>
            <span className="text-[13px] font-medium tracking-[0.1em] text-slate-500">HARNESS</span>
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-900/[0.06] hover:text-slate-800"
          title="收起为图标轨"
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>
      </div>

      {/* New Session action */}
      <div className="px-2.5 pb-3">
        <button
          type="button"
          onClick={onCreateSession}
          className="flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-white px-3 text-[13px] font-medium text-slate-800 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_0_0_1px_rgba(15,23,42,0.08)] transition hover:bg-white/90 hover:text-slate-950 hover:shadow-[0_2px_6px_rgba(15,23,42,0.06),0_0_0_1px_rgba(15,23,42,0.12)] active:scale-[0.99]"
          title="新建隔离会话"
        >
          <Plus className="h-3.5 w-3.5 text-slate-600" />
          新建会话
        </button>
      </div>

      {/* Full-height session list */}
      <SessionListSection
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={onSelectSession}
      />

      {/* Footer */}
      <SidebarFooter workspaceName={workspaceName} cwd={cwd} version={version} />

      {/* Invisible drag-resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整侧边栏宽度"
        onPointerDown={onStartResize}
        className="group absolute top-0 right-[-4px] z-20 h-full w-2 cursor-col-resize select-none"
      >
        <div
          className={`mx-auto h-full w-[2px] transition-colors ${
            dragging ? "bg-blue-500/60" : "bg-transparent group-hover:bg-slate-400/40"
          }`}
        />
      </div>
    </aside>
  );
}

function SessionListSection({
  sessions,
  activeSessionId,
  onSelectSession,
}: {
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: string | null;
  readonly onSelectSession: (id: string) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col px-2">
      <div className="mb-1.5 flex items-center justify-between px-2">
        <span className="text-[11px] font-medium tracking-wide text-slate-400">
          会话 · {sessions.length}
        </span>
      </div>
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5 pb-2">
        {sessions.map((s) => {
          const isActive = s.id === activeSessionId;
          const relTime = formatRelativeTime(s.updatedAt);
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => onSelectSession(s.id)}
              className={`group flex w-full flex-col gap-0.5 rounded-[10px] px-2.5 py-2 text-left transition ${
                isActive
                  ? "bg-slate-900/[0.075] text-slate-950"
                  : "text-slate-700 hover:bg-slate-900/[0.04] hover:text-slate-950"
              }`}
            >
              <div className="flex w-full items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  {s.running && (
                    <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-blue-500" />
                  )}
                  <span
                    className={`truncate text-[13px] leading-5 ${
                      isActive ? "font-medium text-slate-950" : "font-normal text-slate-800"
                    } ${s.title ? "" : "font-mono text-[12px]"}`}
                  >
                    {s.title ?? s.id}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {s.pendingApprovals > 0 && (
                    <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                      <ShieldAlert className="h-2.5 w-2.5" />
                      {s.pendingApprovals}
                    </span>
                  )}
                  {relTime && (
                    <span className="text-[10.5px] text-slate-400">{relTime}</span>
                  )}
                </span>
              </div>
              <div className="flex items-center justify-between text-[10.5px] text-slate-400">
                <span className="truncate font-mono">{s.id}</span>
                <span className="shrink-0">{s.loaded ? `${s.messageCount} 条` : "磁盘"}</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SidebarFooter({
  workspaceName,
  cwd,
  version,
}: {
  readonly workspaceName: string;
  readonly cwd: string;
  readonly version: string;
}) {
  return (
    <div className="shrink-0 px-3 py-2.5 tau-hairline-t">
      <div
        className="flex items-center justify-between gap-2 text-[11px] text-slate-500"
        title={cwd || workspaceName}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate font-mono text-slate-600">{workspaceName}</span>
        </span>
        {version && (
          <span className="shrink-0 font-mono text-[10.5px] text-slate-400">v{version}</span>
        )}
      </div>
    </div>
  );
}
