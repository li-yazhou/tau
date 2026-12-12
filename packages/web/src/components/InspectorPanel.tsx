import {
  Activity,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  History,
  Layers,
  Loader2,
  Minimize2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { listBackups, undoBackup } from "../api/client";
import type {
  BackupSummary,
  ContextBudgetReport,
  ContextBudgetSectionKey,
  SessionEntry,
  SessionStats,
} from "../api/types";

export type InspectorTab = "overview" | "tree" | "safety";

interface InspectorPanelProps {
  readonly open: boolean;
  readonly activeTab: InspectorTab;
  readonly isDrawer: boolean;
  readonly sessionId: string | null;
  readonly running: boolean;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly cwd: string;
  readonly version: string;
  readonly stats: SessionStats | null;
  readonly contextBudget: ContextBudgetReport | null;
  readonly contextLoading: boolean;
  readonly tree: readonly SessionEntry[];
  readonly leafId: string | null;
  readonly grants: readonly string[];
  readonly canCompact: boolean;
  readonly onChangeTab: (tab: InspectorTab) => void;
  readonly onClose: () => void;
  readonly onRefreshContext: () => Promise<void>;
  readonly onCompact: () => Promise<void>;
  readonly onCheckout: (entryId: string) => void;
  readonly onRevokeGrant: (grantKey: string) => void;
  readonly onClearGrants: () => void;
}

const CONTEXT_SECTION_COLORS: Readonly<Record<ContextBudgetSectionKey, string>> = {
  systemPrompt: "bg-slate-600",
  projectInstructions: "bg-indigo-500",
  skillsIndex: "bg-violet-500",
  projectMemory: "bg-cyan-500",
  toolDefinitions: "bg-amber-500",
  conversationText: "bg-blue-500",
  toolResults: "bg-emerald-500",
};

interface TreeDisplayNode {
  readonly entry: SessionEntry;
  readonly depth: number;
  readonly onActivePath: boolean;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function isPureToolResultEntry(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "user") {
    return false;
  }
  const hasText = entry.message.content.some(
    (b) => b.type === "text" && b.text.trim().length > 0
  );
  const hasImage = entry.message.content.some((b) => b.type === "image");
  const hasToolResult = entry.message.content.some((b) => b.type === "tool_result");
  return !hasText && !hasImage && hasToolResult;
}

function buildTreeNodes(
  entries: readonly SessionEntry[],
  leafId: string | null,
  showInternal: boolean
): { nodes: TreeDisplayNode[]; hiddenCount: number } {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
  }

  const hiddenIds = new Set<string>();
  if (!showInternal) {
    for (const entry of entries) {
      if (isPureToolResultEntry(entry) && entry.id !== leafId) {
        hiddenIds.add(entry.id);
      }
    }
  }

  const findVisibleParent = (entry: SessionEntry): string | null => {
    let cursor = entry.parentId;
    while (cursor) {
      if (!byId.has(cursor)) return null;
      if (!hiddenIds.has(cursor)) return cursor;
      cursor = byId.get(cursor)?.parentId ?? null;
    }
    return null;
  };

  const childrenMap = new Map<string | null, SessionEntry[]>();
  for (const entry of entries) {
    if (hiddenIds.has(entry.id)) continue;
    const parent = findVisibleParent(entry);
    const list = childrenMap.get(parent) ?? [];
    list.push(entry);
    childrenMap.set(parent, list);
  }

  const activePath = new Set<string>();
  let cursor = leafId;
  while (cursor) {
    activePath.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }

  const ordered: TreeDisplayNode[] = [];
  const visited = new Set<string>();

  const walk = (parentId: string | null, depth: number): void => {
    const kids = childrenMap.get(parentId) ?? [];
    for (const entry of kids) {
      if (visited.has(entry.id)) continue;
      visited.add(entry.id);
      const nextDepth = kids.length > 1 && parentId !== null ? depth + 1 : depth;
      ordered.push({
        entry,
        depth: Math.min(nextDepth, 5),
        onActivePath: activePath.has(entry.id),
      });
      walk(entry.id, nextDepth);
    }
  };

  walk(null, 0);
  return { nodes: ordered, hiddenCount: hiddenIds.size };
}

function summarizeEntry(entry: SessionEntry): { badge: string; preview: string; tone: string } {
  if (entry.type === "compaction") {
    return {
      badge: "Compact",
      preview: entry.summary.replace(/\s+/g, " ").slice(0, 48) || "摘要压缩节点",
      tone: "bg-indigo-50 text-indigo-700 border-indigo-200/80",
    };
  }
  if (entry.type === "branch_label") {
    return {
      badge: "Label",
      preview: entry.label,
      tone: "bg-slate-100 text-slate-600 border-slate-200/80",
    };
  }
  if (entry.type === "model_change") {
    return {
      badge: "Model",
      preview: entry.profile ? `${entry.profile} (${entry.model})` : entry.model,
      tone: "bg-amber-50 text-amber-700 border-amber-200/80",
    };
  }

  const blocks = entry.message.content;
  const textParts = blocks
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  if (entry.message.role === "user") {
    const imageCount = blocks.filter((b) => b.type === "image").length;
    if (!textParts && imageCount === 0 && blocks.some((b) => b.type === "tool_result")) {
      const count = blocks.filter((b) => b.type === "tool_result").length;
      return {
        badge: "ToolRes",
        preview: `${count} 条工具结果`,
        tone: "bg-slate-100 text-slate-500 border-slate-200/80",
      };
    }
    const imgPrefix = imageCount > 0 ? `[${imageCount} 图] ` : "";
    return {
      badge: "User",
      preview: `${imgPrefix}${textParts}`.trim().slice(0, 48) || "(空消息)",
      tone: "bg-blue-50 text-blue-700 border-blue-200/80",
    };
  }

  const toolCalls = blocks
    .filter((b): b is Extract<typeof b, { type: "tool_use" }> => b.type === "tool_use")
    .map((b) => b.name);
  const preview =
    textParts.slice(0, 48) ||
    (toolCalls.length > 0 ? `调用 ${toolCalls.join(", ")}` : "(无文本)");
  return {
    badge: "Tau",
    preview,
    tone: "bg-emerald-50 text-emerald-700 border-emerald-200/80",
  };
}

export function InspectorPanel({
  open,
  activeTab,
  isDrawer,
  sessionId,
  running,
  model,
  provider,
  profile,
  cwd,
  version,
  stats,
  contextBudget,
  contextLoading,
  tree,
  leafId,
  grants,
  canCompact,
  onChangeTab,
  onClose,
  onRefreshContext,
  onCompact,
  onCheckout,
  onRevokeGrant,
  onClearGrants,
}: InspectorPanelProps) {
  const [compacting, setCompacting] = useState(false);
  const [showInternal, setShowInternal] = useState(false);
  const [backups, setBackups] = useState<BackupSummary[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<string | null>(null);

  const refreshBackups = useCallback(async (): Promise<void> => {
    setBackupsLoading(true);
    try {
      const list = await listBackups(12);
      setBackups(list);
    } catch (err) {
      setBackupFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    if (activeTab === "safety") {
      void refreshBackups();
    } else if (activeTab === "overview") {
      void onRefreshContext();
    }
  }, [open, activeTab, refreshBackups, onRefreshContext]);

  useEffect(() => {
    if (!open || !isDrawer) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, isDrawer, onClose]);

  const { nodes: treeNodes, hiddenCount } = useMemo(
    () => buildTreeNodes(tree, leafId, showInternal),
    [tree, leafId, showInternal]
  );

  if (!open) return null;

  const handleTriggerCompact = (): void => {
    if (!canCompact || compacting || running) return;
    setCompacting(true);
    void onCompact()
      .then(() => onRefreshContext())
      .finally(() => setCompacting(false));
  };

  const handleRestore = async (id?: string): Promise<void> => {
    setBackupFeedback(null);
    setBackupsLoading(true);
    try {
      const res = await undoBackup(id);
      setBackupFeedback(
        `已恢复 ${res.targetPath}（快照 ${res.restoredId}${res.safetyBackupId ? `，原文件保护备份为 ${res.safetyBackupId}` : ""}）`
      );
      const list = await listBackups(12);
      setBackups(list);
    } catch (err) {
      setBackupFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupsLoading(false);
    }
  };

  const cachePct = stats ? `${(stats.cacheHitRate * 100).toFixed(1)}%` : "0.0%";
  const avgTtft = stats && stats.avgTtftMs !== null ? `${stats.avgTtftMs}ms` : "—";
  const toolEntries = stats
    ? Object.entries(stats.toolBreakdown).sort((a, b) => b[1].totalMs - a[1].totalMs)
    : [];

  const panelBody = (
    <aside
      className={`flex h-full w-[360px] max-w-[calc(100vw-32px)] shrink-0 flex-col bg-[var(--tau-bg-sidebar)] tau-hairline-l ${
        isDrawer ? "shadow-xl" : ""
      }`}
      aria-label="会话检视面板"
    >
      {/* Panel header aligned with TopBar (52px) */}
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 px-3 tau-hairline-b">
        <div className="flex items-center gap-1 rounded-lg bg-slate-900/[0.045] p-0.5 text-[12px]">
          <TabButton
            active={activeTab === "overview"}
            onClick={() => onChangeTab("overview")}
            icon={<Activity className="h-3.5 w-3.5" />}
            label="概览"
          />
          <TabButton
            active={activeTab === "tree"}
            onClick={() => onChangeTab("tree")}
            icon={<GitBranch className="h-3.5 w-3.5" />}
            label={`分支${treeNodes.length > 0 ? ` ${treeNodes.length}` : ""}`}
          />
          <TabButton
            active={activeTab === "safety"}
            onClick={() => onChangeTab("safety")}
            icon={<ShieldCheck className="h-3.5 w-3.5" />}
            label={`安全${grants.length > 0 ? ` ${grants.length}` : ""}`}
          />
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-900/[0.06] hover:text-slate-800"
          title="关闭检视面板"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Tab contents */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3 text-xs">
        {activeTab === "overview" && (
          <div className="space-y-3">
            {/* Context Budget */}
            <div className="rounded-xl bg-white p-3 shadow-[0_1px_2px_rgba(15,23,42,0.03),0_0_0_1px_rgba(15,23,42,0.07)]">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-slate-800">
                  <Layers className="h-3.5 w-3.5 text-indigo-600" />
                  上下文预算
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={contextLoading}
                    onClick={() => void onRefreshContext()}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
                    title="刷新上下文统计"
                  >
                    <RefreshCw className={`h-3 w-3 ${contextLoading ? "animate-spin" : ""}`} />
                  </button>
                  <button
                    type="button"
                    disabled={!canCompact || compacting || running}
                    onClick={handleTriggerCompact}
                    className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-45"
                    title="将当前分支历史压缩为摘要节点 (Compact)"
                  >
                    {compacting ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Minimize2 className="h-3 w-3" />
                    )}
                    {compacting ? "压缩中..." : "压缩 (Compact)"}
                  </button>
                </div>
              </div>

              {contextBudget ? (
                <>
                  <div className="mt-2 flex items-baseline justify-between font-mono text-[11px] text-slate-500">
                    <span>
                      <strong className="text-[13px] text-slate-900">
                        {formatTokens(contextBudget.totalEstimatedTokens)}
                      </strong>{" "}
                      / {formatTokens(contextBudget.contextWindow)} tok
                    </span>
                    <span className="font-semibold text-slate-700">
                      {(contextBudget.usageRatio * 100).toFixed(1)}%
                    </span>
                  </div>

                  <div className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-slate-100">
                    {contextBudget.sections
                      .filter((s) => s.tokens > 0)
                      .map((sec) => {
                        const widthPct = Math.max(0.8, Math.min(100, sec.percentOfWindow * 100));
                        return (
                          <div
                            key={sec.key}
                            className={`${CONTEXT_SECTION_COLORS[sec.key]} h-full transition-all`}
                            style={{ width: `${widthPct}%` }}
                            title={`${sec.label}: ${formatTokens(sec.tokens)} tok (${(sec.percentOfWindow * 100).toFixed(1)}%)`}
                          />
                        );
                      })}
                  </div>

                  {contextBudget.prunedToolResults > 0 && (
                    <div className="mt-2 inline-flex items-center rounded-md bg-emerald-50 px-2 py-0.5 font-mono text-[10.5px] font-medium text-emerald-700">
                      Pruner 节省 {formatTokens(contextBudget.prunerSavedTokens)} tok（
                      {contextBudget.prunedToolResults} 块）
                    </div>
                  )}

                  <div className="mt-2.5 grid grid-cols-2 gap-x-2 gap-y-1.5 text-[11px] text-slate-600">
                    {contextBudget.sections
                      .filter((s) => s.tokens > 0)
                      .map((sec) => (
                        <div key={sec.key} className="flex min-w-0 items-center justify-between gap-1">
                          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-[2px] ${CONTEXT_SECTION_COLORS[sec.key]}`}
                            />
                            <span className="truncate">{sec.label}</span>
                          </span>
                          <span className="shrink-0 font-mono text-slate-800">
                            {formatTokens(sec.tokens)}
                          </span>
                        </div>
                      ))}
                  </div>

                  {contextBudget.recentCacheTrend.length > 0 && (
                    <div className="mt-2.5 border-t border-slate-100 pt-2">
                      <div className="mb-1 text-[10.5px] font-medium text-slate-400">
                        近期 Cache 命中趋势
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {contextBudget.recentCacheTrend.map((pt) => (
                          <span
                            key={pt.turnIndex}
                            className="inline-flex items-center gap-1 rounded bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-600"
                            title={`Turn ${pt.turnIndex}: cache_read=${pt.cacheReadTokens} / input=${pt.inputTokens}`}
                          >
                            T{pt.turnIndex}
                            <strong
                              className={
                                pt.cacheHitRate >= 0.5
                                  ? "text-emerald-700"
                                  : pt.cacheHitRate > 0
                                    ? "text-amber-700"
                                    : "text-slate-400"
                              }
                            >
                              {(pt.cacheHitRate * 100).toFixed(0)}%
                            </strong>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="mt-2 text-[11px] text-slate-400">正在加载上下文估算...</div>
              )}
            </div>

            {/* Metrics 2x2 grid */}
            <div className="grid grid-cols-2 gap-2">
              <MetricTile
                label="Runs / Turns"
                value={`${stats?.runCount ?? 0} / ${stats?.turnCount ?? 0}`}
              />
              <MetricTile
                label="Avg TTFT"
                value={avgTtft}
                sub={stats ? `${(stats.totalMs / 1000).toFixed(1)}s` : undefined}
              />
              <MetricTile
                label="Tokens (In / Out)"
                value={`${formatTokens(stats?.inputTokens ?? 0)} / ${formatTokens(stats?.outputTokens ?? 0)}`}
              />
              <MetricTile
                label="Cache 命中率"
                value={cachePct}
                sub={formatTokens(stats?.cacheReadTokens ?? 0)}
                accent="emerald"
              />
            </div>

            {/* Tool breakdown */}
            {toolEntries.length > 0 && (
              <div className="rounded-xl bg-white p-3 shadow-[0_1px_2px_rgba(15,23,42,0.03),0_0_0_1px_rgba(15,23,42,0.07)]">
                <div className="mb-2 text-[11px] font-medium text-slate-500">
                  工具耗时分布 ({stats?.toolCallCount ?? 0} calls · {stats?.toolErrorCount ?? 0} err)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {toolEntries.map(([name, info]) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1 rounded-md bg-slate-50 px-2 py-1 font-mono text-[10.5px] text-slate-700 ring-1 ring-slate-200/70"
                    >
                      <strong className="text-slate-900">{name}</strong>
                      <span>×{info.count}</span>
                      <span className="text-slate-400">{info.totalMs}ms</span>
                      {info.errors > 0 && <span className="text-rose-600">({info.errors})</span>}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Session meta */}
            <div className="rounded-xl bg-white p-3 shadow-[0_1px_2px_rgba(15,23,42,0.03),0_0_0_1px_rgba(15,23,42,0.07)]">
              <div className="mb-1.5 text-[11px] font-medium text-slate-500">会话环境</div>
              <div className="space-y-1 text-[11px] text-slate-600">
                <div className="flex items-center gap-1.5 truncate" title={cwd}>
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span className="truncate font-mono text-slate-700">{cwd || "—"}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Model</span>
                  <span className="truncate font-mono text-slate-800">
                    {profile ? `${profile} · ` : ""}
                    {model}
                  </span>
                </div>
                {provider && provider !== "unknown" && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Provider</span>
                    <span className="font-mono text-slate-700">{provider}</span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Session ID</span>
                  <span className="truncate font-mono text-slate-700">{sessionId ?? "—"}</span>
                </div>
                {version && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Version</span>
                    <span className="font-mono text-slate-700">v{version}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {activeTab === "tree" && (
          <div className="flex h-full flex-col">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-slate-500">
                点击任意节点切换分支 (Checkout)
              </span>
              <div className="flex items-center gap-1">
                {(hiddenCount > 0 || showInternal) && (
                  <button
                    type="button"
                    onClick={() => setShowInternal((v) => !v)}
                    className={`inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[10.5px] transition ${
                      showInternal
                        ? "border-slate-300 bg-slate-100 text-slate-800"
                        : "border-slate-200 bg-white text-slate-500 hover:text-slate-800"
                    }`}
                    title={
                      showInternal
                        ? "隐藏内部 ToolRes 节点"
                        : `显示 ${hiddenCount} 个内部 ToolRes 节点`
                    }
                  >
                    {showInternal ? (
                      <EyeOff className="h-3 w-3" />
                    ) : (
                      <Eye className="h-3 w-3" />
                    )}
                    {showInternal ? "精简" : `+${hiddenCount}`}
                  </button>
                )}
                <button
                  type="button"
                  disabled={!canCompact || compacting || running}
                  onClick={handleTriggerCompact}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10.5px] font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-45"
                  title="压缩当前分支历史为摘要节点 (Compact)"
                >
                  {compacting ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Minimize2 className="h-3 w-3" />
                  )}
                  Compact
                </button>
              </div>
            </div>

            {treeNodes.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-white/70 px-4 py-10 text-center text-xs text-slate-400">
                <Sparkles className="mb-2 h-4 w-4 text-slate-300" />
                发送首条消息后生成会话树
              </div>
            ) : (
              <div className="space-y-1">
                {treeNodes.map(({ entry, depth, onActivePath }) => {
                  const isLeaf = entry.id === leafId;
                  const meta = summarizeEntry(entry);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      disabled={running}
                      onClick={() => onCheckout(entry.id)}
                      style={{ paddingLeft: `${10 + depth * 12}px` }}
                      className={`group flex w-full flex-col gap-0.5 rounded-lg border py-1.5 pr-2.5 text-left transition disabled:cursor-not-allowed ${
                        isLeaf
                          ? "border-blue-300/90 bg-blue-50/70"
                          : onActivePath
                            ? "border-transparent bg-white shadow-[0_0_0_1px_rgba(15,23,42,0.05)] hover:border-slate-200"
                            : "border-transparent bg-white/50 opacity-65 hover:border-slate-200 hover:bg-white hover:opacity-100"
                      }`}
                      title={`点击切换分支到 ${entry.id.slice(0, 8)}`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded border px-1 py-px text-[10px] font-medium ${meta.tone}`}
                        >
                          {meta.badge}
                        </span>
                        <span className="font-mono text-[10px] text-slate-400">
                          {entry.id.slice(0, 8)}
                        </span>
                        {isLeaf && (
                          <span className="ml-auto rounded bg-blue-600 px-1.5 py-px text-[9px] font-semibold text-white">
                            HEAD
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-slate-600">{meta.preview}</div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === "safety" && (
          <div className="space-y-3">
            {/* Session Grants */}
            <div className="rounded-xl bg-white p-3 shadow-[0_1px_2px_rgba(15,23,42,0.03),0_0_0_1px_rgba(15,23,42,0.07)]">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-slate-800">
                  <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
                  会话授权 ({grants.length})
                </span>
                {grants.length > 0 && (
                  <button
                    type="button"
                    onClick={onClearGrants}
                    className="rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10.5px] font-medium text-rose-700 transition hover:bg-rose-100"
                  >
                    全部撤销
                  </button>
                )}
              </div>
              {grants.length === 0 ? (
                <div className="mt-2 text-[11px] leading-relaxed text-slate-400">
                  当前会话暂无免密授权。审批时选择 Allow session 将在此列出并可随时撤销。
                </div>
              ) : (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {grants.map((grantKey) => (
                    <span
                      key={grantKey}
                      className="inline-flex items-center gap-1 rounded-md border border-blue-200/80 bg-blue-50/70 px-2 py-0.5 font-mono text-[11px] text-blue-900"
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

            {/* Write-before backups */}
            <div className="rounded-xl bg-white p-3 shadow-[0_1px_2px_rgba(15,23,42,0.03),0_0_0_1px_rgba(15,23,42,0.07)]">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-slate-800">
                  <History className="h-3.5 w-3.5 text-slate-600" />
                  写前快照 ({backups.length})
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={backupsLoading}
                    onClick={() => void refreshBackups()}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
                    title="刷新快照列表"
                  >
                    <RefreshCw className={`h-3 w-3 ${backupsLoading ? "animate-spin" : ""}`} />
                  </button>
                  {backups.length > 0 && (
                    <button
                      type="button"
                      disabled={backupsLoading}
                      onClick={() => void handleRestore()}
                      className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10.5px] font-medium text-amber-800 transition hover:bg-amber-100 disabled:opacity-45"
                    >
                      <RotateCcw className="h-3 w-3 shrink-0" />
                      撤销最近
                    </button>
                  )}
                </div>
              </div>

              {backupFeedback && (
                <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] leading-relaxed text-emerald-800">
                  {backupFeedback}
                </div>
              )}

              {backups.length === 0 ? (
                <div className="mt-2 text-[11px] leading-relaxed text-slate-400">
                  暂无写前快照（每次 write/edit 覆写前都会自动留存至 .tau/backups/）。
                </div>
              ) : (
                <div className="mt-2.5 space-y-1.5">
                  {backups.map((b) => (
                    <div
                      key={b.id}
                      className="flex items-center justify-between gap-2 rounded-lg bg-slate-50/90 px-2.5 py-1.5 ring-1 ring-slate-200/60"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11px] font-medium text-slate-800">
                          {b.targetPath}
                        </div>
                        <div className="font-mono text-[10px] text-slate-400">
                          {b.id} · {b.sizeBytes} B
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={backupsLoading}
                        onClick={() => void handleRestore(b.id)}
                        className="shrink-0 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 transition hover:border-amber-300 hover:bg-amber-50 hover:text-amber-900 disabled:opacity-45"
                      >
                        恢复
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );

  if (isDrawer) {
    return (
      <div className="fixed inset-0 z-40 flex justify-end">
        <div
          className="fixed inset-0 bg-slate-900/15 backdrop-blur-[1px]"
          onClick={onClose}
          aria-hidden="true"
        />
        <div className="relative z-10 h-full">{panelBody}</div>
      </div>
    );
  }

  return panelBody;
}

function TabButton({
  active,
  onClick,
  icon,
  label,
}: {
  readonly active: boolean;
  readonly onClick: () => void;
  readonly icon: React.ReactNode;
  readonly label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 font-medium transition ${
        active
          ? "bg-white text-slate-950 shadow-2xs"
          : "text-slate-500 hover:text-slate-800"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function MetricTile({
  label,
  value,
  sub,
  accent,
}: {
  readonly label: string;
  readonly value: string;
  readonly sub?: string;
  readonly accent?: "emerald";
}) {
  return (
    <div className="rounded-xl bg-white px-3 py-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.03),0_0_0_1px_rgba(15,23,42,0.07)]">
      <div className="text-[10.5px] text-slate-400">{label}</div>
      <div
        className={`mt-0.5 font-mono text-[13px] font-semibold ${
          accent === "emerald" ? "text-emerald-700" : "text-slate-900"
        }`}
      >
        {value}
      </div>
      {sub && <div className="mt-0.5 font-mono text-[10px] text-slate-400">{sub}</div>}
    </div>
  );
}
