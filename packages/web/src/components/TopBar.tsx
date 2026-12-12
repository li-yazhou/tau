import {
  Compass,
  Menu,
  PanelRightClose,
  PanelRightOpen,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
} from "lucide-react";
import type { ConnectionStatus } from "../api/client";
import type { ExecutionMode } from "../api/types";
import type { InspectorTab } from "./InspectorPanel";

interface TopBarProps {
  readonly sessionTitle: string;
  readonly sessionId: string | null;
  readonly isEmpty: boolean;
  readonly status: ConnectionStatus;
  readonly running: boolean;
  readonly mode: ExecutionMode;
  readonly pendingApprovalsCount: number;
  readonly grantsCount: number;
  readonly isMobile: boolean;
  readonly inspectorOpen: boolean;
  readonly onOpenMobileSidebar: () => void;
  readonly onToggleInspector: (tab?: InspectorTab) => void;
}

export function TopBar({
  sessionTitle,
  sessionId,
  isEmpty,
  status,
  running,
  mode,
  pendingApprovalsCount,
  grantsCount,
  isMobile,
  inspectorOpen,
  onOpenMobileSidebar,
  onToggleInspector,
}: TopBarProps) {
  return (
    <header
      className={`flex h-[52px] shrink-0 items-center justify-between gap-3 bg-[var(--tau-bg-canvas)] px-4 ${
        isEmpty ? "" : "tau-hairline-b"
      }`}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {isMobile && (
          <button
            type="button"
            onClick={onOpenMobileSidebar}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-600 transition hover:bg-slate-900/[0.06] hover:text-slate-950"
            title="打开会话侧边栏"
          >
            <Menu className="h-4 w-4" />
          </button>
        )}

        {!isEmpty && (
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="truncate text-[14px] font-medium text-slate-900"
              title={sessionId ? `${sessionTitle} (${sessionId})` : sessionTitle}
            >
              {sessionTitle}
            </span>

            {status === "connected" ? (
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  running ? "animate-pulse bg-blue-500" : "bg-emerald-500"
                }`}
                title={running ? "运行中 · SSE 已连接" : "SSE 已连接"}
              />
            ) : (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
                <WifiOff className="h-3 w-3 animate-pulse" />
                {status === "reconnecting" ? "重连中..." : "连接中..."}
              </span>
            )}
          </div>
        )}

        {isEmpty && status !== "connected" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
            <WifiOff className="h-3 w-3 animate-pulse" />
            {status === "reconnecting" ? "重连中..." : "连接中..."}
          </span>
        )}

        {mode === "plan" && (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200/80"
            title="只读规划模式：已阻止写入与非只读命令"
          >
            <Compass className="h-3 w-3 text-amber-600" />
            Plan
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {pendingApprovalsCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200/80">
            <ShieldAlert className="h-3 w-3 text-amber-600" />
            待审批 {pendingApprovalsCount}
          </span>
        )}

        {grantsCount > 0 && (
          <button
            type="button"
            onClick={() => onToggleInspector("safety")}
            className="inline-flex items-center gap-1 rounded-full bg-blue-50/80 px-2 py-0.5 text-[11px] font-medium text-blue-700 transition hover:bg-blue-100/80"
            title="查看或撤销会话级授权"
          >
            <ShieldCheck className="h-3 w-3" />
            授权 {grantsCount}
          </button>
        )}

        <button
          type="button"
          onClick={() => onToggleInspector()}
          className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium transition ${
            inspectorOpen
              ? "bg-slate-900/[0.08] text-slate-950"
              : "text-slate-600 hover:bg-slate-900/[0.05] hover:text-slate-950"
          }`}
          title={inspectorOpen ? "收起检视面板" : "展开检视面板（上下文 / 分支 / 安全）"}
        >
          {inspectorOpen ? (
            <PanelRightClose className="h-4 w-4" />
          ) : (
            <PanelRightOpen className="h-4 w-4" />
          )}
          <span className="hidden sm:inline">检视</span>
        </button>
      </div>
    </header>
  );
}
