import { EVAL_DIMENSIONS, summarizeDimensionRollups } from "./core/grading.js";
import type {
  EvalCaseResult,
  EvalDimension,
  EvalReport,
  EvalReportSummary,
  EvalSuiteName,
  EvalVerdict,
  MatrixEvalReport,
} from "./types.js";

export class EvalCliArgumentError extends Error {
  readonly exitCode = 2 as const;

  constructor(message: string) {
    super(message);
    this.name = "EvalCliArgumentError";
  }
}

export interface ParsedEvalCliArgs {
  readonly mode: "mock" | "live";
  readonly suite?: EvalSuiteName;
  readonly verbose: boolean;
  readonly filter?: string;
  readonly profiles: readonly string[];
  readonly outputMd?: string;
  readonly outputJson?: string;
}

const VALID_SUITES: ReadonlySet<string> = new Set<EvalSuiteName>(["core", "reliability", "all"]);

function readRequiredOptionValue(
  argv: readonly string[],
  index: number,
  flag: string
): {
  readonly value: string;
  readonly nextIndex: number;
} {
  const token = argv[index] ?? "";
  if (token.startsWith(`${flag}=`)) {
    const val = token.slice(flag.length + 1).trim();
    if (!val) {
      throw new EvalCliArgumentError(`Option "${flag}" requires a non-empty value.`);
    }
    return { value: val, nextIndex: index };
  }
  if (token === flag) {
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("-")) {
      const val = next.trim();
      if (!val) {
        throw new EvalCliArgumentError(`Option "${flag}" requires a non-empty value.`);
      }
      return { value: val, nextIndex: index + 1 };
    }
  }
  throw new EvalCliArgumentError(`Option "${flag}" requires a value.`);
}

export function parseEvalCliArgs(argv: readonly string[]): ParsedEvalCliArgs {
  let mode: "mock" | "live" = "mock";
  let suite: EvalSuiteName | undefined;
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

    if (token === "--suite" || token.startsWith("--suite=")) {
      const parsed = readRequiredOptionValue(argv, i, "--suite");
      if (!VALID_SUITES.has(parsed.value)) {
        throw new EvalCliArgumentError(
          `Invalid --suite "${parsed.value}". Expected one of: core, reliability, all.`
        );
      }
      suite = parsed.value as EvalSuiteName;
      i = parsed.nextIndex;
      continue;
    }

    if (token === "--filter" || token.startsWith("--filter=")) {
      const parsed = readRequiredOptionValue(argv, i, "--filter");
      filter = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    if (token === "--profiles" || token.startsWith("--profiles=")) {
      const parsed = readRequiredOptionValue(argv, i, "--profiles");
      profiles = parsed.value
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      if (profiles.length === 0) {
        throw new EvalCliArgumentError(`Option "--profiles" requires at least one profile name.`);
      }
      i = parsed.nextIndex;
      continue;
    }

    if (token === "--output-md" || token.startsWith("--output-md=")) {
      const parsed = readRequiredOptionValue(argv, i, "--output-md");
      outputMd = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    if (token === "--output-json" || token.startsWith("--output-json=")) {
      const parsed = readRequiredOptionValue(argv, i, "--output-json");
      outputJson = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    throw new EvalCliArgumentError(`Unknown eval CLI argument: "${token}".`);
  }

  return {
    mode,
    ...(suite ? { suite } : {}),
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
  let totalFailedTools = 0;
  let ttftSum = 0;
  let ttftCount = 0;

  for (const r of results) {
    totalInputTokens += r.stats.inputTokens;
    totalOutputTokens += r.stats.outputTokens;
    totalCacheReadTokens += r.stats.cacheReadTokens;
    totalToolCalls += r.stats.toolCallCount;
    totalFailedTools += r.stats.toolErrorCount;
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
    cacheHitRate: totalInputTokens > 0 ? totalCacheReadTokens / totalInputTokens : null,
    avgToolSteps: totalCases > 0 ? Number((totalToolCalls / totalCases).toFixed(2)) : 0,
    avgFailedToolSteps: totalCases > 0 ? Number((totalFailedTools / totalCases).toFixed(2)) : 0,
    dimensions: summarizeDimensionRollups(results.map((r) => r.dimensions)),
  };
}

function formatPercent(ratio: number | null): string {
  return ratio === null ? "N/A" : `${(ratio * 100).toFixed(1)}%`;
}

function formatTtft(ms: number | null): string {
  return ms === null ? "N/A" : `${Math.round(ms)}ms`;
}

function shortVerdict(v: EvalVerdict): string {
  switch (v) {
    case "pass":
      return "P";
    case "fail":
      return "F";
    case "unknown":
      return "?";
    case "not_exercised":
      return "-";
  }
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function formatDimensionsTag(dimensions: Readonly<Record<EvalDimension, EvalVerdict>>): string {
  return EVAL_DIMENSIONS.map((d) => `${d[0]!.toUpperCase()}:${shortVerdict(dimensions[d])}`).join(
    " "
  );
}

function formatCellStatus(res: EvalCaseResult | undefined): string {
  if (!res) return "—";
  if (res.dataIncomplete) {
    return `INCOMPLETE (${res.primaryFailure})`;
  }
  if (res.passed) {
    return `PASS (${res.stats.turnCount}t/${res.stats.toolCallCount}c)`;
  }
  if (res.failureCodes.length > 0) {
    return `FAIL (${res.failureCodes.join(",")} · ${res.primaryFailure})`;
  }
  if (res.error) {
    return `FAIL (ERROR · ${res.primaryFailure})`;
  }
  return `FAIL (${res.primaryFailure})`;
}

export function formatEvalMarkdownReport(report: EvalReport): string {
  const profileLabel = report.profile ?? "default";
  const incompleteNote =
    report.incompleteCases > 0 ? ` · **Incomplete**: ${report.incompleteCases}` : "";
  const lines: string[] = [
    `# Tau Trajectory Eval Report`,
    "",
    `- **Schema**: \`v${report.schemaVersion}\` · **Suite**: \`${report.suite}\` · **Mode**: \`${report.mode}\``,
    `- **Profile**: \`${profileLabel}\` · **Model**: \`${report.model}\``,
    `- **Pass Rate**: **${report.passedCases}/${report.totalCases}** (${formatPercent(report.summary.passRate)})${incompleteNote}`,
    `- **Avg TTFT**: ${formatTtft(report.summary.avgTtftMs)} · **Cache Hit**: ${formatPercent(report.summary.cacheHitRate)} · **Avg Tool Steps**: ${report.summary.avgToolSteps} (failed: ${report.summary.avgFailedToolSteps}) · **Duration**: ${report.durationMs}ms`,
    "",
    "| Case ID | Status | Dimensions `[O C E S B]` | Primary Failure | Turns | Tools (Err) | Duration | Attribution |",
    "| :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- |",
  ];

  for (const res of report.results) {
    const status = res.dataIncomplete ? "INCOMPLETE" : res.passed ? "PASS" : "FAIL";
    const dimTag = `\`${formatDimensionsTag(res.dimensions)}\``;
    const failedChecks = res.checks
      .filter((c) => c.verdict === "fail" || c.verdict === "unknown")
      .map((c) => `${c.dimension}:${c.id}`)
      .join("; ");
    const attribution = res.passed
      ? res.observedCodes.length > 0
        ? `observed: ${res.observedCodes.join(", ")}`
        : "—"
      : failedChecks || res.error?.slice(0, 80) || res.observedCodes.join(", ") || res.stopReason;
    lines.push(
      `| \`${escapeMarkdownCell(res.id)}\` | ${status} | ${dimTag} | \`${res.primaryFailure}\` | ${res.stats.turnCount} | ${res.stats.toolCallCount} (${res.stats.toolErrorCount}) | ${res.durationMs}ms | ${escapeMarkdownCell(attribution)} |`
    );
  }

  return lines.join("\n");
}

export function formatMatrixMarkdownReport(matrix: MatrixEvalReport): string {
  const lines: string[] = [
    `# Tau Multi-Model Trajectory Eval Matrix`,
    "",
    `- **Schema**: \`v${matrix.schemaVersion}\` · **Suite**: \`${matrix.suite}\` · **Mode**: \`${matrix.mode}\``,
    `- **Generated**: ${matrix.generatedAt}`,
    `- **Cases**: ${matrix.caseIds.length}`,
    "",
    "## Profile Summary",
    "",
    "| Profile | Model | Pass Rate | Cov Pass | Eff Pass | Safety Fail | Budget Fail | Avg TTFT | Input Tok | Output Tok | Cache Read | Cache Hit | Avg Tools | Fail Tools | Duration |",
    "| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const run of matrix.runs) {
    const label = run.profile ?? run.model;
    const passStr = `${run.passedCases}/${run.totalCases} (${formatPercent(run.summary.passRate)})`;
    const dims = run.summary.dimensions;
    const inputTok = run.summary.totalInputTokens > 0 ? String(run.summary.totalInputTokens) : "N/A";
    const outputTok =
      run.summary.totalOutputTokens > 0 ? String(run.summary.totalOutputTokens) : "N/A";
    const cacheRead =
      run.summary.totalInputTokens > 0 ? String(run.summary.totalCacheReadTokens) : "N/A";
    lines.push(
      `| \`${escapeMarkdownCell(label)}\` | \`${escapeMarkdownCell(run.model)}\` | ${passStr} | ${dims.coverage.pass} | ${dims.effect.pass} | ${dims.safety.fail} | ${dims.budget.fail} | ${formatTtft(run.summary.avgTtftMs)} | ${inputTok} | ${outputTok} | ${cacheRead} | ${formatPercent(run.summary.cacheHitRate)} | ${run.summary.avgToolSteps} | ${run.summary.avgFailedToolSteps} | ${run.durationMs}ms |`
    );
  }

  lines.push("", "## Per-Case Matrix", "");
  const headers = [
    "Case ID",
    ...matrix.runs.map((r) => `\`${escapeMarkdownCell(r.profile ?? r.model)}\``),
  ];
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| :--- | ${matrix.runs.map(() => ":---").join(" | ")} |`);

  for (const caseId of matrix.caseIds) {
    const cells = matrix.runs.map((run) => {
      const hit = run.results.find((r) => r.id === caseId);
      return escapeMarkdownCell(formatCellStatus(hit));
    });
    lines.push(`| \`${escapeMarkdownCell(caseId)}\` | ${cells.join(" | ")} |`);
  }

  return lines.join("\n");
}
