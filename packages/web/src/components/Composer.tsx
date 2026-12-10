import { CornerDownLeft, FastForward, ListPlus, Square } from "lucide-react";
import { useState, type KeyboardEvent } from "react";

interface ComposerProps {
  readonly running: boolean;
  readonly disabled: boolean;
  readonly onSend: (prompt: string) => Promise<void>;
  readonly onSteer: (text: string) => Promise<void>;
  readonly onFollowUp: (text: string) => Promise<void>;
  readonly onAbort: () => Promise<void>;
}

export function Composer({
  running,
  disabled,
  onSend,
  onSteer,
  onFollowUp,
  onAbort,
}: ComposerProps) {
  const [text, setText] = useState("");
  const [queueMode, setQueueMode] = useState<"steer" | "followup">("steer");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || busy || disabled) return;
    setBusy(true);
    setNotice(null);
    try {
      if (!running) {
        setText("");
        await onSend(trimmed);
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

        <div className="flex items-end gap-2 rounded-xl border border-slate-300 bg-slate-50/50 p-2 focus-within:border-blue-500 focus-within:bg-white focus-within:ring-2 focus-within:ring-blue-100">
          <textarea
            rows={2}
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              running
                ? queueMode === "steer"
                  ? "输入 Steering 纠偏指令（当前工具结束后跳过其余工具直接重推理）..."
                  : "输入 Follow-up 排队指令（等本轮彻底结束后自动继续执行）..."
                : "输入任务指令...（Enter 发送，Shift+Enter 换行）"
            }
            className="max-h-40 min-h-[44px] flex-1 resize-none bg-transparent px-1.5 py-1 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          <button
            type="button"
            disabled={disabled || busy || !text.trim()}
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
