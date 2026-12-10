import { Check, Clock, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ApprovalOutcome, PendingApprovalSnapshot } from "../api/types";

interface ApprovalCardProps {
  readonly approvals: readonly PendingApprovalSnapshot[];
  readonly onDecision: (approvalId: string, outcome: ApprovalOutcome) => Promise<void>;
}

function formatRemaining(expiresAt: number, now: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function UnifiedDiffView({ diff }: { readonly diff: string }) {
  const lines = diff.split("\n");
  return (
    <div className="max-h-64 overflow-auto rounded-lg border border-slate-200 bg-white font-mono text-[11.5px] leading-5">
      {lines.map((line, i) => {
        let cls = "text-slate-700";
        if (line.startsWith("@@")) {
          cls = "bg-blue-50 text-blue-700 font-medium";
        } else if (line.startsWith("+++") || line.startsWith("---")) {
          cls = "bg-slate-50 text-slate-500 font-medium";
        } else if (line.startsWith("+")) {
          cls = "bg-emerald-50 text-emerald-900";
        } else if (line.startsWith("-")) {
          cls = "bg-rose-50 text-rose-900";
        }
        return (
          <div key={i} className={`px-3 whitespace-pre ${cls}`}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

export function ApprovalCard({ approvals, onDecision }: ApprovalCardProps) {
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (approvals.length === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [approvals.length]);

  if (approvals.length === 0) return null;

  const handleClick = async (approvalId: string, outcome: ApprovalOutcome): Promise<void> => {
    setSubmittingId(approvalId);
    try {
      await onDecision(approvalId, outcome);
    } finally {
      setSubmittingId((curr) => (curr === approvalId ? null : curr));
    }
  };

  return (
    <div className="border-t border-slate-200 bg-slate-50/90 px-6 py-3">
      <div className="mx-auto max-w-3xl space-y-2.5">
        {approvals.map((item) => {
          const isExec = item.riskLevel === "exec";
          const busy = submittingId === item.approvalId;
          return (
            <div
              key={item.approvalId}
              className={`rounded-xl border p-3.5 shadow-xs ${
                isExec
                  ? "border-rose-200 bg-rose-50/60"
                  : "border-amber-200 bg-amber-50/60"
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase ${
                    isExec
                      ? "bg-rose-100 text-rose-700"
                      : "bg-amber-100 text-amber-800"
                  }`}
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  {isExec ? "L2 Exec" : "L1 Write"}
                </span>
                <span className="font-mono text-xs font-semibold text-slate-900">
                  {item.summary}
                </span>
                <span className="ml-auto inline-flex items-center gap-1 font-mono text-[11px] text-slate-500">
                  <Clock className="h-3 w-3" />
                  剩余 {formatRemaining(item.expiresAt, now)}
                </span>
              </div>

              <p className="mt-1 text-xs text-slate-600">{item.reason}</p>

              <div className="mt-2.5">
                {item.diff ? (
                  <UnifiedDiffView diff={item.diff} />
                ) : (
                  <pre className="max-h-40 overflow-auto rounded-lg border border-slate-200 bg-white p-2.5 font-mono text-[11.5px] whitespace-pre-wrap text-slate-800">
                    {item.command ?? item.details}
                  </pre>
                )}
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleClick(item.approvalId, "allow_once")}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  Allow once
                </button>
                {item.grantKey && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleClick(item.approvalId, "allow_session")}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                  >
                    <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
                    Allow session ({item.grantKey})
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleClick(item.approvalId, "deny")}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-50 disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  Deny
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
