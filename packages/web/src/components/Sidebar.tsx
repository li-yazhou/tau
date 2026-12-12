import { Eye, EyeOff, GitBranch, Minimize2, Plus, ShieldAlert, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import type { SessionEntry, SessionSummary } from "../api/types";

interface SidebarProps {
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: string | null;
  readonly tree: readonly SessionEntry[];
  readonly leafId: string | null;
  readonly running: boolean;
  readonly onSelectSession: (id: string) => void;
  readonly onCreateSession: () => void;
  readonly onCheckout: (entryId: string) => void;
  readonly onCompact: () => void;
}

interface TreeDisplayNode {
  readonly entry: SessionEntry;
  readonly depth: number;
  readonly onActivePath: boolean;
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
      preview: entry.summary.replace(/\s+/g, " ").slice(0, 44) || "摘要压缩节点",
      tone: "bg-indigo-50 text-indigo-700 border-indigo-200",
    };
  }
  if (entry.type === "branch_label") {
    return {
      badge: "Label",
      preview: entry.label,
      tone: "bg-slate-100 text-slate-600 border-slate-200",
    };
  }
  if (entry.type === "model_change") {
    return {
      badge: "Model",
      preview: entry.profile ? `${entry.profile} (${entry.model})` : entry.model,
      tone: "bg-amber-50 text-amber-700 border-amber-200",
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
        tone: "bg-slate-100 text-slate-500 border-slate-200",
      };
    }
    const imgPrefix = imageCount > 0 ? `[${imageCount} 图] ` : "";
    return {
      badge: "User",
      preview: `${imgPrefix}${textParts}`.trim().slice(0, 46) || "(空消息)",
      tone: "bg-blue-50 text-blue-700 border-blue-200",
    };
  }

  const toolCalls = blocks
    .filter((b): b is Extract<typeof b, { type: "tool_use" }> => b.type === "tool_use")
    .map((b) => b.name);
  const preview =
    textParts.slice(0, 46) ||
    (toolCalls.length > 0 ? `调用 ${toolCalls.join(", ")}` : "(无文本)");
  return {
    badge: "Tau",
    preview,
    tone: "bg-emerald-50 text-emerald-700 border-emerald-200",
  };
}

export function Sidebar({
  sessions,
  activeSessionId,
  tree,
  leafId,
  running,
  onSelectSession,
  onCreateSession,
  onCheckout,
  onCompact,
}: SidebarProps) {
  const [showInternal, setShowInternal] = useState(false);
  const { nodes: treeNodes, hiddenCount } = useMemo(
    () => buildTreeNodes(tree, leafId, showInternal),
    [tree, leafId, showInternal]
  );

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <div
          className="flex min-w-0 items-center gap-2 select-none"
          title="Tau Harness (τ = 2π)"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 128 128"
            fill="none"
            className="h-6 w-6 shrink-0 text-slate-950"
            aria-hidden="true"
          >
            <path
              d="M 63.92 54.42 C 63.58 54.7 62.69 55.67 61.9 56.08 C 61.11 56.49 60.14 56.8 59.19 56.87 C 58.24 56.94 57.16 56.82 56.19 56.48 C 55.22 56.14 54.2 55.57 53.39 54.82 C 52.58 54.07 51.82 53.07 51.34 51.98 C 50.86 50.89 50.54 49.58 50.53 48.3 C 50.52 47.02 50.76 45.58 51.3 44.32 C 51.84 43.06 52.69 41.74 53.76 40.73 C 54.83 39.71 56.24 38.77 57.73 38.23 C 59.22 37.69 61.01 37.37 62.71 37.47 C 64.42 37.57 66.32 38.01 67.96 38.84 C 69.6 39.67 71.28 40.92 72.54 42.44 C 73.8 43.96 74.93 45.92 75.53 47.96 C 76.13 50 76.4 52.41 76.12 54.67 C 75.84 56.94 75.08 59.43 73.83 61.55 C 72.58 63.67 70.77 65.81 68.63 67.37 C 66.49 68.93 63.78 70.26 61.01 70.88 C 58.24 71.5 54.99 71.66 51.99 71.09 C 48.99 70.52 45.73 69.29 43.01 67.44 C 40.29 65.59 37.58 62.98 35.69 59.99 C 33.8 57 32.25 53.28 31.66 49.52 C 31.07 45.77 31.13 41.42 32.16 37.46 C 33.18 33.5 35.11 29.25 37.81 25.78 C 40.51 22.31 44.23 18.93 48.38 16.66 C 52.53 14.39 57.64 12.63 62.7 12.17 C 67.76 11.71 73.56 12.17 78.76 13.88 C 83.96 15.59 89.48 18.52 93.88 22.43 C 98.28 26.34 102.47 31.59 105.14 37.32 C 107.81 43.05 109.71 50.04 109.89 56.84 C 110.07 63.64 108.96 71.34 106.23 78.13 C 103.5 84.92 99.12 92.05 93.52 97.58 C 87.92 103.11 80.54 108.26 72.65 111.33 C 64.76 114.4 55.28 116.33 46.19 115.99 C 37.09 115.64 22.76 110.38 18.08 109.26"
              stroke="currentColor"
              strokeWidth="7.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path d="M 46.22 69.25 Q 27.15 82.25 18.08 109.26" stroke="currentColor" strokeWidth="6" strokeLinecap="round" />
            <path d="M 65.61 69.22 Q 81.84 81.43 77.41 109.2" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
            <path d="M 75.66 57.13 Q 92.75 53.57 108.17 72.18" stroke="currentColor" strokeWidth="4.6" strokeLinecap="round" />
            <path d="M 73.55 43.77 Q 80.95 30.72 101.71 31.32" stroke="currentColor" strokeWidth="4.2" strokeLinecap="round" />
            <path d="M 63.73 37.56 Q 59.5 25.37 71.66 12.3" stroke="currentColor" strokeWidth="3.8" strokeLinecap="round" />
            <path d="M 54.14 40.38 Q 43.87 36.2 42.34 20.92" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" />
            <path d="M 50.53 48.16 Q 42 52.42 31.26 44.75" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            <path d="M 53.5 54.92 Q 51.42 62.84 40.37 65.42" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
            <path d="M 59.55 56.83 Q 63.49 62.67 58.89 71.27" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
            <circle cx="63.92" cy="54.42" r="4.5" fill="currentColor" />
          </svg>
          <span className="flex items-baseline gap-1.5 whitespace-nowrap leading-none">
            <span className="text-[16px] font-bold tracking-[0.06em] text-slate-950">TAU</span>
            <span className="text-[13px] font-medium tracking-[0.1em] text-slate-500">HARNESS</span>
          </span>
        </div>
        <button
          type="button"
          onClick={onCreateSession}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50 hover:text-slate-900"
          title="新建隔离会话"
        >
          <Plus className="h-3.5 w-3.5" />
          新建
        </button>
      </div>

      {/* 会话列表 */}
      <div className="border-b border-slate-200 px-3 py-2.5">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            会话 ({sessions.length})
          </span>
        </div>
        <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
          {sessions.map((s) => {
            const isActive = s.id === activeSessionId;
            const relTime = formatRelativeTime(s.updatedAt);
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onSelectSession(s.id)}
                className={`flex w-full flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-left text-xs transition ${
                  isActive
                    ? "bg-slate-900 text-white"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-1.5">
                  <span className="flex min-w-0 items-center gap-1.5">
                    {s.running && (
                      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-blue-400" />
                    )}
                    <span className={`truncate ${s.title ? "font-medium" : "font-mono"}`}>
                      {s.title ?? s.id}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {s.pendingApprovals > 0 && (
                      <span
                        className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium ${
                          isActive
                            ? "bg-amber-400/20 text-amber-200"
                            : "bg-amber-100 text-amber-700"
                        }`}
                      >
                        <ShieldAlert className="h-2.5 w-2.5" />
                        {s.pendingApprovals}
                      </span>
                    )}
                    {relTime && (
                      <span className={`text-[10px] ${isActive ? "text-slate-300" : "text-slate-400"}`}>
                        {relTime}
                      </span>
                    )}
                  </span>
                </div>
                <div
                  className={`flex items-center justify-between text-[10px] ${
                    isActive ? "text-slate-300" : "text-slate-400"
                  }`}
                >
                  <span className="truncate font-mono">{s.id}</span>
                  <span>{s.loaded ? `${s.messageCount} 条` : "磁盘"}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 树状会话分支 */}
      <div className="flex min-h-0 flex-1 flex-col px-3 py-2.5">
        <div className="mb-2 flex items-center justify-between gap-1 px-1">
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <GitBranch className="h-3 w-3" />
            Tree ({treeNodes.length})
          </span>
          <div className="flex items-center gap-1">
            {(hiddenCount > 0 || showInternal) && (
              <button
                type="button"
                onClick={() => setShowInternal((v) => !v)}
                className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] transition ${
                  showInternal
                    ? "border-slate-300 bg-slate-100 text-slate-800"
                    : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-700"
                }`}
                title={showInternal ? "隐藏内部 ToolRes 节点" : `显示 ${hiddenCount} 个内部 ToolRes 节点`}
              >
                {showInternal ? <EyeOff className="h-2.5 w-2.5" /> : <Eye className="h-2.5 w-2.5" />}
                {showInternal ? "精简" : `+${hiddenCount}`}
              </button>
            )}
            <button
              type="button"
              disabled={running || tree.length < 2}
              onClick={onCompact}
              className="inline-flex items-center gap-1 rounded border border-indigo-200 bg-indigo-50/70 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-40"
              title="压缩当前分支历史为摘要节点 (Compact)"
            >
              <Minimize2 className="h-3 w-3" />
              Compact
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
          {treeNodes.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 px-3 py-8 text-center text-xs text-slate-400">
              <Sparkles className="mb-1.5 h-4 w-4 text-slate-300" />
              发送首条消息后生成会话树
            </div>
          ) : (
            treeNodes.map(({ entry, depth, onActivePath }) => {
              const isLeaf = entry.id === leafId;
              const meta = summarizeEntry(entry);
              return (
                <button
                  key={entry.id}
                  type="button"
                  disabled={running}
                  onClick={() => onCheckout(entry.id)}
                  style={{ paddingLeft: `${8 + depth * 12}px` }}
                  className={`group flex w-full flex-col gap-0.5 rounded-md border py-1.5 pr-2 text-left transition disabled:cursor-not-allowed ${
                    isLeaf
                      ? "border-blue-300 bg-blue-50/70"
                      : onActivePath
                        ? "border-transparent bg-slate-50/80 hover:border-slate-200 hover:bg-slate-100/70"
                        : "border-transparent opacity-65 hover:border-slate-200 hover:bg-slate-50 hover:opacity-100"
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
                      <span className="ml-auto rounded bg-blue-600 px-1 py-px text-[9px] font-semibold text-white">
                        HEAD
                      </span>
                    )}
                  </div>
                  <div className="truncate text-[11px] text-slate-600">{meta.preview}</div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
}
