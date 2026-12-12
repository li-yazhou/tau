import { HelpCircle, MessageSquarePlus, Send, X } from "lucide-react";
import { useState } from "react";
import type { PendingAskSnapshot } from "../api/types";

interface AskUserCardProps {
  readonly questions: readonly PendingAskSnapshot[];
  readonly onAnswer: (askId: string, answer: string) => Promise<void>;
  readonly onCancel: (askId: string) => Promise<void>;
  readonly onSwitchToComposer?: () => void;
}

export function AskUserCard({
  questions,
  onAnswer,
  onCancel,
  onSwitchToComposer,
}: AskUserCardProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  if (questions.length === 0) {
    return null;
  }

  const handleChoose = async (askId: string, answer: string): Promise<void> => {
    const trimmed = answer.trim();
    if (!trimmed || submittingId === askId) return;
    setSubmittingId(askId);
    try {
      await onAnswer(askId, trimmed);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[askId];
        return next;
      });
    } finally {
      setSubmittingId(null);
    }
  };

  const handleCancel = async (askId: string): Promise<void> => {
    if (submittingId === askId) return;
    setSubmittingId(askId);
    try {
      await onCancel(askId);
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <div className="mx-auto w-full max-w-[792px] space-y-2.5">
      {questions.map((q, idx) => {
        const busy = submittingId === q.askId;
        const draft = drafts[q.askId] ?? "";
        return (
          <div
            key={q.askId}
            className="overflow-hidden rounded-[20px] bg-white shadow-[0_8px_28px_rgba(15,23,42,0.08)] ring-1 ring-blue-300/90"
          >
            <div className="flex items-center justify-between gap-2 bg-blue-50/75 px-4 py-2.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-900">
                <HelpCircle className="h-3.5 w-3.5 text-blue-600" />
                需要你的确认
              </div>
              <div className="flex items-center gap-2">
                {onSwitchToComposer && idx === questions.length - 1 && (
                  <button
                    type="button"
                    onClick={onSwitchToComposer}
                    className="inline-flex items-center gap-1 text-[11px] text-slate-500 transition hover:text-slate-800"
                  >
                    <MessageSquarePlus className="h-3 w-3" />
                    切回输入
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleCancel(q.askId)}
                  className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50"
                  title="跳过此问题"
                >
                  <X className="h-3 w-3" />
                  跳过
                </button>
              </div>
            </div>

            <div className="px-4 py-3">
              <div className="text-[14px] leading-relaxed text-slate-900">{q.question}</div>

              {q.options && q.options.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {q.options.map((option) => (
                    <button
                      key={option}
                      type="button"
                      disabled={busy}
                      onClick={() => void handleChoose(q.askId, option)}
                      className="rounded-full border border-blue-200/90 bg-blue-50/60 px-3.5 py-1.5 text-xs font-medium text-blue-900 transition hover:border-blue-400 hover:bg-blue-100/80 disabled:opacity-50"
                    >
                      {option}
                    </button>
                  ))}
                </div>
              )}

              {q.allowFreeText && (
                <form
                  className="mt-3 flex items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleChoose(q.askId, draft);
                  }}
                >
                  <input
                    type="text"
                    value={draft}
                    disabled={busy}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [q.askId]: e.target.value }))
                    }
                    placeholder={
                      q.options && q.options.length > 0
                        ? "或输入自定义回答..."
                        : "输入你的回答..."
                    }
                    className="flex-1 rounded-full border border-slate-200 bg-slate-50 px-3.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy || !draft.trim()}
                    className="inline-flex items-center gap-1 rounded-full bg-slate-950 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Send className="h-3 w-3" />
                    回复
                  </button>
                </form>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
