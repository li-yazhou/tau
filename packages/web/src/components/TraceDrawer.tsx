import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Code2,
  Compass,
  Cpu,
  FolderOpen,
  History,
  ListTodo,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { listBackups, undoBackup, type ConnectionStatus } from "../api/client";
import type {
  BackupSummary,
  ExecutionMode,
  ModelProfileInfo,
  ReasoningEffort,
  SessionStats,
  TodoItem,
} from "../api/types";

interface TraceDrawerProps {
  readonly sessionId: string | null;
  readonly status: ConnectionStatus;
  readonly running: boolean;
  readonly mode: ExecutionMode;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly profiles?: readonly ModelProfileInfo[];
  readonly cwd: string;
  readonly version: string;
  readonly stats: SessionStats | null;
  readonly grants: readonly string[];
  readonly todos: readonly TodoItem[];
  readonly sidebarOpen: boolean;
  readonly onToggleSidebar: () => void;
  readonly onSwitchMode: (mode: ExecutionMode) => void;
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
  mode,
  model,
  provider,
  profile,
  reasoningEffort,
  profiles,
  cwd,
  version,
  stats,
  grants,
  todos,
  sidebarOpen,
  onToggleSidebar,
  onSwitchMode,
  onSwitchModel,
  onRevokeGrant,
  onClearGrants,
}: TraceDrawerProps) {
  const [open, setOpen] = useState(false);
  const [backups, setBackups] = useState<BackupSummary[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<string | null>(null);

  const refreshBackups = useCallback(async (): Promise<void> => {
    setBackupsLoading(true);
    try {
      const list = await listBackups(10);
      setBackups(list);
    } catch (err) {
      setBackupFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void refreshBackups();
    }
  }, [open, refreshBackups]);

  const handleRestore = async (id?: string): Promise<void> => {
    setBackupFeedback(null);
    setBackupsLoading(true);
    try {
      const res = await undoBackup(id);
      setBackupFeedback(
        `已恢复 ${res.targetPath}（快照 ${res.restoredId}${res.safetyBackupId ? `，原文件已保护备份为 ${res.safetyBackupId}` : ""}）`
      );
      const list = await listBackups(10);
      setBackups(list);
    } catch (err) {
      setBackupFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupsLoading(false);
    }
  };

  const totalTokens = (stats?.inputTokens ?? 0) + (stats?.outputTokens ?? 0);
  const cachePct = stats ? `${(stats.cacheHitRate * 100).toFixed(1)}%` : "0.0%";
  const avgTtft =
    stats && stats.avgTtftMs !== null ? `${stats.avgTtftMs}ms` : "—";
  const toolEntries = stats
    ? Object.entries(stats.toolBreakdown).sort((a, b) => b[1].totalMs - a[1].totalMs)
    : [];
  const doneTodoCount = todos.filter((t) => t.status === "done").length;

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

          <div
            className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 p-0.5"
            title={running ? "运行期间暂不可切换执行模式" : "切换 Code（读写执行）/ Plan（只读规划）模式"}
          >
            <button
              type="button"
              disabled={running}
              onClick={() => {
                if (mode !== "code") onSwitchMode("code");
              }}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                mode === "code"
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-500 hover:text-slate-800"
              }`}
            >
              <Code2 className="h-3 w-3 text-blue-600" />
              Code
            </button>
            <button
              type="button"
              disabled={running}
              onClick={() => {
                if (mode !== "plan") onSwitchMode("plan");
              }}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                mode === "plan"
                  ? "bg-amber-100 text-amber-900 shadow-2xs"
                  : "text-slate-500 hover:text-slate-800"
              }`}
            >
              <Compass className="h-3 w-3 text-amber-600" />
              Plan
            </button>
          </div>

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
          {todos.length > 0 && (
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700 transition hover:bg-emerald-100"
              title="查看会话任务清单进度"
            >
              <ListTodo className="h-3 w-3" />
              Tasks {doneTodoCount}/{todos.length}
            </button>
          )}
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

            {todos.length > 0 && (
              <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-slate-500">
                  <span className="inline-flex items-center gap-1.5">
                    <ListTodo className="h-3.5 w-3.5 text-emerald-600" />
                    任务清单（Todos · {doneTodoCount}/{todos.length}）
                  </span>
                </div>
                <div className="space-y-1">
                  {todos.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center gap-2 rounded border border-slate-100 bg-slate-50/70 px-2 py-1 text-[11px]"
                    >
                      {item.status === "done" ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                      ) : item.status === "in_progress" ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" />
                      ) : (
                        <Circle className="h-3.5 w-3.5 shrink-0 text-slate-300" />
                      )}
                      <span
                        className={
                          item.status === "done"
                            ? "text-slate-400 line-through"
                            : "text-slate-800"
                        }
                      >
                        {item.content}
                      </span>
                      <span className="ml-auto font-mono text-[10px] text-slate-400">
                        {item.id}
                      </span>
                    </div>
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

            <div className="rounded-lg border border-slate-200 bg-white p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
                  <History className="h-3.5 w-3.5 text-slate-600" />
                  写前快照（Backups · {backups.length}）
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={backupsLoading}
                    onClick={() => void refreshBackups()}
                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-600 transition hover:bg-slate-100 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${backupsLoading ? "animate-spin" : ""}`} />
                    刷新
                  </button>
                  {backups.length > 0 && (
                    <button
                      type="button"
                      disabled={backupsLoading}
                      onClick={() => void handleRestore()}
                      className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" />
                      撤销最近一次
                    </button>
                  )}
                </div>
              </div>
              {backupFeedback && (
                <div className="mt-1.5 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] text-emerald-800">
                  {backupFeedback}
                </div>
              )}
              {backups.length === 0 ? (
                <div className="mt-1.5 text-[11px] text-slate-400">
                  暂无写前快照（每次 write/edit 覆写前都会自动留存到 .tau/backups/）
                </div>
              ) : (
                <div className="mt-2 max-h-36 space-y-1 overflow-y-auto">
                  {backups.map((b) => (
                    <div
                      key={b.id}
                      className="flex items-center justify-between gap-2 rounded border border-slate-100 bg-slate-50/70 px-2 py-1 text-[11px]"
                    >
                      <div className="min-w-0 truncate">
                        <span className="font-mono text-slate-500">{b.id}</span>
                        <span className="mx-1.5 text-slate-300">·</span>
                        <span className="font-mono font-medium text-slate-800">{b.targetPath}</span>
                        <span className="ml-1.5 text-slate-400">({b.sizeBytes} B)</span>
                      </div>
                      <button
                        type="button"
                        disabled={backupsLoading}
                        onClick={() => void handleRestore(b.id)}
                        className="shrink-0 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 transition hover:border-amber-300 hover:bg-amber-50 hover:text-amber-900 disabled:opacity-50"
                      >
                        恢复
                      </button>
                    </div>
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
