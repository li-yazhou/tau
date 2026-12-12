import { AlertTriangle, CornerDownLeft, FastForward, ImagePlus, ListPlus, Square, X } from "lucide-react";
import {
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import type { ExecutionMode, ImageUploadPayload } from "../api/types";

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
  readonly running: boolean;
  readonly disabled: boolean;
  readonly mode?: ExecutionMode;
  readonly supportsImages?: boolean;
  readonly hasPendingApproval?: boolean;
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

export function Composer({
  running,
  disabled,
  mode = "code",
  supportsImages,
  hasPendingApproval = false,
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
  const submittingRef = useRef(false);
  const lastQueuedRef = useRef<{ readonly key: string; readonly at: number } | null>(null);

  const visionBlocked = supportsImages === false;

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

  const canSubmit = running ? text.trim().length > 0 : text.trim().length > 0 || images.length > 0;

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

  return (
    <div className="border-t border-slate-200 bg-white px-6 py-3.5">
      <div className="mx-auto max-w-3xl">
        {mode === "plan" && (
          <div className="mb-2 flex items-center justify-between rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-1.5 text-xs text-amber-800">
            <span>
              <strong>Plan Mode（只读规划）</strong>：当前已阻止文件写入与非只读命令，仅允许代码检索与方案制定。
            </span>
          </div>
        )}

        {running && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5">
              <button
                type="button"
                onClick={() => setQueueMode("steer")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  queueMode === "steer"
                    ? "bg-white text-slate-900 shadow-2xs"
                    : "text-slate-500 hover:text-slate-800"
                }`}
              >
                <FastForward className="h-3 w-3 text-amber-600" />
                Steering（立即纠偏）
              </button>
              <button
                type="button"
                onClick={() => setQueueMode("followup")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  queueMode === "followup"
                    ? "bg-white text-slate-900 shadow-2xs"
                    : "text-slate-500 hover:text-slate-800"
                }`}
              >
                <ListPlus className="h-3 w-3 text-blue-600" />
                Follow-up（本轮后顺延）
              </button>
            </div>

            <div className="flex items-center gap-2">
              {notice && <span className="text-emerald-600">{notice}</span>}
              <button
                type="button"
                onClick={() => void onAbort()}
                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1 font-medium text-white transition hover:bg-rose-700"
              >
                <Square className="h-3 w-3 fill-current" />
                Abort
              </button>
            </div>
          </div>
        )}

        {running && hasPendingApproval && (
          <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            <span>
              当前有待处理审批，建议先在上方审批卡确认；若直接发送，将作为{" "}
              <strong>{queueMode === "steer" ? "Steering 纠偏" : "Follow-up 排队"}</strong>
              {queueMode === "steer" ? "并跳过剩余未执行工具。" : "在本轮结束后执行。"}
            </span>
          </div>
        )}

        {imageError && (
          <div className="mb-2 flex items-center justify-between rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700">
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

        {!running && images.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {images.map((img) => (
              <div
                key={img.id}
                className="group relative flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 p-1.5 pr-7"
              >
                <img
                  src={img.previewUrl}
                  alt={img.name}
                  className="h-10 w-10 rounded object-cover"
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

        <div className="flex items-end gap-2 rounded-xl border border-slate-300 bg-slate-50/50 p-2 focus-within:border-blue-500 focus-within:bg-white focus-within:ring-2 focus-within:ring-blue-100">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            onChange={handleFileChange}
            className="hidden"
          />
          {!running && (
            <button
              type="button"
              disabled={disabled || visionBlocked || images.length >= MAX_IMAGES}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white p-2 text-slate-500 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
              title={
                visionBlocked
                  ? "当前模型未启用看图（vision: false）"
                  : "上传图片（也可直接粘贴截图，最多 4 张，单张 ≤5MB）"
              }
            >
              <ImagePlus className="h-4 w-4" />
            </button>
          )}
          <textarea
            rows={2}
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              running
                ? queueMode === "steer"
                  ? "输入 Steering 纠偏指令（当前工具结束后跳过其余工具直接重推理）..."
                  : "输入 Follow-up 排队指令（等本轮彻底结束后自动继续执行）..."
                : visionBlocked
                  ? "输入任务指令...（Enter 发送，Shift+Enter 换行）"
                  : "输入任务指令，或粘贴/上传截图...（Enter 发送，Shift+Enter 换行）"
            }
            className="max-h-40 min-h-[44px] flex-1 resize-none bg-transparent px-1.5 py-1 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          <button
            type="button"
            disabled={disabled || busy || !canSubmit}
            onClick={() => void submit()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CornerDownLeft className="h-3.5 w-3.5" />
            {running ? (queueMode === "steer" ? "Steer" : "Follow-up") : "发送"}
          </button>
        </div>
      </div>
    </div>
  );
}
