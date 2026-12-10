import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  Loader2,
  Terminal,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import { Streamdown } from "streamdown";
import type { ContentBlock, LiveActivitySnapshot, Message } from "../api/types";

const REMARK_PLUGINS = [remarkGfm, remarkCjkFriendly];
const SHIKI_LIGHT: ["github-light", "github-light"] = ["github-light", "github-light"];

interface MessageListProps {
  readonly messages: readonly Message[];
  readonly liveActivity: LiveActivitySnapshot | null;
  readonly running: boolean;
}

interface ToolPair {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly result?: { readonly content: string; readonly isError?: boolean };
}

function formatInputPreview(input: Record<string, unknown>): string {
  const path = input["path"];
  if (typeof path === "string" && path) return path;
  const cmd = input["command"];
  if (typeof cmd === "string" && cmd) return cmd.slice(0, 80);
  const query = input["query"] ?? input["pattern"] ?? input["url"];
  if (typeof query === "string" && query) return query.slice(0, 80);
  const raw = JSON.stringify(input);
  return raw.length > 80 ? `${raw.slice(0, 80)}...` : raw;
}

function ActivityCollapse({
  thinking,
  tools,
  defaultOpen = false,
}: {
  readonly thinking: string;
  readonly tools: readonly ToolPair[];
  readonly defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const parts: string[] = [];
  if (thinking.trim()) parts.push("思考过程");
  if (tools.length > 0) parts.push(`${tools.length} tool call${tools.length > 1 ? "s" : ""}`);
  const summaryLabel = parts.join(" · ") || "执行过程";

  return (
    <div className="mb-2 rounded-lg border border-slate-200 bg-slate-50/80 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-slate-600 transition hover:text-slate-900"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
        <span className="font-medium">Worked</span>
        <span className="text-slate-400">·</span>
        <span>{summaryLabel}</span>
      </button>

      {open && (
        <div className="space-y-2 border-t border-slate-200 px-3 py-2.5">
          {thinking.trim() && (
            <div className="rounded-md border border-slate-200/80 bg-white px-2.5 py-2 text-[12px] whitespace-pre-wrap text-slate-600">
              {thinking}
            </div>
          )}
          {tools.map((tool) => (
            <div
              key={tool.id}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-2"
            >
              <div className="flex items-center gap-1.5 font-mono text-[11px]">
                {tool.result?.isError ? (
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                )}
                <span className="font-semibold text-slate-800">{tool.name}</span>
                <span className="truncate text-slate-500">{formatInputPreview(tool.input)}</span>
              </div>
              {tool.result && (
                <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-slate-50 p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-700">
                  {tool.result.content.slice(0, 1800)}
                  {tool.result.content.length > 1800 ? "\n... (输出已截断)" : ""}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function LiveActivityPanel({ activity }: { readonly activity: LiveActivitySnapshot }) {
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, (Date.now() - activity.startedAt) / 1000)
  );
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    const update = (): void => {
      setElapsedSec(Math.max(0, (Date.now() - activity.startedAt) / 1000));
    };
    update();
    const timer = window.setInterval(update, 200);
    return () => window.clearInterval(timer);
  }, [activity.startedAt]);

  return (
    <div className="space-y-2.5">
      <div className="rounded-lg border border-blue-200 bg-blue-50/50 text-xs">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left text-blue-900"
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" />
          <span className="font-medium">Working for {elapsedSec.toFixed(1)}s</span>
          {activity.tools.length > 0 && (
            <span className="text-blue-700/80">
              · {activity.tools.length} tool{activity.tools.length > 1 ? "s" : ""}
            </span>
          )}
          <span className="ml-auto text-blue-500">
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
        </button>

        {expanded && (activity.streamingThinking || activity.tools.length > 0) && (
          <div className="space-y-2 border-t border-blue-200/70 px-3 py-2.5">
            {activity.streamingThinking && (
              <div className="max-h-40 overflow-y-auto rounded-md border border-blue-100 bg-white px-2.5 py-2 text-[12px] whitespace-pre-wrap text-slate-600">
                {activity.streamingThinking}
              </div>
            )}
            {activity.tools.map((tool) => (
              <div
                key={tool.toolUseId}
                className="rounded-md border border-slate-200 bg-white px-2.5 py-2"
              >
                <div className="flex items-center gap-1.5 font-mono text-[11px]">
                  {tool.status === "running" ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" />
                  ) : tool.status === "error" ? (
                    <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                  )}
                  <Terminal className="h-3 w-3 shrink-0 text-slate-400" />
                  <span className="font-semibold text-slate-800">{tool.name}</span>
                  <span className="truncate text-slate-500">{formatInputPreview(tool.input)}</span>
                  {tool.durationMs !== undefined && (
                    <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-[10px] text-slate-400">
                      <Clock className="h-2.5 w-2.5" />
                      {tool.durationMs}ms
                    </span>
                  )}
                </div>
                {(tool.progress || tool.resultContent) && (
                  <pre className="mt-1.5 max-h-36 overflow-auto rounded bg-slate-50 p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-700">
                    {tool.resultContent ?? tool.progress}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {activity.streamingText && (
        <div className="tau-markdown rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
          <Streamdown
            mode="streaming"
            isAnimating={true}
            remarkPlugins={REMARK_PLUGINS}
            shikiTheme={SHIKI_LIGHT}
            controls={{ code: true, table: true, mermaid: false }}
          >
            {activity.streamingText}
          </Streamdown>
        </div>
      )}
    </div>
  );
}

export function MessageList({ messages, liveActivity, running }: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  const toolResultsById = useMemo(() => {
    const map = new Map<string, { readonly content: string; readonly isError?: boolean }>();
    for (const msg of messages) {
      if (msg.role !== "user") continue;
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          map.set(block.toolUseId, {
            content: block.content,
            ...(block.isError !== undefined ? { isError: block.isError } : {}),
          });
        }
      }
    }
    return map;
  }, [messages]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 80;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, liveActivity?.streamingText, liveActivity?.tools.length, running]);

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="min-h-0 flex-1 overflow-y-auto px-6 py-5"
    >
      <div className="mx-auto max-w-3xl space-y-4">
        {messages.length === 0 && !liveActivity && (
          <div className="mt-14 rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs">
            <div className="text-base font-semibold text-slate-900">Tau 轻量控制面调试台</div>
            <p className="mt-2 text-sm text-slate-500">
              Snapshot-First 持久 SSE · 树状分支切换 · Diff 异步审批 · Steering / Follow-up 双队列
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2 text-xs text-slate-600">
              <span className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1">
                用 glob 列出 packages/ 目录结构
              </span>
              <span className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1">
                读取 package.json 并总结脚本命令
              </span>
            </div>
          </div>
        )}

        {messages.map((msg, idx) => {
          if (msg.role === "user") {
            const textBlocks = msg.content.filter(
              (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text"
            );
            const joined = textBlocks.map((b) => b.text).join("\n").trim();
            if (!joined) {
              // Pure tool_result carrier message — rendered inside the preceding assistant turn
              return null;
            }

            if (joined.startsWith("[Compacted conversation summary]")) {
              const summaryBody = joined.replace(/^\[Compacted conversation summary\]\s*/i, "");
              return (
                <div
                  key={`compact-${idx}`}
                  className="rounded-xl border border-indigo-200 bg-indigo-50/50 px-4 py-3"
                >
                  <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-indigo-700">
                    <Layers className="h-3.5 w-3.5" />
                    Compaction 历史摘要分界
                  </div>
                  <div className="text-xs leading-relaxed whitespace-pre-wrap text-indigo-950/80">
                    {summaryBody}
                  </div>
                </div>
              );
            }

            return (
              <div key={`user-${idx}`} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl bg-slate-900 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-white shadow-xs">
                  {joined}
                </div>
              </div>
            );
          }

          // Assistant message
          const thinking = msg.content
            .filter((b): b is Extract<ContentBlock, { type: "thinking" }> => b.type === "thinking")
            .map((b) => b.thinking)
            .join("\n")
            .trim();
          const tools: ToolPair[] = msg.content
            .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
            .map((b) => {
              const res = toolResultsById.get(b.id);
              return {
                id: b.id,
                name: b.name,
                input: b.input,
                ...(res ? { result: res } : {}),
              };
            });
          const text = msg.content
            .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join("\n")
            .trim();

          return (
            <div key={`assistant-${idx}`} className="space-y-1">
              {(thinking || tools.length > 0) && (
                <ActivityCollapse thinking={thinking} tools={tools} />
              )}
              {text && (
                <div className="tau-markdown rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
                  <Streamdown
                    mode="static"
                    remarkPlugins={REMARK_PLUGINS}
                    shikiTheme={SHIKI_LIGHT}
                    controls={{ code: true, table: true, mermaid: false }}
                  >
                    {text}
                  </Streamdown>
                </div>
              )}
            </div>
          );
        })}

        {running && liveActivity && <LiveActivityPanel activity={liveActivity} />}
      </div>
    </div>
  );
}
