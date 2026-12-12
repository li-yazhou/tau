import {
  AlertTriangle,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Code2,
  Compass,
  Cpu,
  FastForward,
  GitBranch,
  ImagePlus,
  ListPlus,
  ListTodo,
  Loader2,
  Square,
  X,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import type {
  ContextBudgetReport,
  ExecutionMode,
  ImageUploadPayload,
  ModelProfileInfo,
  ReasoningEffort,
  SessionStats,
  TodoItem,
} from "../api/types";
import type { InspectorTab } from "./InspectorPanel";

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

interface PendingImage {
  readonly id: string;
  readonly name: string;
  readonly previewUrl: string;
  readonly data: string;
}

interface ComposerProps {
  readonly variant: "hero" | "docked";
  readonly running: boolean;
  readonly disabled: boolean;
  readonly mode: ExecutionMode;
  readonly model: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly profiles?: readonly ModelProfileInfo[];
  readonly supportsImages?: boolean;
  readonly hasPendingApproval?: boolean;
  readonly todos: readonly TodoItem[];
  readonly stats: SessionStats | null;
  readonly contextBudget: ContextBudgetReport | null;
  readonly treeCount: number;
  readonly onSwitchMode: (mode: ExecutionMode) => void;
  readonly onSwitchModel: (profile: string) => void;
  readonly onOpenInspector: (tab: InspectorTab) => void;
  readonly onReturnToTakeover?: () => void;
  readonly onSend: (prompt: string, images?: readonly ImageUploadPayload[]) => Promise<void>;
  readonly onSteer: (text: string) => Promise<void>;
  readonly onFollowUp: (text: string) => Promise<void>;
  readonly onAbort: () => Promise<void>;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error(`读取图片 "${file.name}" 失败`));
    reader.readAsDataURL(file);
  });
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function ContextRing({ ratio }: { readonly ratio: number }) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const strokeColor =
    clamped >= 0.9 ? "#e11d48" : clamped >= 0.75 ? "#d97706" : "#4f46e5";

  return (
    <svg width="14" height="14" viewBox="0 0 14 14" className="-rotate-90 shrink-0" aria-hidden="true">
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="rgba(15, 23, 42, 0.12)"
        strokeWidth="1.6"
      />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke={strokeColor}
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - clamped)}
      />
    </svg>
  );
}

function TodoDock({ todos }: { readonly todos: readonly TodoItem[] }) {
  const [expanded, setExpanded] = useState(false);
  if (todos.length === 0) return null;

  const doneCount = todos.filter((t) => t.status === "done").length;
  const activeTodo = todos.find((t) => t.status === "in_progress") ?? todos.find((t) => t.status === "pending");

  return (
    <div className="mb-2 overflow-hidden rounded-2xl bg-white/90 shadow-[0_2px_10px_rgba(15,23,42,0.045),0_0_0_1px_rgba(15,23,42,0.07)] backdrop-blur-md">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex h-8 w-full items-center gap-2 px-3 text-left text-[12px] text-slate-700 transition hover:bg-slate-900/[0.025]"
      >
        <ListTodo className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
        <span className="shrink-0 font-medium text-slate-900">
          Tasks {doneCount}/{todos.length}
        </span>
        {activeTodo && !expanded && (
          <span className="min-w-0 flex-1 truncate text-slate-500">
            · {activeTodo.content}
          </span>
        )}
        <span className="ml-auto shrink-0 text-slate-400">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
        </span>
      </button>

      {expanded && (
        <div className="max-h-40 space-y-1 overflow-y-auto px-3 py-2 tau-hairline-t">
          {todos.map((item) => (
            <div key={item.id} className="flex items-center gap-2 text-[11.5px]">
              {item.status === "done" ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
              ) : item.status === "in_progress" ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" />
              ) : (
                <Circle className="h-3.5 w-3.5 shrink-0 text-slate-300" />
              )}
              <span
                className={
                  item.status === "done" ? "text-slate-400 line-through" : "text-slate-700"
                }
              >
                {item.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function Composer({
  variant,
  running,
  disabled,
  mode,
  model,
  profile,
  reasoningEffort,
  profiles,
  supportsImages,
  hasPendingApproval = false,
  todos,
  stats,
  contextBudget,
  treeCount,
  onSwitchMode,
  onSwitchModel,
  onOpenInspector,
  onReturnToTakeover,
  onSend,
  onSteer,
  onFollowUp,
  onAbort,
}: ComposerProps) {
  const [text, setText] = useState("");
  const [images, setImages] = useState<PendingImage[]>([]);
  const [queueMode, setQueueMode] = useState<"steer" | "followup">("steer");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const submittingRef = useRef(false);
  const lastQueuedRef = useRef<{ readonly key: string; readonly at: number } | null>(null);

  const visionBlocked = supportsImages === false;
  const isHero = variant === "hero";

  // Auto-resize textarea height
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const minH = isHero ? 56 : 42;
    const maxH = 180;
    el.style.height = `${Math.max(minH, Math.min(maxH, el.scrollHeight))}px`;
  }, [text, isHero]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const addImageFiles = async (files: readonly File[]): Promise<void> => {
    setImageError(null);
    if (visionBlocked) {
      setImageError("当前模型配置了 vision: false，请先切换支持看图的模型");
      return;
    }
    const remaining = MAX_IMAGES - images.length;
    if (remaining <= 0) {
      setImageError(`单条消息最多附加 ${MAX_IMAGES} 张图片`);
      return;
    }
    const accepted = files.slice(0, remaining);
    if (files.length > remaining) {
      setImageError(`单条消息最多附加 ${MAX_IMAGES} 张图片，已截取前 ${remaining} 张`);
    }

    const added: PendingImage[] = [];
    for (const file of accepted) {
      if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
        setImageError(`不支持的图片格式：${file.type || file.name}（仅支持 PNG/JPEG/WebP/GIF）`);
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        setImageError(`图片 "${file.name}" 超过 5 MB 限制`);
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const commaIdx = dataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        added.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: file.name || "pasted-image.png",
          previewUrl: dataUrl,
          data: base64,
        });
      } catch (err) {
        setImageError(err instanceof Error ? err.message : String(err));
      }
    }
    if (added.length > 0) {
      setImages((prev) => [...prev, ...added].slice(0, MAX_IMAGES));
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const fileList = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (fileList.length > 0) {
      void addImageFiles(fileList);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (running) return;
    const pastedFiles: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void addImageFiles(pastedFiles);
    }
  };

  const removeImage = (id: string): void => {
    setImages((prev) => prev.filter((img) => img.id !== id));
    setImageError(null);
  };

  const hasText = text.trim().length > 0;
  const canSubmit = running ? hasText : hasText || images.length > 0;

  const submit = async (): Promise<void> => {
    const trimmed = text.trim();
    if (!canSubmit || busy || disabled || submittingRef.current) return;

    if (running) {
      const queueKey = `${queueMode}:${trimmed}`;
      const now = Date.now();
      if (
        lastQueuedRef.current &&
        lastQueuedRef.current.key === queueKey &&
        now - lastQueuedRef.current.at < 1_500
      ) {
        setText("");
        return;
      }
      lastQueuedRef.current = { key: queueKey, at: now };
    }

    submittingRef.current = true;
    setBusy(true);
    setNotice(null);
    setImageError(null);
    try {
      if (!running) {
        const payload: ImageUploadPayload[] = images.map((img) => ({
          data: img.data,
          name: img.name,
        }));
        setText("");
        setImages([]);
        await onSend(trimmed, payload.length > 0 ? payload : undefined);
      } else if (queueMode === "steer") {
        setText("");
        await onSteer(trimmed);
        setNotice("已注入 Steering 纠偏指令");
      } else {
        setText("");
        await onFollowUp(trimmed);
        setNotice("已加入 Follow-up 排队指令");
      }
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const totalTokens = (stats?.inputTokens ?? 0) + (stats?.outputTokens ?? 0);
  const cachePct = stats ? `${(stats.cacheHitRate * 100).toFixed(0)}%` : null;
  const avgTtft = stats && stats.avgTtftMs !== null ? `${stats.avgTtftMs}ms` : null;

  return (
    <div className="w-full">
      <div className="mx-auto w-full max-w-[792px]">
        {/* Above-composer stacked docks */}
        <TodoDock todos={todos} />

        {running && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
            <div className="inline-flex items-center rounded-full bg-slate-100/90 p-0.5 ring-1 ring-slate-200/70">
              <button
                type="button"
                onClick={() => setQueueMode("steer")}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium transition ${
                  queueMode === "steer"
                    ? "bg-white text-slate-950 shadow-2xs"
                    : "text-slate-500 hover:text-slate-800"
                }`}
              >
                <FastForward className="h-3 w-3 text-amber-600" />
                Steering
              </button>
              <button
                type="button"
                onClick={() => setQueueMode("followup")}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium transition ${
                  queueMode === "followup"
                    ? "bg-white text-slate-950 shadow-2xs"
                    : "text-slate-500 hover:text-slate-800"
                }`}
              >
                <ListPlus className="h-3 w-3 text-blue-600" />
                Follow-up
              </button>
            </div>

            <div className="flex items-center gap-2">
              {notice && <span className="text-[11.5px] text-emerald-600">{notice}</span>}
              {onReturnToTakeover && (
                <button
                  type="button"
                  onClick={onReturnToTakeover}
                  className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11.5px] font-medium text-amber-800 ring-1 ring-amber-200 transition hover:bg-amber-100"
                >
                  返回审批/确认卡
                </button>
              )}
              {hasText && (
                <button
                  type="button"
                  onClick={() => void onAbort()}
                  className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2.5 py-0.5 text-[11.5px] font-medium text-rose-700 ring-1 ring-rose-200 transition hover:bg-rose-100"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                  中止
                </button>
              )}
            </div>
          </div>
        )}

        {running && hasPendingApproval && (
          <div className="mb-2 flex items-center gap-1.5 rounded-xl bg-amber-50/90 px-3 py-1.5 text-[11.5px] text-amber-800 ring-1 ring-amber-200/80">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            <span>
              当前存在待审批操作：直接发送将触发{" "}
              <strong>{queueMode === "steer" ? "Steering 纠偏" : "Follow-up 排队"}</strong>。
            </span>
          </div>
        )}

        {imageError && (
          <div className="mb-2 flex items-center justify-between rounded-xl bg-rose-50 px-3 py-1.5 text-[11.5px] text-rose-700 ring-1 ring-rose-200/80">
            <span>{imageError}</span>
            <button
              type="button"
              onClick={() => setImageError(null)}
              className="rounded p-0.5 hover:bg-rose-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Main floating Composer card */}
        <div className="tau-composer-card rounded-[24px] px-3.5 pt-3 pb-2.5">
          {!running && images.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {images.map((img) => (
                <div
                  key={img.id}
                  className="group relative flex items-center gap-2 rounded-xl bg-slate-50 p-1.5 pr-7 ring-1 ring-slate-200/80"
                >
                  <img
                    src={img.previewUrl}
                    alt={img.name}
                    className="h-10 w-10 rounded-lg object-cover"
                  />
                  <span className="max-w-[140px] truncate text-xs text-slate-600">{img.name}</span>
                  <button
                    type="button"
                    onClick={() => removeImage(img.id)}
                    className="absolute top-1 right-1 rounded-full bg-white p-0.5 text-slate-400 shadow-2xs transition hover:bg-rose-50 hover:text-rose-600"
                    title="移除图片"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            onChange={handleFileChange}
            className="hidden"
          />

          <textarea
            ref={textareaRef}
            rows={isHero ? 2 : 1}
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              running
                ? queueMode === "steer"
                  ? "输入 Steering 纠偏指令（当前工具结束后立即重推理）..."
                  : "输入 Follow-up 排队指令（等本轮结束后继续执行）..."
                : mode === "plan"
                  ? "Plan 只读规划模式：输入需要分析或设计方案的问题..."
                  : visionBlocked
                    ? "给 Tau 下达任务...（Enter 发送，Shift+Enter 换行）"
                    : "给 Tau 下达任务，或粘贴/上传截图...（Enter 发送，Shift+Enter 换行）"
            }
            className="block w-full resize-none bg-transparent px-1 text-[14px] leading-6 text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />

          {/* Bottom toolbar inside card */}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 pt-0.5">
            {/* Left controls: Image + Mode */}
            <div className="flex items-center gap-1.5">
              {!running && (
                <button
                  type="button"
                  disabled={disabled || visionBlocked || images.length >= MAX_IMAGES}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-500 transition hover:bg-slate-900/[0.06] hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40"
                  title={
                    visionBlocked
                      ? "当前模型未启用看图（vision: false）"
                      : "上传图片（也可直接粘贴截图，最多 4 张，单张 ≤5MB）"
                  }
                >
                  <ImagePlus className="h-4 w-4" />
                </button>
              )}

              <div
                className="inline-flex shrink-0 items-center rounded-full bg-slate-900/[0.045] p-0.5"
                title={
                  running
                    ? "运行期间暂不可切换执行模式"
                    : "切换 Code（读写执行）/ Plan（只读规划）模式"
                }
              >
                <button
                  type="button"
                  disabled={running}
                  onClick={() => {
                    if (mode !== "code") onSwitchMode("code");
                  }}
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                    mode === "code"
                      ? "bg-white text-slate-950 shadow-2xs"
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
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                    mode === "plan"
                      ? "bg-amber-100 text-amber-900 shadow-2xs"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  <Compass className="h-3 w-3 text-amber-600" />
                  Plan
                </button>
              </div>
            </div>

            {/* Right controls: Model selector + Circular Send/Abort */}
            <div className="flex min-w-0 items-center gap-2">
              {profiles && profiles.length > 1 ? (
                <label className="relative flex max-w-[190px] min-w-0 items-center gap-1 rounded-full py-1 pr-5 pl-2 text-[11.5px] text-slate-600 transition hover:bg-slate-900/[0.045] sm:max-w-[280px]">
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
                    className="min-w-0 flex-1 cursor-pointer appearance-none truncate bg-transparent font-mono text-[11.5px] font-medium text-slate-700 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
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
                  <ChevronDown className="pointer-events-none absolute right-1.5 h-3 w-3 shrink-0 text-slate-400" />
                </label>
              ) : (
                <span
                  className="hidden max-w-[200px] items-center gap-1 truncate px-1.5 font-mono text-[11.5px] text-slate-500 sm:inline-flex"
                  title={model}
                >
                  <Cpu className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span className="truncate">{model}</span>
                  {reasoningEffort && (
                    <span className="rounded bg-slate-100 px-1 py-px text-[10px] text-slate-500">
                      {reasoningEffort}
                    </span>
                  )}
                </span>
              )}

              {running && !hasText ? (
                <button
                  type="button"
                  onClick={() => void onAbort()}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-rose-600 text-white transition hover:bg-rose-700"
                  title="中止当前运行 (Abort)"
                  aria-label="中止当前运行"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={disabled || busy || !canSubmit}
                  onClick={() => void submit()}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-950 text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
                  title={
                    running
                      ? queueMode === "steer"
                        ? "发送 Steering 纠偏指令"
                        : "加入 Follow-up 排队"
                      : "发送消息 (Enter)"
                  }
                  aria-label={running ? "发送队列指令" : "发送"}
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Below-composer StatusDock (StatsPills + ContextMeter) */}
        {!isHero && (
          <div className="mt-1.5 flex min-h-[22px] flex-wrap items-center justify-center gap-x-3 gap-y-1 px-2 text-[11px] text-slate-400">
            {contextBudget && (
              <button
                type="button"
                onClick={() => onOpenInspector("overview")}
                className="inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 font-mono text-slate-500 transition hover:bg-slate-900/[0.045] hover:text-slate-900"
                title={`上下文估算：${formatTokens(contextBudget.totalEstimatedTokens)} / ${formatTokens(contextBudget.contextWindow)} tokens（点击查看详情与压缩）`}
              >
                <ContextRing ratio={contextBudget.usageRatio} />
                <span>Ctx {(contextBudget.usageRatio * 100).toFixed(1)}%</span>
              </button>
            )}

            {totalTokens > 0 && (
              <button
                type="button"
                onClick={() => onOpenInspector("overview")}
                className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-slate-500 transition hover:bg-slate-900/[0.045] hover:text-slate-900"
                title="查看 Token、TTFT 与缓存统计"
              >
                <span>{formatTokens(totalTokens)} tok</span>
                {avgTtft && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span>TTFT {avgTtft}</span>
                  </>
                )}
                {cachePct && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span className="text-emerald-600">Cache {cachePct}</span>
                  </>
                )}
              </button>
            )}

            {treeCount > 0 && (
              <button
                type="button"
                onClick={() => onOpenInspector("tree")}
                className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-slate-500 transition hover:bg-slate-900/[0.045] hover:text-slate-900"
                title="打开分支视图与会话树切换"
              >
                <GitBranch className="h-3 w-3 text-slate-400" />
                <span>{treeCount} 节点</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
