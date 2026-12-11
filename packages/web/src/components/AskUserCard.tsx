import { HelpCircle, Send, X } from "lucide-react";
import { useState } from "react";
import type { PendingAskSnapshot } from "../api/types";

interface AskUserCardProps {
  readonly questions: readonly PendingAskSnapshot[];
  readonly onAnswer: (askId: string, answer: string) => Promise<void>;
  readonly onCancel: (askId: string) => Promise<void>;
}

export function AskUserCard({ questions, onAnswer, onCancel }: AskUserCardProps) {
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
    <div className="border-t border-blue-200 bg-blue-50/70 px-6 py-3">
      <div className="mx-auto max-w-3xl space-y-2.5">
        {questions.map((q) => {
          const busy = submittingId === q.askId;
          const draft = drafts[q.askId] ?? "";
          return (
            <div
              key={q.askId}
              className="rounded-xl border border-blue-200 bg-white p-3.5 shadow-2xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2">
                  <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
                  <div>
                    <div className="text-xs font-semibold text-blue-900">需要你的确认</div>
                    <div className="mt-0.5 text-sm text-slate-900">{q.question}</div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleCancel(q.askId)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-0.5 text-xs text-slate-500 transition hover:bg-slate-50 hover:text-slate-800 disabled:opacity-50"
                  title="跳过此问题"
                >
                  <X className="h-3 w-3" />
                  跳过
                </button>
              </div>

              {q.options && q.options.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {q.options.map((option) => (
                    <button
                      key={option}
                      type="button"
                      disabled={busy}
                      onClick={() => void handleChoose(q.askId, option)}
                      className="rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-1.5 text-xs font-medium text-blue-900 transition hover:border-blue-400 hover:bg-blue-100 disabled:opacity-50"
                    >
                      {option}
                    </button>
                  ))}
                </div>
              )}

              {q.allowFreeText && (
                <form
                  className="mt-2.5 flex items-center gap-2"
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
                    className="flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy || !draft.trim()}
                    className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Send className="h-3 w-3" />
                    回复
                  </button>
                </form>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
