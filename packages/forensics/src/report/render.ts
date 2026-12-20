import type {
  FailureLayer,
  PairedForensicsReport,
  PairedTaskOutcome,
  TrialForensics,
} from "../types.js";

function pct(v: number | null): string {
  return v === null ? "N/A" : `${(v * 100).toFixed(1)}%`;
}

function usd(v: number | null): string {
  return v === null ? "N/A" : `$${v.toFixed(4)}`;
}

function sec(v: number | null): string {
  return v === null ? "N/A" : `${v.toFixed(1)}s`;
}

function int(v: number | null): string {
  return v === null ? "N/A" : v.toLocaleString("en-US");
}

function escMd(raw: string): string {
  return raw.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatVerdictBadge(p: PairedTaskOutcome, bLabel: string, cLabel: string): string {
  switch (p.verdict) {
    case "candidate_win":
      return `**${cLabel} WIN**`;
    case "baseline_win":
      return `**${bLabel} WIN**`;
    case "tie_pass":
      return "Tie (Pass)";
    case "tie_fail":
      return "Tie (Fail)";
    case "blocked":
      return "BLOCKED";
  }
}

function renderTimelineDigest(f: TrialForensics, maxSteps = 12): string[] {
  const agentSteps = f.trial.steps.filter((s) => s.source === "agent");
  const lines: string[] = [];
  const head = agentSteps.slice(0, Math.min(6, agentSteps.length));
  const tail =
    agentSteps.length > maxSteps
      ? agentSteps.slice(agentSteps.length - (maxSteps - head.length))
      : agentSteps.slice(head.length);

  const cacheByStep = new Map(f.cache.timeline.map((pt) => [pt.stepId, pt]));

  const formatStep = (s: (typeof agentSteps)[number]): string => {
    const pt = cacheByStep.get(s.stepId);
    const cacheStr = pt ? `cache=${(pt.cacheHitRate * 100).toFixed(0)}%` : "cache=N/A";
    const dropStr = pt?.dropKind ? ` [${pt.dropKind}]` : "";
    const bloatStr = pt?.implicitContextBloat ? ` [bloat Δin=+${pt.deltaInputTokens}]` : "";
    const compStr = s.compactionKind ? ` [${s.compactionKind}]` : "";
    const acts =
      s.actions.length === 0
        ? "(final text)"
        : s.actions
            .map((a) => `${a.canonicalKind}${a.errored ? "(ERR)" : ""}: ${a.summary.slice(0, 64)}`)
            .join("; ");
    return `  - step ${s.stepId} (${cacheStr}, in=${s.inputTokens ?? "?"}, out=${s.outputTokens ?? "?"}${compStr}${dropStr}${bloatStr}): ${acts}`;
  };

  for (const s of head) lines.push(formatStep(s));
  if (agentSteps.length > maxSteps) {
    lines.push(`  - ... (${agentSteps.length - maxSteps} intermediate agent steps omitted) ...`);
  }
  for (const s of tail) lines.push(formatStep(s));
  return lines;
}

/**
 * Renders a high-density, publication-ready Markdown battle report from a
 * `PairedForensicsReport`, including timeout-isolated pass rates, KV Cache
 * three-way diagnostics, DSH repair audit, and step-by-step divergent diffs.
 */
export function renderPairedMarkdownReport(report: PairedForensicsReport): string {
  const { baseline: b, candidate: c, stats } = report;
  const out: string[] = [];

  out.push(`# Paired Agent Harness Forensics Report: ${b.label} vs ${c.label}`);
  out.push("");
  out.push(`> Generated: ${report.generatedAt} | Schema: v${report.schemaVersion} | Pricing Card: ${report.rateCard.label}`);
  out.push(`> Cost Source: Baseline=\`${b.costSource}\`, Candidate=\`${c.costSource}\` (never conflate reference rate-card estimates with billed invoices)`);
  out.push("");

  // 1. Head-to-head scorecard
  out.push("## 1. Executive Scorecard");
  out.push("");
  out.push(`| Metric | ${escMd(b.label)} (Baseline) | ${escMd(c.label)} (Candidate) | Delta (Cand - Base) |`);
  out.push("| :--- | :---: | :---: | :---: |");
  out.push(
    `| **Agent / Version** | \`${b.agentName}\` (${b.agentVersion ?? "?"}) | \`${c.agentName}\` (${c.agentVersion ?? "?"}) | — |`
  );
  out.push(`| **Model** | \`${b.modelName}\` | \`${c.modelName}\` | — |`);
  out.push(
    `| **Active Paired Pass Rate** (${stats.activeTasks}/${stats.totalTasks} tasks) | **${pct(stats.baselineActivePassRate)}** | **${pct(stats.candidateActivePassRate)}** | ${stats.deltaPassRate >= 0 ? "+" : ""}${(stats.deltaPassRate * 100).toFixed(1)}pp |`
  );
  out.push(
    `| **Non-Timeout Subset Pass Rate** (${stats.nonTimeoutTasks} tasks) | ${pct(stats.baselineNonTimeoutPassRate)} | ${pct(stats.candidateNonTimeoutPassRate)} | ${stats.baselineNonTimeoutPassRate !== null && stats.candidateNonTimeoutPassRate !== null ? `${stats.candidateNonTimeoutPassRate - stats.baselineNonTimeoutPassRate >= 0 ? "+" : ""}${((stats.candidateNonTimeoutPassRate - stats.baselineNonTimeoutPassRate) * 100).toFixed(1)}pp` : "N/A"} |`
  );
  out.push(
    `| **Timeout Rate** | ${pct(b.timeoutRate)} (${b.timeoutTrials}/${b.totalTrials}) | ${pct(c.timeoutRate)} (${c.timeoutTrials}/${c.totalTrials}) | — |`
  );
  out.push(
    `| **Infra Exceptions** | ${b.exceptionTrials} | ${c.exceptionTrials} | — |`
  );
  out.push(
    `| **Total \`agent_setup\` Time** | ${sec(b.totalAgentSetupSec)} | ${sec(c.totalAgentSetupSec)} | ${b.totalAgentSetupSec > 0 && c.totalAgentSetupSec > 0 ? `${(b.totalAgentSetupSec / c.totalAgentSetupSec).toFixed(2)}×` : "—"} |`
  );
  out.push(
    `| **Total \`agent_execution\` Time** | ${sec(b.totalAgentExecSec)} | ${sec(c.totalAgentExecSec)} | ${(c.totalAgentExecSec - b.totalAgentExecSec) >= 0 ? "+" : ""}${(c.totalAgentExecSec - b.totalAgentExecSec).toFixed(1)}s |`
  );
  out.push(
    `| **Total Input / Cache Read Tokens** | ${int(b.totalInputTokens)} / ${int(b.totalCacheReadTokens)} | ${int(c.totalInputTokens)} / ${int(c.totalCacheReadTokens)} | — |`
  );
  out.push(
    `| **Overall Prompt Cache Hit Rate** | **${pct(b.overallCacheHitRate)}** | **${pct(c.overallCacheHitRate)}** | ${b.overallCacheHitRate !== null && c.overallCacheHitRate !== null ? `${c.overallCacheHitRate - b.overallCacheHitRate >= 0 ? "+" : ""}${((c.overallCacheHitRate - b.overallCacheHitRate) * 100).toFixed(1)}pp` : "N/A"} |`
  );
  out.push(
    `| **Total Output Tokens** | ${int(b.totalOutputTokens)} | ${int(c.totalOutputTokens)} | — |`
  );
  out.push(
    `| **Estimated Total Cost (${report.rateCard.id})** | ${usd(b.totalEstimatedCostUsd)} | ${usd(c.totalEstimatedCostUsd)} | — |`
  );
  out.push(
    `| **Estimated Cost per Solved Task** | ${usd(b.costPerSolvedTaskUsd)} | ${usd(c.costPerSolvedTaskUsd)} | — |`
  );
  out.push(
    `| **Cache Anomalies** (Compaction Reset / Unexpected Invalidation / Implicit Bloat) | ${b.totalCompactionResets} / ${b.totalUnexpectedInvalidations} / ${b.totalImplicitBloatSteps} | ${c.totalCompactionResets} / ${c.totalUnexpectedInvalidations} / ${c.totalImplicitBloatSteps} | — |`
  );
  out.push("");

  // 2. Paired statistics
  out.push("## 2. Paired Statistics & Stability");
  out.push("");
  out.push(
    `- **Outcomes (Active ${stats.activeTasks} tasks)**: ${c.label} Wins = **${stats.candidateWins}**, ${b.label} Wins = **${stats.baselineWins}**, Tie Pass = **${stats.tiePass}**, Tie Fail = **${stats.tieFail}**, Blocked = **${stats.blockedTasks}**`
  );
  out.push(
    `- **Exact McNemar two-sided p-value**: ${stats.mcnemarPValue !== null ? stats.mcnemarPValue.toFixed(4) : "N/A (no discordant pairs)"}`
  );
  out.push(
    `- **Paired Bootstrap 95% CI (Cand - Base)**: ${stats.bootstrapDiffCi95 ? `[${(stats.bootstrapDiffCi95[0] * 100).toFixed(1)}pp, ${(stats.bootstrapDiffCi95[1] * 100).toFixed(1)}pp]` : "N/A (need >= 2 active tasks)"}`
  );
  if (stats.multiRunTasks > 0) {
    out.push(
      `- **Multi-Run Stability (\`pass^k\` across ${stats.multiRunTasks} tasks with k >= 2)**: ${b.label} = **${pct(stats.baselinePassPowKRate)}**, ${c.label} = **${pct(stats.candidatePassPowKRate)}**`
    );
  }
  out.push("");

  // 3. Per-task paired matrix
  out.push("## 3. Per-Task Paired Matrix");
  out.push("");
  out.push(
    `| Task | k | ${escMd(b.label)} Reward (Steps/Tools/Exec/Cache) | ${escMd(c.label)} Reward (Steps/Tools/Exec/Cache) | ${escMd(b.label)} Layer | ${escMd(c.label)} Layer | Verdict |`
  );
  out.push("| :--- | :---: | :--- | :--- | :---: | :---: | :---: |");

  for (const p of report.pairs) {
    const b0 = p.baselineRuns[0];
    const c0 = p.candidateRuns[0];
    const bCell = b0
      ? `${p.baselinePassCount}/${p.kPaired || p.baselineRuns.length} (${b0.signals.agentSteps}s/${b0.signals.totalToolCalls}t/${sec(b0.trial.timing.agentExecSec)}/${pct(b0.cache.overallCacheHitRate)})`
      : "MISSING";
    const cCell = c0
      ? `${p.candidatePassCount}/${p.kPaired || p.candidateRuns.length} (${c0.signals.agentSteps}s/${c0.signals.totalToolCalls}t/${sec(c0.trial.timing.agentExecSec)}/${pct(c0.cache.overallCacheHitRate)})`
      : "MISSING";
    out.push(
      `| \`${p.taskName}\` | ${p.kPaired} | ${bCell} | ${cCell} | \`${b0?.attribution.layer ?? "—"}\` | \`${c0?.attribution.layer ?? "—"}\` | ${formatVerdictBadge(p, b.label, c.label)} |`
    );
  }
  out.push("");

  // 4. Blocked pairs disclosure
  out.push("## 4. Blocked Pairs (Excluded from Active Pass-Rate Denominator)");
  out.push("");
  if (report.blockedPairs.length === 0) {
    out.push("- None (0 blocked pairs).");
  } else {
    for (const bp of report.blockedPairs) {
      out.push(`- \`${bp.taskName}\`: ${bp.blockedReason ?? "infra/evaluator block"}`);
    }
  }
  out.push("");

  // 5. Failure attribution breakdown
  out.push("## 5. Five-Layer Failure Attribution Distribution");
  out.push("");
  const layers: FailureLayer[] = [
    "none",
    "environment",
    "evaluator",
    "safety",
    "harness",
    "budget",
    "model_task",
    "unknown",
  ];
  out.push(`| Layer | ${escMd(b.label)} | ${escMd(c.label)} |`);
  out.push("| :--- | :---: | :---: |");
  for (const layer of layers) {
    const bv = b.failureLayerCounts[layer];
    const cv = c.failureLayerCounts[layer];
    if (bv > 0 || cv > 0) {
      out.push(`| \`${layer}\` | ${bv} | ${cv} |`);
    }
  }
  out.push("");

  // 6. KV Cache & Repair Audit
  out.push("## 6. KV Cache Forensics & Trajectory Repair Audit");
  out.push("");
  const allRuns: Array<{ side: string; item: TrialForensics }> = [
    ...report.pairs.flatMap((p) => p.baselineRuns.map((item) => ({ side: b.label, item }))),
    ...report.pairs.flatMap((p) => p.candidateRuns.map((item) => ({ side: c.label, item }))),
  ];

  const notableCache = allRuns.filter(
    ({ item }) =>
      item.cache.compactionResetEvents.length > 0 ||
      item.cache.unexpectedInvalidationEvents.length > 0 ||
      item.cache.implicitBloatEvents.length > 0
  );
  if (notableCache.length === 0) {
    out.push("- No compaction resets, unexpected prefix invalidations, or implicit context bloat events detected.");
  } else {
    for (const { side, item } of notableCache) {
      const tags: string[] = [];
      for (const e of item.cache.compactionResetEvents) {
        tags.push(`compaction_cache_reset@step_${e.stepId} (${e.note ?? ""})`);
      }
      for (const e of item.cache.unexpectedInvalidationEvents) {
        tags.push(`unexpected_prefix_invalidation@step_${e.stepId} (${e.note ?? ""})`);
      }
      for (const e of item.cache.implicitBloatEvents) {
        tags.push(`implicit_bloat@step_${e.stepId} (Δin=+${e.deltaInputTokens})`);
      }
      out.push(`- **${side} / \`${item.trial.taskName}\`**: ${tags.join("; ")}`);
    }
  }

  const repairedRuns = allRuns.filter(({ item }) => item.trial.repairs.length > 0);
  if (repairedRuns.length > 0) {
    out.push("");
    out.push("### Automatic Trajectory Repairs Applied During Ingestion");
    for (const { side, item } of repairedRuns) {
      const summary = item.trial.repairs.map((r) => `\`${r.code}\`×${r.count}`).join(", ");
      out.push(`- **${side} / \`${item.trial.taskName}\`**: ${summary}`);
    }
  }
  out.push("");

  // 7. Divergent cases step-by-step diff
  out.push("## 7. Divergent Cases — Step-by-Step Forensics Diff");
  out.push("");
  if (report.divergentPairs.length === 0) {
    out.push("- No divergent pairs (every active task tied).");
  } else {
    for (const p of report.divergentPairs) {
      const b0 = p.baselineRuns[0];
      const c0 = p.candidateRuns[0];
      out.push(`### \`${p.taskName}\` — ${formatVerdictBadge(p, b.label, c.label)}`);
      out.push("");
      if (b0 && c0) {
        out.push(
          `- **${b.label}**: reward=${b0.trial.reward ?? "null"} | status=\`${b0.trial.terminalStatus}\` | layer=\`${b0.attribution.layer}\` (${b0.attribution.reason}) | steps=${b0.signals.agentSteps}, tools=${b0.signals.totalToolCalls} (err=${b0.signals.failedToolCalls}), exec=${sec(b0.trial.timing.agentExecSec)}, cache=${pct(b0.cache.overallCacheHitRate)}`
        );
        out.push(
          `- **${c.label}**: reward=${c0.trial.reward ?? "null"} | status=\`${c0.trial.terminalStatus}\` | layer=\`${c0.attribution.layer}\` (${c0.attribution.reason}) | steps=${c0.signals.agentSteps}, tools=${c0.signals.totalToolCalls} (err=${c0.signals.failedToolCalls}), exec=${sec(c0.trial.timing.agentExecSec)}, cache=${pct(c0.cache.overallCacheHitRate)}`
        );

        const failedSide = !c0.trial.passed ? { label: c.label, item: c0 } : { label: b.label, item: b0 };
        if (failedSide.item.trial.verifierStdoutSnippet) {
          out.push("");
          out.push(`**${failedSide.label} Verifier Failure Excerpt**:`);
          out.push("```text");
          out.push(failedSide.item.trial.verifierStdoutSnippet);
          out.push("```");
        }

        out.push("");
        out.push(`**${b.label} Step Timeline**:`);
        out.push(...renderTimelineDigest(b0));
        out.push("");
        out.push(`**${c.label} Step Timeline**:`);
        out.push(...renderTimelineDigest(c0));
      }
      out.push("");
    }
  }

  return `${out.join("\n")}\n`;
}
