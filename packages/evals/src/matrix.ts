import type { EvalCaseResult, EvalReport, EvalReportSummary, MatrixEvalReport } from "./types.js";

export interface ParsedEvalCliArgs {
  readonly mode: "mock" | "live";
  readonly verbose: boolean;
  readonly filter?: string;
  readonly profiles: readonly string[];
  readonly outputMd?: string;
  readonly outputJson?: string;
}

function readOptionValue(argv: readonly string[], index: number, flag: string): {
  readonly value?: string;
  readonly nextIndex: number;
} {
  const token = argv[index] ?? "";
  if (token.startsWith(`${flag}=`)) {
    return { value: token.slice(flag.length + 1), nextIndex: index };
  }
  if (token === flag) {
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("-")) {
      return { value: next, nextIndex: index + 1 };
    }
  }
  return { nextIndex: index };
}

export function parseEvalCliArgs(argv: readonly string[]): ParsedEvalCliArgs {
  let mode: "mock" | "live" = "mock";
  let verbose = false;
  let filter: string | undefined;
  let profiles: string[] = [];
  let outputMd: string | undefined;
  let outputJson: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token === "--live") {
      mode = "live";
      continue;
    }
    if (token === "--mock") {
      mode = "mock";
      continue;
    }
    if (token === "--verbose" || token === "-v") {
      verbose = true;
      continue;
    }

    if (token === "--filter" || token.startsWith("--filter=")) {
      const parsed = readOptionValue(argv, i, "--filter");
      if (parsed.value) filter = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    if (token === "--profiles" || token.startsWith("--profiles=")) {
      const parsed = readOptionValue(argv, i, "--profiles");
      if (parsed.value) {
        profiles = parsed.value
          .split(",")
          .map((p) => p.trim())
          .filter((p) => p.length > 0);
      }
      i = parsed.nextIndex;
      continue;
    }

    if (token === "--output-md" || token.startsWith("--output-md=")) {
      const parsed = readOptionValue(argv, i, "--output-md");
      if (parsed.value) outputMd = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    if (token === "--output-json" || token.startsWith("--output-json=")) {
      const parsed = readOptionValue(argv, i, "--output-json");
      if (parsed.value) outputJson = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
  }

  return {
    mode,
    verbose,
    ...(filter ? { filter } : {}),
    profiles,
    ...(outputMd ? { outputMd } : {}),
    ...(outputJson ? { outputJson } : {}),
  };
}

export function summarizeEvalResults(results: readonly EvalCaseResult[]): EvalReportSummary {
  const totalCases = results.length;
  const passedCases = results.filter((r) => r.passed).length;

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalToolCalls = 0;
  let ttftSum = 0;
  let ttftCount = 0;

  for (const r of results) {
    totalInputTokens += r.stats.inputTokens;
    totalOutputTokens += r.stats.outputTokens;
    totalCacheReadTokens += r.stats.cacheReadTokens;
    totalToolCalls += r.stats.toolCallCount;
    if (r.stats.avgTtftMs !== null) {
      ttftSum += r.stats.avgTtftMs;
      ttftCount += 1;
    }
  }

  return {
    passRate: totalCases > 0 ? passedCases / totalCases : 0,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    cacheHitRate: totalInputTokens > 0 ? totalCacheReadTokens / totalInputTokens : 0,
    avgToolSteps: totalCases > 0 ? Number((totalToolCalls / totalCases).toFixed(2)) : 0,
  };
}

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatTtft(ms: number | null): string {
  return ms === null ? "n/a" : `${Math.round(ms)}ms`;
}

function formatCellStatus(res: EvalCaseResult | undefined): string {
  if (!res) return "—";
  if (res.passed) {
    return `PASS (${res.stats.turnCount}t/${res.stats.toolCallCount}c)`;
  }
  if (res.failureCodes.length > 0) {
    return `FAIL (${res.failureCodes.join(",")})`;
  }
  if (res.error) {
    return `FAIL (ERROR)`;
  }
  return `FAIL (${res.stopReason})`;
}

export function formatEvalMarkdownReport(report: EvalReport): string {
  const profileLabel = report.profile ?? "default";
  const lines: string[] = [
    `# Tau Trajectory Eval Report`,
    "",
    `- **Mode**: \`${report.mode}\``,
    `- **Profile**: \`${profileLabel}\``,
    `- **Model**: \`${report.model}\``,
    `- **Pass Rate**: **${report.passedCases}/${report.totalCases}** (${formatPercent(report.summary.passRate)})`,
    `- **Avg TTFT**: ${formatTtft(report.summary.avgTtftMs)} · **Cache Hit**: ${formatPercent(report.summary.cacheHitRate)} · **Avg Tool Steps**: ${report.summary.avgToolSteps} · **Duration**: ${report.durationMs}ms`,
    "",
    "| Case ID | Status | Turns | Tools | Duration | Attribution |",
    "| :--- | :--- | ---: | ---: | ---: | :--- |",
  ];

  for (const res of report.results) {
    const status = res.passed ? "PASS" : "FAIL";
    const attribution = res.passed
      ? "—"
      : res.failureCodes.length > 0
        ? res.failureCodes.join(", ")
        : res.error
          ? res.error.slice(0, 80)
          : res.assertions
              .filter((a) => !a.passed)
              .map((a) => a.name)
              .join("; ");
    lines.push(
      `| \`${res.id}\` | ${status} | ${res.stats.turnCount} | ${res.stats.toolCallCount} | ${res.durationMs}ms | ${attribution} |`
    );
  }

  return lines.join("\n");
}

export function formatMatrixMarkdownReport(matrix: MatrixEvalReport): string {
  const lines: string[] = [
    `# Tau Multi-Model Trajectory Eval Matrix`,
    "",
    `- **Mode**: \`${matrix.mode}\``,
    `- **Generated**: ${matrix.generatedAt}`,
    `- **Cases**: ${matrix.caseIds.length}`,
    "",
    "## Profile Summary",
    "",
    "| Profile | Model | Pass Rate | Avg TTFT | Input Tok | Output Tok | Cache Read | Cache Hit | Avg Tools | Duration |",
    "| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const run of matrix.runs) {
    const label = run.profile ?? run.model;
    const passStr = `${run.passedCases}/${run.totalCases} (${formatPercent(run.summary.passRate)})`;
    lines.push(
      `| \`${label}\` | \`${run.model}\` | ${passStr} | ${formatTtft(run.summary.avgTtftMs)} | ${run.summary.totalInputTokens} | ${run.summary.totalOutputTokens} | ${run.summary.totalCacheReadTokens} | ${formatPercent(run.summary.cacheHitRate)} | ${run.summary.avgToolSteps} | ${run.durationMs}ms |`
    );
  }

  lines.push("", "## Per-Case Matrix", "");
  const headers = ["Case ID", ...matrix.runs.map((r) => `\`${r.profile ?? r.model}\``)];
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| :--- | ${matrix.runs.map(() => ":---").join(" | ")} |`);

  for (const caseId of matrix.caseIds) {
    const cells = matrix.runs.map((run) => {
      const hit = run.results.find((r) => r.id === caseId);
      return formatCellStatus(hit);
    });
    lines.push(`| \`${caseId}\` | ${cells.join(" | ")} |`);
  }

  return lines.join("\n");
}
