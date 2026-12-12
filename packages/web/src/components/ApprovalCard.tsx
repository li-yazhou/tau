import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  MessageSquarePlus,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ApprovalOutcome, PendingApprovalSnapshot } from "../api/types";

const COLLAPSED_DIFF_LINES = 22;

interface ApprovalCardProps {
  readonly approvals: readonly PendingApprovalSnapshot[];
  readonly onDecision: (approvalId: string, outcome: ApprovalOutcome) => Promise<void>;
  readonly onSwitchToComposer?: () => void;
}

function formatRemaining(expiresAt: number, now: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function countDiffChanges(diff: string): { added: number; removed: number; totalLines: number } {
  const lines = diff.split("\n");
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed, totalLines: lines.length };
}

function UnifiedDiffView({ diff }: { readonly diff: string }) {
  const lines = useMemo(() => diff.split("\n"), [diff]);
  const [expanded, setExpanded] = useState(false);
  const isLong = lines.length > COLLAPSED_DIFF_LINES;
  const visibleLines = isLong && !expanded ? lines.slice(0, COLLAPSED_DIFF_LINES) : lines;

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-[#fafafa]">
      <div className="max-h-64 overflow-auto font-mono text-[11.5px] leading-5">
        {visibleLines.map((line, i) => {
          let cls = "text-slate-700";
          if (line.startsWith("@@")) {
            cls = "bg-blue-50/80 text-blue-700 font-medium";
          } else if (line.startsWith("+++") || line.startsWith("---")) {
            cls = "bg-slate-100/80 text-slate-500 font-medium";
          } else if (line.startsWith("+")) {
            cls = "bg-emerald-50/90 text-emerald-900";
          } else if (line.startsWith("-")) {
            cls = "bg-rose-50/90 text-rose-900";
          }
          return (
            <div key={i} className={`px-3 whitespace-pre ${cls}`}>
              {line || " "}
            </div>
          );
        })}
      </div>
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-center gap-1 border-t border-slate-200/80 bg-white py-1.5 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
        >
          {expanded ? (
            <>
              <ChevronUp className="h-3.5 w-3.5" />
              收起 Diff
            </>
          ) : (
            <>
              <ChevronDown className="h-3.5 w-3.5" />
              展开全部 Diff（共 {lines.length} 行）
            </>
          )}
        </button>
      )}
    </div>
  );
}

export function ApprovalCard({
  approvals,
  onDecision,
  onSwitchToComposer,
}: ApprovalCardProps) {
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (approvals.length === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [approvals.length]);

  const handleClick = async (approvalId: string, outcome: ApprovalOutcome): Promise<void> => {
    setSubmittingId(approvalId);
    try {
      await onDecision(approvalId, outcome);
    } finally {
      setSubmittingId((curr) => (curr === approvalId ? null : curr));
    }
  };

  // Esc shortcut to deny the first pending approval when focus is not in an input
  useEffect(() => {
    const first = approvals[0];
    if (!first || submittingId !== null) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      void handleClick(first.approvalId, "deny");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [approvals, submittingId]);

  if (approvals.length === 0) return null;

  return (
    <div className="mx-auto w-full max-w-[792px] space-y-2.5">
      {approvals.map((item, idx) => {
        const isExec = item.riskLevel === "exec";
        const busy = submittingId === item.approvalId;
        const diffStats = item.diff ? countDiffChanges(item.diff) : null;

        return (
          <div
            key={item.approvalId}
            className={`overflow-hidden rounded-[20px] bg-white shadow-[0_8px_28px_rgba(15,23,42,0.08)] ring-1 ${
              isExec ? "ring-rose-300/90" : "ring-amber-300/90"
            }`}
          >
            {/* Status header bar */}
            <div
              className={`flex flex-wrap items-center gap-2 px-4 py-2.5 ${
                isExec ? "bg-rose-50/75" : "bg-amber-50/75"
              }`}
            >
              <span
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase ${
                  isExec ? "bg-rose-100 text-rose-700" : "bg-amber-100 text-amber-800"
                }`}
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                {isExec ? "L2 Exec" : "L1 Write"}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-slate-900">
                {item.summary}
              </span>
              {diffStats && (
                <span className="inline-flex items-center gap-1 rounded-md border border-slate-200/80 bg-white px-1.5 py-0.5 font-mono text-[10.5px]">
                  <span className="font-semibold text-emerald-700">+{diffStats.added}</span>
                  <span className="font-semibold text-rose-700">-{diffStats.removed}</span>
                </span>
              )}
              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-slate-500">
                <Clock className="h-3 w-3" />
                {formatRemaining(item.expiresAt, now)}
              </span>
            </div>

            {/* Body */}
            <div className="px-4 py-3">
              <p className="text-xs leading-relaxed text-slate-600">{item.reason}</p>

              <div className="mt-2.5">
                {item.diff ? (
                  <UnifiedDiffView diff={item.diff} />
                ) : (
                  <pre className="max-h-40 overflow-auto rounded-xl border border-slate-200/80 bg-[#fafafa] p-3 font-mono text-[11.5px] whitespace-pre-wrap text-slate-800">
                    {item.command ?? item.details}
                  </pre>
                )}
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleClick(item.approvalId, "allow_once")}
                    className="inline-flex items-center gap-1.5 rounded-full bg-slate-950 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Allow once
                  </button>
                  {item.grantKey && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleClick(item.approvalId, "allow_session")}
                      className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                    >
                      <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
                      Allow session ({item.grantKey})
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleClick(item.approvalId, "deny")}
                    className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-white px-3 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-50 disabled:opacity-50"
                    title={idx === 0 ? "拒绝本次操作 (Esc)" : "拒绝本次操作"}
                  >
                    <X className="h-3.5 w-3.5" />
                    Deny
                  </button>
                </div>

                {onSwitchToComposer && idx === approvals.length - 1 && (
                  <button
                    type="button"
                    onClick={onSwitchToComposer}
                    className="inline-flex items-center gap-1 text-[11.5px] text-slate-400 transition hover:text-slate-700"
                    title="临时切回输入框以发送 Steering 纠偏或中止运行"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5" />
                    改为 Steering / 中止
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
