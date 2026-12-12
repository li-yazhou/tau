import {
  ArrowDown,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Layers,
  Loader2,
  MessageSquareText,
  Terminal,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import { Streamdown } from "streamdown";
import type { ContentBlock, ImageBlock, LiveActivitySnapshot, Message } from "../api/types";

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

type RenderItem =
  | {
      readonly kind: "user";
      readonly key: string;
      readonly text: string;
      readonly images: readonly ImageBlock[];
    }
  | { readonly kind: "compaction"; readonly key: string; readonly summary: string }
  | {
      readonly kind: "assistant_group";
      readonly key: string;
      readonly thinkingParts: readonly string[];
      readonly intermediateNotes: readonly string[];
      readonly tools: readonly ToolPair[];
      readonly finalText: string;
    };

function formatInputPreview(input: Record<string, unknown>): string {
  const path = input["path"];
  if (typeof path === "string" && path) return path;
  const cmd = input["command"];
  if (typeof cmd === "string" && cmd) return cmd.slice(0, 88);
  const query = input["query"] ?? input["pattern"] ?? input["url"];
  if (typeof query === "string" && query) return query.slice(0, 88);
  const raw = JSON.stringify(input);
  return raw.length > 88 ? `${raw.slice(0, 88)}...` : raw;
}

function summarizeThinking(text: string): string {
  const firstLine = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return "思考过程";
  return firstLine.length > 80 ? `${firstLine.slice(0, 80)}...` : firstLine;
}

function isCompactionText(text: string): boolean {
  return (
    text.startsWith("[Conversation summary up to entry") ||
    text.startsWith("[Compacted conversation summary]")
  );
}

function stripCompactionHeader(text: string): string {
  return text
    .replace(/^\[Conversation summary up to entry [^\]]+\]\s*/i, "")
    .replace(/^\[Compacted conversation summary\]\s*/i, "");
}

function groupMessagesForRender(
  messages: readonly Message[],
  toolResultsById: Map<string, { readonly content: string; readonly isError?: boolean }>
): RenderItem[] {
  const items: RenderItem[] = [];
  let pendingGroup: {
    key: string;
    thinkingParts: string[];
    intermediateNotes: string[];
    tools: ToolPair[];
    finalText: string;
  } | null = null;

  const flushGroup = (): void => {
    if (!pendingGroup) return;
    items.push({
      kind: "assistant_group",
      key: pendingGroup.key,
      thinkingParts: pendingGroup.thinkingParts,
      intermediateNotes: pendingGroup.intermediateNotes,
      tools: pendingGroup.tools,
      finalText: pendingGroup.finalText,
    });
    pendingGroup = null;
  };

  messages.forEach((msg, idx) => {
    if (msg.role === "user") {
      const joined = msg.content
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      const images = msg.content.filter((b): b is ImageBlock => b.type === "image");
      if (!joined && images.length === 0) {
        return;
      }

      flushGroup();
      if (images.length === 0 && isCompactionText(joined)) {
        items.push({
          kind: "compaction",
          key: `compact-${idx}`,
          summary: stripCompactionHeader(joined),
        });
      } else {
        items.push({
          kind: "user",
          key: `user-${idx}`,
          text: joined,
          images,
        });
      }
      return;
    }

    if (!pendingGroup) {
      pendingGroup = {
        key: `assistant-${idx}`,
        thinkingParts: [],
        intermediateNotes: [],
        tools: [],
        finalText: "",
      };
    } else if (pendingGroup.finalText) {
      pendingGroup.intermediateNotes.push(pendingGroup.finalText);
      pendingGroup.finalText = "";
    }

    const thinking = msg.content
      .filter((b): b is Extract<ContentBlock, { type: "thinking" }> => b.type === "thinking")
      .map((b) => b.thinking)
      .join("\n")
      .trim();
    if (thinking) {
      pendingGroup.thinkingParts.push(thinking);
    }

    const stepTools: ToolPair[] = msg.content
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
    pendingGroup.tools.push(...stepTools);

    const text = msg.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (text) {
      pendingGroup.finalText = text;
    }
  });

  flushGroup();
  return items;
}

function CopyButton({ text }: { readonly text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = (): void => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-400 transition hover:bg-slate-900/[0.05] hover:text-slate-700"
      title="复制 Markdown"
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-emerald-600" />
          <span className="text-emerald-700">已复制</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" />
          复制
        </>
      )}
    </button>
  );
}

function DisclosureRow({
  icon,
  title,
  summary,
  trailing,
  defaultOpen = false,
  children,
}: {
  readonly icon: React.ReactNode;
  readonly title: string;
  readonly summary?: string;
  readonly trailing?: React.ReactNode;
  readonly defaultOpen?: boolean;
  readonly children?: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const expandable = Boolean(children);

  return (
    <div className="min-w-0">
      <button
        type="button"
        disabled={!expandable}
        onClick={() => expandable && setOpen((v) => !v)}
        className={`group flex h-7 w-full items-center gap-1.5 rounded-lg px-2 text-left text-[12.5px] transition ${
          expandable ? "hover:bg-slate-900/[0.04]" : "cursor-default"
        }`}
      >
        <span className="relative flex h-4 w-4 shrink-0 items-center justify-center">
          <span
            className={
              expandable
                ? "transition-opacity duration-100 group-hover:opacity-0"
                : ""
            }
          >
            {icon}
          </span>
          {expandable && (
            <span className="absolute inset-0 flex items-center justify-center text-slate-500 opacity-0 transition-opacity duration-100 group-hover:opacity-100">
              {open ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </span>
          )}
        </span>

        <span className="shrink-0 font-medium text-slate-700">{title}</span>
        {summary && (
          <>
            <span className="h-0.5 w-0.5 shrink-0 rounded-full bg-slate-300" />
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-slate-400">
              {summary}
            </span>
          </>
        )}
        {trailing && <span className="ml-auto shrink-0">{trailing}</span>}
      </button>

      {open && children && (
        <div className="mt-1 mb-1.5 ml-5 rounded-xl bg-[#f9fafb] p-2.5 ring-1 ring-slate-200/75">
          {children}
        </div>
      )}
    </div>
  );
}

function ActivityCollapse({
  thinkingParts,
  intermediateNotes,
  tools,
}: {
  readonly thinkingParts: readonly string[];
  readonly intermediateNotes: readonly string[];
  readonly tools: readonly ToolPair[];
}) {
  const [open, setOpen] = useState(false);
  const parts: string[] = [];
  if (thinkingParts.length > 0) parts.push("思考过程");
  if (tools.length > 0) parts.push(`${tools.length} tool call${tools.length > 1 ? "s" : ""}`);
  if (parts.length === 0 && intermediateNotes.length > 0) {
    parts.push(`${intermediateNotes.length} 中间步骤`);
  }
  const summaryLabel = parts.join(" · ") || "执行过程";

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 items-center gap-1.5 rounded-lg px-1.5 text-[12.5px] text-slate-500 transition hover:bg-slate-900/[0.04] hover:text-slate-900"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
        )}
        <span className="font-medium text-slate-700">Worked</span>
        <span className="text-slate-300">·</span>
        <span>{summaryLabel}</span>
      </button>

      {open && (
        <div className="mt-1 space-y-0.5 border-l border-slate-200/80 pl-2">
          {thinkingParts.map((thought, i) => (
            <DisclosureRow
              key={`thought-${i}`}
              icon={<Brain className="h-3.5 w-3.5 text-slate-400" />}
              title="Thinking"
              summary={summarizeThinking(thought)}
            >
              <div className="max-h-56 overflow-y-auto text-[12px] leading-relaxed whitespace-pre-wrap text-slate-600">
                {thought}
              </div>
            </DisclosureRow>
          ))}

          {intermediateNotes.map((note, i) => (
            <DisclosureRow
              key={`note-${i}`}
              icon={<MessageSquareText className="h-3.5 w-3.5 text-slate-400" />}
              title="Note"
              summary={note.slice(0, 72)}
            >
              <div className="max-h-48 overflow-y-auto text-[12px] leading-relaxed whitespace-pre-wrap text-slate-700">
                {note}
              </div>
            </DisclosureRow>
          ))}

          {tools.map((tool) => (
            <DisclosureRow
              key={tool.id}
              icon={
                tool.result?.isError ? (
                  <XCircle className="h-3.5 w-3.5 text-rose-500" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                )
              }
              title={tool.name}
              summary={formatInputPreview(tool.input)}
            >
              <div className="space-y-2">
                <div>
                  <div className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    Input
                  </div>
                  <pre className="max-h-32 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-700 ring-1 ring-slate-200/70">
                    {JSON.stringify(tool.input, null, 2)}
                  </pre>
                </div>
                {tool.result && (
                  <div>
                    <div className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                      Output
                    </div>
                    <pre className="max-h-44 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-700 ring-1 ring-slate-200/70">
                      {tool.result.content.slice(0, 2200)}
                      {tool.result.content.length > 2200 ? "\n... (输出已截断)" : ""}
                    </pre>
                  </div>
                )}
              </div>
            </DisclosureRow>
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
      <div>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex h-7 items-center gap-1.5 rounded-lg px-1.5 text-[12.5px] text-blue-700 transition hover:bg-blue-50/70"
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" />
          <span className="font-medium">Working for {elapsedSec.toFixed(1)}s</span>
          {activity.tools.length > 0 && (
            <span className="text-blue-500/90">
              · {activity.tools.length} tool{activity.tools.length > 1 ? "s" : ""}
            </span>
          )}
          <span className="text-blue-400">
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </span>
        </button>

        {expanded && (activity.streamingThinking || activity.tools.length > 0) && (
          <div className="mt-1 space-y-0.5 border-l border-blue-200/80 pl-2">
            {activity.streamingThinking && (
              <DisclosureRow
                icon={<Brain className="h-3.5 w-3.5 text-blue-500" />}
                title="Thinking"
                summary={summarizeThinking(activity.streamingThinking)}
                defaultOpen={activity.tools.length === 0}
              >
                <div className="max-h-40 overflow-y-auto text-[12px] leading-relaxed whitespace-pre-wrap text-slate-600">
                  {activity.streamingThinking}
                </div>
              </DisclosureRow>
            )}

            {activity.tools.map((tool) => (
              <DisclosureRow
                key={tool.toolUseId}
                icon={
                  tool.status === "running" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" />
                  ) : tool.status === "error" ? (
                    <XCircle className="h-3.5 w-3.5 text-rose-500" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                  )
                }
                title={tool.name}
                summary={formatInputPreview(tool.input)}
                defaultOpen={tool.status === "running" && Boolean(tool.progress)}
                trailing={
                  tool.durationMs !== undefined ? (
                    <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px] text-slate-400">
                      <Clock className="h-2.5 w-2.5" />
                      {tool.durationMs}ms
                    </span>
                  ) : (
                    <Terminal className="h-3 w-3 text-slate-300" />
                  )
                }
              >
                {(tool.progress || tool.resultContent) ? (
                  <pre className="max-h-40 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-700 ring-1 ring-slate-200/70">
                    {tool.resultContent ?? tool.progress}
                  </pre>
                ) : (
                  <pre className="max-h-28 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-600 ring-1 ring-slate-200/70">
                    {JSON.stringify(tool.input, null, 2)}
                  </pre>
                )}
              </DisclosureRow>
            ))}
          </div>
        )}
      </div>

      {activity.streamingText && (
        <div className="tau-markdown">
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
  const [showScrollBottom, setShowScrollBottom] = useState(false);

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

  const renderItems = useMemo(
    () => groupMessagesForRender(messages, toolResultsById),
    [messages, toolResultsById]
  );

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 80;
    setShowScrollBottom(distanceFromBottom > 140);
  };

  const scrollToBottom = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [renderItems.length, liveActivity?.streamingText, liveActivity?.tools.length, running]);

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto px-5 pt-6 pb-10 sm:px-8"
      >
        <div className="mx-auto max-w-[760px] space-y-6">
          {renderItems.map((item) => {
            if (item.kind === "compaction") {
              return (
                <div
                  key={item.key}
                  className="rounded-2xl bg-indigo-50/55 px-4 py-3 ring-1 ring-indigo-200/70"
                >
                  <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-indigo-700">
                    <Layers className="h-3.5 w-3.5" />
                    Compaction 历史摘要分界
                  </div>
                  <div className="text-xs leading-relaxed whitespace-pre-wrap text-indigo-950/80">
                    {item.summary}
                  </div>
                </div>
              );
            }

            if (item.kind === "user") {
              return (
                <div key={item.key} className="flex justify-end">
                  <div className="max-w-[80%] space-y-2 rounded-[20px] bg-[var(--tau-bg-user-bubble)] px-4 py-2.5 text-[14.5px] leading-relaxed whitespace-pre-wrap text-slate-900">
                    {item.images.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {item.images.map((img, i) => {
                          const src = img.attachmentId
                            ? `/attachments/${encodeURIComponent(img.attachmentId)}`
                            : img.data
                              ? `data:${img.mimeType};base64,${img.data}`
                              : "";
                          if (!src) {
                            return (
                              <span
                                key={`img-${i}`}
                                className="rounded-lg border border-blue-200/80 bg-white/70 px-2 py-1 text-xs text-slate-600"
                              >
                                [image: {img.sourcePath ?? img.attachmentId ?? img.mimeType}]
                              </span>
                            );
                          }
                          return (
                            <a
                              key={`img-${i}`}
                              href={src}
                              target="_blank"
                              rel="noreferrer"
                              className="block overflow-hidden rounded-xl border border-blue-200/80 bg-white"
                              title={img.sourcePath ?? img.attachmentId ?? "查看原图"}
                            >
                              <img
                                src={src}
                                alt={img.sourcePath ?? "attached image"}
                                className="max-h-44 max-w-[220px] object-contain"
                              />
                            </a>
                          );
                        })}
                      </div>
                    )}
                    {item.text && <div>{item.text}</div>}
                  </div>
                </div>
              );
            }

            const hasActivity =
              item.thinkingParts.length > 0 ||
              item.intermediateNotes.length > 0 ||
              item.tools.length > 0;

            return (
              <div key={item.key} className="group">
                {hasActivity && (
                  <ActivityCollapse
                    thinkingParts={item.thinkingParts}
                    intermediateNotes={item.intermediateNotes}
                    tools={item.tools}
                  />
                )}
                {item.finalText && (
                  <div>
                    <div className="tau-markdown">
                      <Streamdown
                        mode="static"
                        remarkPlugins={REMARK_PLUGINS}
                        shikiTheme={SHIKI_LIGHT}
                        controls={{ code: true, table: true, mermaid: false }}
                      >
                        {item.finalText}
                      </Streamdown>
                    </div>
                    <div className="mt-1.5 flex items-center opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                      <CopyButton text={item.finalText} />
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {running && liveActivity && <LiveActivityPanel activity={liveActivity} />}
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute right-6 bottom-3 z-20 flex h-8 w-8 items-center justify-center rounded-full bg-white text-slate-600 shadow-[0_2px_10px_rgba(15,23,42,0.12),0_0_0_1px_rgba(15,23,42,0.08)] transition hover:bg-slate-50 hover:text-slate-950"
          title="回到底部"
          aria-label="回到底部"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
