import {
  Activity,
  ChevronDown,
  ChevronUp,
  Cpu,
  FolderOpen,
  PanelLeftClose,
  PanelLeftOpen,
  ShieldCheck,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { useState } from "react";
import type { ConnectionStatus } from "../api/client";
import type { ModelProfileInfo, ReasoningEffort, SessionStats } from "../api/types";

interface TraceDrawerProps {
  readonly sessionId: string | null;
  readonly status: ConnectionStatus;
  readonly running: boolean;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly profiles?: readonly ModelProfileInfo[];
  readonly cwd: string;
  readonly version: string;
  readonly stats: SessionStats | null;
  readonly grants: readonly string[];
  readonly sidebarOpen: boolean;
  readonly onToggleSidebar: () => void;
  readonly onSwitchModel: (profile: string) => void;
  readonly onRevokeGrant: (grantKey: string) => void;
  readonly onClearGrants: () => void;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function TraceDrawer({
  sessionId,
  status,
  running,
  model,
  provider,
  profile,
  reasoningEffort,
  profiles,
  cwd,
  version,
  stats,
  grants,
  sidebarOpen,
  onToggleSidebar,
  onSwitchModel,
  onRevokeGrant,
  onClearGrants,
}: TraceDrawerProps) {
  const [open, setOpen] = useState(false);

  const totalTokens = (stats?.inputTokens ?? 0) + (stats?.outputTokens ?? 0);
  const cachePct = stats ? `${(stats.cacheHitRate * 100).toFixed(1)}%` : "0.0%";
  const avgTtft =
    stats && stats.avgTtftMs !== null ? `${stats.avgTtftMs}ms` : "—";
  const toolEntries = stats
    ? Object.entries(stats.toolBreakdown).sort((a, b) => b[1].totalMs - a[1].totalMs)
    : [];

  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="inline-flex items-center justify-center rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
            title={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
          >
            {sidebarOpen ? (
              <PanelLeftClose className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            )}
          </button>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium ${
              status === "connected"
                ? "bg-emerald-50 text-emerald-700"
                : "bg-amber-50 text-amber-700"
            }`}
          >
            {status === "connected" ? (
              <Wifi className="h-3 w-3" />
            ) : (
              <WifiOff className="h-3 w-3 animate-pulse" />
            )}
            {status === "connected"
              ? "已连接"
              : status === "reconnecting"
                ? "重连中..."
                : "连接中..."}
          </span>

          {profiles && profiles.length > 1 ? (
            <label className="hidden items-center gap-1.5 text-slate-600 sm:inline-flex">
              <Cpu className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              <select
                aria-label="切换模型 Profile"
                value={profile ?? ""}
                disabled={running}
                onChange={(e) => {
                  const next = e.target.value;
                  if (next && next !== profile) {
                    onSwitchModel(next);
                  }
                }}
                className="max-w-[260px] truncate rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs font-medium text-slate-800 transition hover:border-slate-300 focus:border-blue-500 focus:bg-white focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                title={running ? "运行期间暂不可切换模型" : "切换当前会话模型 Profile"}
              >
                {!profile && <option value="">{model}</option>}
                {profiles.map((p) => (
                  <option key={p.name} value={p.name} disabled={!p.ready}>
                    {p.name} · {p.model}
                    {p.reasoningEffort ? ` [${p.reasoningEffort}]` : ""}
                    {!p.ready ? " (missing key)" : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="hidden items-center gap-1 truncate text-slate-600 sm:inline-flex">
              <Cpu className="h-3.5 w-3.5 text-slate-400" />
              <span className="font-mono font-medium text-slate-800">{model}</span>
              {profile && <span className="text-slate-400">[{profile}]</span>}
              {provider && provider !== "unknown" && (
                <span className="text-slate-400">({provider})</span>
              )}
              {reasoningEffort && (
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                  {reasoningEffort}
                </span>
              )}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-3 text-slate-600">
          {grants.length > 0 && (
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 font-medium text-blue-700 transition hover:bg-blue-100"
              title="查看或撤销当前会话授权"
            >
              <ShieldCheck className="h-3 w-3" />
              授权 {grants.length}
            </button>
          )}
          <span className="hidden font-mono md:inline">
            TTFT <strong className="text-slate-900">{avgTtft}</strong>
          </span>
          <span className="hidden font-mono md:inline">
            Tokens <strong className="text-slate-900">{formatTokens(totalTokens)}</strong>
          </span>
          <span className="hidden font-mono lg:inline">
            Cache <strong className="text-emerald-700">{cachePct}</strong>
          </span>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium text-slate-700 transition hover:bg-slate-100"
          >
            <Activity className="h-3.5 w-3.5 text-blue-600" />
            Trace
            {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {open && (
        <div className="border-t border-slate-200 bg-slate-50/70 px-5 py-3.5 text-xs">
          <div className="mx-auto max-w-5xl space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-slate-500">
              <span className="inline-flex items-center gap-1.5">
                <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                <span className="font-mono text-slate-700">{cwd || "—"}</span>
              </span>
              <span>
                Session: <span className="font-mono text-slate-700">{sessionId ?? "—"}</span>
              </span>
              {version && (
                <span>
                  Version: <span className="font-mono text-slate-700">v{version}</span>
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">Runs / LLM Turns</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-slate-900">
                  {stats?.runCount ?? 0} / {stats?.turnCount ?? 0}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">Avg TTFT / Total Time</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-slate-900">
                  {avgTtft} · {stats ? `${(stats.totalMs / 1000).toFixed(1)}s` : "0.0s"}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">Tokens (In / Out)</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-slate-900">
                  {formatTokens(stats?.inputTokens ?? 0)} / {formatTokens(stats?.outputTokens ?? 0)}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">Cache 命中率</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-emerald-700">
                  {cachePct}
                  <span className="ml-1 text-[11px] font-normal text-slate-400">
                    ({formatTokens(stats?.cacheReadTokens ?? 0)})
                  </span>
                </div>
              </div>
            </div>

            {toolEntries.length > 0 && (
              <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                <div className="mb-1.5 text-[11px] font-semibold text-slate-500">
                  工具耗时分布 ({stats?.toolCallCount ?? 0} calls · {stats?.toolErrorCount ?? 0} errors)
                </div>
                <div className="flex flex-wrap gap-2">
                  {toolEntries.map(([name, info]) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-700"
                    >
                      <strong className="text-slate-900">{name}</strong>
                      <span>×{info.count}</span>
                      <span className="text-slate-400">{info.totalMs}ms</span>
                      {info.errors > 0 && (
                        <span className="text-rose-600">({info.errors} err)</span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div className="rounded-lg border border-slate-200 bg-white p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
                  <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
                  会话授权（Session Grants · {grants.length}）
                </span>
                {grants.length > 0 && (
                  <button
                    type="button"
                    onClick={onClearGrants}
                    className="rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 transition hover:bg-rose-100"
                  >
                    全部撤销
                  </button>
                )}
              </div>
              {grants.length === 0 ? (
                <div className="mt-1.5 text-[11px] text-slate-400">
                  当前会话暂无免密授权（审批时点击 Allow session 将在此列出并可随时撤销）
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {grants.map((grantKey) => (
                    <span
                      key={grantKey}
                      className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50/70 px-2 py-0.5 font-mono text-[11px] text-blue-900"
                    >
                      {grantKey}
                      <button
                        type="button"
                        onClick={() => onRevokeGrant(grantKey)}
                        className="rounded p-0.5 text-blue-500 transition hover:bg-blue-100 hover:text-rose-700"
                        title={`撤销 ${grantKey}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
