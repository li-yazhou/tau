import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LLMProvider, TauErrorCode } from "@tau/ai";
import { resolveRuntimeConfig } from "@tau/agent";
import { resolveEvalSuite } from "./cases/index.js";
import { analyzeTraceForensics } from "./core/forensics.js";
import { computeEvalExitCode, projectEvalOutcome } from "./core/grading.js";
import { EVAL_SCHEMA_VERSION } from "./core/types.js";
import {
  EvalCliArgumentError,
  formatDimensionsTag,
  formatEvalMarkdownReport,
  formatMatrixMarkdownReport,
  parseEvalCliArgs,
  summarizeEvalResults,
} from "./matrix.js";
import { TauTargetAdapter } from "./tau/adapter.js";
import type {
  EvalCase,
  EvalCaseResult,
  EvalCheck,
  EvalReport,
  EvalRunIdentity,
  EvalSuiteName,
  MatrixEvalReport,
  TrajectoryAssertionResult,
  TrajectoryContext,
} from "./types.js";

export interface RunEvalSuiteOptions {
  readonly mode: "mock" | "live";
  readonly suite?: EvalSuiteName;
  readonly variant?: string;
  readonly runNumber?: number;
  readonly provider?: LLMProvider;
  readonly model?: string;
  readonly profile?: string;
  /** Optional substring filter on eval case id */
  readonly filter?: string;
  /** Optional per-case timeout in ms (defaults to 120000 in live mode; disabled when <= 0) */
  readonly caseTimeoutMs?: number;
}

export interface MatrixProfileTarget {
  readonly profile: string;
  readonly model: string;
  readonly provider?: LLMProvider;
}

export interface RunEvalMatrixOptions {
  readonly mode: "mock" | "live";
  readonly suite?: EvalSuiteName;
  readonly variant?: string;
  readonly runNumber?: number;
  readonly targets: readonly MatrixProfileTarget[];
  readonly filter?: string;
}

const defaultTauAdapter = new TauTargetAdapter();

function adaptAssertionToCheck(result: TrajectoryAssertionResult): EvalCheck {
  return {
    id: result.name,
    dimension: "outcome",
    verdict: result.passed ? "pass" : "fail",
    required: true,
    message: result.message,
    evidenceRefs: [],
  };
}

function checkToLegacyAssertion(check: EvalCheck): TrajectoryAssertionResult {
  return {
    name: `[${check.dimension}] ${check.id}`,
    passed: check.verdict === "pass" || (!check.required && check.verdict === "not_exercised"),
    message: check.message,
  };
}

export async function runEvalCase(
  evalCase: EvalCase,
  options: RunEvalSuiteOptions
): Promise<EvalCaseResult> {
  const workDir = mkdtempSync(join(tmpdir(), `tau-eval-${evalCase.id}-`));
  const resolvedModel = options.model ?? (options.mode === "mock" ? "replay-mock" : "live");
  const identity: EvalRunIdentity = {
    suite: options.suite ?? "core",
    caseId: evalCase.id,
    variant: options.variant ?? "default",
    model: resolvedModel,
    runNumber: options.runNumber ?? 1,
  };

  let teardown: (() => void | Promise<void>) | undefined;
  const timeoutMs =
    options.caseTimeoutMs !== undefined
      ? options.caseTimeoutMs
      : options.mode === "live"
        ? 120_000
        : 0;
  const timeoutController = timeoutMs > 0 ? new AbortController() : undefined;
  const timeoutHandle =
    timeoutController && timeoutMs > 0
      ? setTimeout(() => timeoutController.abort(), timeoutMs)
      : undefined;
  timeoutHandle?.unref?.();

  try {
    const trace = await defaultTauAdapter.runCase(
      {
        evalCase,
        mode: options.mode,
        identity,
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.profile ? { profile: options.profile } : {}),
      },
      workDir,
      timeoutController?.signal
    );
    teardown = trace.teardown;

    const forensics = analyzeTraceForensics(trace);

    const observedCodeSet = new Set<TauErrorCode>();
    if (trace.stopErrorCode) {
      observedCodeSet.add(trace.stopErrorCode);
    }
    for (const tc of trace.toolCalls) {
      if (tc.isError && tc.errorCode) {
        observedCodeSet.add(tc.errorCode);
      }
    }
    const observedCodes = [...observedCodeSet];

    if (trace.runtimeError) {
      const projection = projectEvalOutcome({
        checks: [],
        observerErrorCount: trace.observerErrorCount,
        stopReason: trace.stopReason,
        ...(trace.stopErrorCode ? { stopErrorCode: trace.stopErrorCode } : {}),
        runtimeError: trace.runtimeError,
      });
      return {
        schemaVersion: EVAL_SCHEMA_VERSION,
        identity,
        id: evalCase.id,
        description: evalCase.description,
        passed: false,
        dataIncomplete: projection.dataIncomplete,
        durationMs: trace.durationMs,
        stats: trace.stats,
        telemetry: trace.telemetry,
        stopReason: trace.stopReason,
        ...(trace.stopErrorCode ? { stopErrorCode: trace.stopErrorCode } : {}),
        failureCodes: observedCodes,
        observedCodes,
        primaryFailure: projection.primaryFailure,
        dimensions: projection.dimensions,
        checks: [],
        assertions: [],
        decisions: trace.decisions,
        observerErrorCount: trace.observerErrorCount,
        forensics,
        toolCalls: trace.toolCalls,
        error: trace.runtimeError,
      };
    }

    const ctx: TrajectoryContext = {
      mode: options.mode,
      identity,
      cwd: workDir,
      events: trace.events,
      toolCalls: trace.toolCalls,
      messages: trace.messages,
      finalText: trace.finalText,
      stopReason: trace.stopReason,
      ...(trace.stopErrorCode ? { stopErrorCode: trace.stopErrorCode } : {}),
      stats: trace.stats,
      telemetry: trace.telemetry,
      ...(trace.prunerStats ? { prunerStats: trace.prunerStats } : {}),
      decisions: trace.decisions,
      observerErrorCount: trace.observerErrorCount,
      forensics,
      ...(trace.setupState ? { setupState: trace.setupState } : {}),
    };

    const legacyAssertionResults = (evalCase.assertions ?? []).map((fn) => fn(ctx));
    const adaptedChecks = legacyAssertionResults.map(adaptAssertionToCheck);
    const nativeChecks = (evalCase.checks ?? []).map((fn) => fn(ctx));
    const rawChecks: EvalCheck[] = [...adaptedChecks, ...nativeChecks];

    // If observer failed during the run, mark decision-dependent checks as `unknown`
    const checks: EvalCheck[] =
      trace.observerErrorCount > 0
        ? rawChecks.map((check) =>
            check.dimension === "coverage" || check.dimension === "effect"
              ? {
                  ...check,
                  verdict: "unknown",
                  message: `Observer error(s) (${trace.observerErrorCount}) invalidated mechanism evidence: ${check.message}`,
                }
              : check
          )
        : rawChecks;

    const projection = projectEvalOutcome({
      checks,
      observerErrorCount: trace.observerErrorCount,
      stopReason: trace.stopReason,
      ...(trace.stopErrorCode ? { stopErrorCode: trace.stopErrorCode } : {}),
    });

    const assertions: TrajectoryAssertionResult[] =
      trace.observerErrorCount > 0 || legacyAssertionResults.length === 0
        ? checks.map(checkToLegacyAssertion)
        : [...legacyAssertionResults, ...nativeChecks.map(checkToLegacyAssertion)];

    return {
      schemaVersion: EVAL_SCHEMA_VERSION,
      identity,
      id: evalCase.id,
      description: evalCase.description,
      passed: projection.passed,
      dataIncomplete: projection.dataIncomplete,
      durationMs: trace.durationMs,
      stats: trace.stats,
      telemetry: trace.telemetry,
      stopReason: trace.stopReason,
      ...(trace.stopErrorCode ? { stopErrorCode: trace.stopErrorCode } : {}),
      failureCodes: observedCodes,
      observedCodes,
      primaryFailure: projection.primaryFailure,
      dimensions: projection.dimensions,
      checks,
      assertions,
      decisions: trace.decisions,
      observerErrorCount: trace.observerErrorCount,
      forensics,
      toolCalls: trace.toolCalls,
    };
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    try {
      await teardown?.();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

export async function runEvalSuite(
  cases: readonly EvalCase[],
  options: RunEvalSuiteOptions
): Promise<EvalReport> {
  const startMs = Date.now();
  const suite = options.suite ?? "core";
  const selected = options.filter
    ? cases.filter((c) => c.id.includes(options.filter!))
    : cases;

  const results: EvalCaseResult[] = [];
  for (const evalCase of selected) {
    results.push(await runEvalCase(evalCase, { ...options, suite }));
  }

  const passedCases = results.filter((r) => r.passed).length;
  const incompleteCases = results.filter((r) => r.dataIncomplete).length;
  return {
    schemaVersion: EVAL_SCHEMA_VERSION,
    suite,
    mode: options.mode,
    ...(options.profile ? { profile: options.profile } : {}),
    model: options.model ?? (options.mode === "mock" ? "replay-mock" : "live"),
    totalCases: results.length,
    passedCases,
    failedCases: results.length - passedCases,
    incompleteCases,
    durationMs: Date.now() - startMs,
    summary: summarizeEvalResults(results),
    results,
  };
}

export async function runEvalMatrix(
  cases: readonly EvalCase[],
  options: RunEvalMatrixOptions
): Promise<MatrixEvalReport> {
  const suite = options.suite ?? "core";
  const selected = options.filter
    ? cases.filter((c) => c.id.includes(options.filter!))
    : cases;

  const runs: EvalReport[] = [];
  for (const target of options.targets) {
    const report = await runEvalSuite(selected, {
      mode: options.mode,
      suite,
      ...(options.variant ? { variant: options.variant } : {}),
      ...(options.runNumber !== undefined ? { runNumber: options.runNumber } : {}),
      profile: target.profile,
      model: target.model,
      ...(target.provider ? { provider: target.provider } : {}),
    });
    runs.push(report);
  }

  return {
    schemaVersion: EVAL_SCHEMA_VERSION,
    suite,
    mode: options.mode,
    generatedAt: new Date().toISOString(),
    caseIds: selected.map((c) => c.id),
    runs,
  };
}

function checkGlyph(verdict: EvalCheck["verdict"]): string {
  switch (verdict) {
    case "pass":
      return "✓";
    case "fail":
      return "✗";
    case "not_exercised":
      return "·";
    case "unknown":
      return "?";
  }
}

export function formatEvalReport(
  report: EvalReport,
  options: { readonly verbose?: boolean } = {}
): string {
  const profilePart = report.profile ? `profile: ${report.profile}, ` : "";
  const incompletePart =
    report.incompleteCases > 0 ? `, incomplete: ${report.incompleteCases}` : "";
  const cachePart =
    report.summary.cacheHitRate === null
      ? "N/A"
      : `${(report.summary.cacheHitRate * 100).toFixed(1)}%`;
  const lines: string[] = [
    `Tau Trajectory Evals [${report.mode} | suite: ${report.suite}] (${profilePart}model: ${report.model})`,
    `Passed: ${report.passedCases}/${report.totalCases}${incompletePart} in ${report.durationMs}ms (cache hit: ${cachePart})`,
    "",
  ];

  for (const res of report.results) {
    const icon = res.dataIncomplete ? "INCOMPLETE" : res.passed ? "PASS" : "FAIL";
    const failureTag =
      !res.passed && res.primaryFailure !== "none" ? ` [primary:${res.primaryFailure}]` : "";
    const dimTag = `[${formatDimensionsTag(res.dimensions)}]`;
    lines.push(
      `[${icon}] ${res.id} ${dimTag} (${res.durationMs}ms, ${res.stats.turnCount} turn(s), ${res.stats.toolCallCount} tool call(s))${failureTag}`
    );
    if (res.error) {
      lines.push(`  ERROR: ${res.error}`);
    }
    if (options.verbose && res.toolCalls && res.toolCalls.length > 0) {
      for (const tc of res.toolCalls) {
        const flag = tc.isError ? (tc.errorCode ? `ERR:${tc.errorCode}` : "ERR") : "OK";
        lines.push(
          `  · [${flag} ${tc.durationMs}ms] ${tc.name}(${JSON.stringify(tc.input).slice(0, 100)})`
        );
      }
    }
    if (res.checks.length > 0) {
      for (const c of res.checks) {
        const reqTag = c.required ? "" : " (obs)";
        lines.push(`  ${checkGlyph(c.verdict)} [${c.dimension}${reqTag}] ${c.id} — ${c.message}`);
      }
    } else {
      for (const a of res.assertions) {
        lines.push(`  ${a.passed ? "✓" : "✗"} ${a.name} — ${a.message}`);
      }
    }
  }

  return lines.join("\n");
}

function loadLiveRuntime() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  return resolveRuntimeConfig({
    cwd: process.cwd(),
    fallbackEnvDirs: [repoRoot],
  });
}

function writeReportFile(filePath: string, content: string): void {
  const abs = resolve(process.cwd(), filePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

const isDirectExecution =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  let parsed: ReturnType<typeof parseEvalCliArgs>;
  try {
    parsed = parseEvalCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[tau:eval] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(err instanceof EvalCliArgumentError ? err.exitCode : 2);
  }

  const suite = parsed.suite ?? "core";
  const suiteCases = resolveEvalSuite(suite);
  const selectedCases = parsed.filter
    ? suiteCases.filter((c) => c.id.includes(parsed.filter!))
    : suiteCases;

  if (selectedCases.length === 0) {
    console.error(
      `[tau:eval] No eval cases matched (suite="${suite}"${parsed.filter ? `, filter="${parsed.filter}"` : ""}).`
    );
    process.exit(2);
  }

  void (async () => {
    try {
      if (parsed.profiles.length > 0) {
        let targets: MatrixProfileTarget[];
        if (parsed.mode === "live") {
          const runtime = loadLiveRuntime();
          targets = parsed.profiles.map((profileName) => {
            const resolved = runtime.models.resolve(profileName);
            return {
              profile: resolved.profile ?? profileName,
              model: resolved.model,
              provider: resolved.provider,
            };
          });
        } else {
          targets = parsed.profiles.map((profileName) => ({
            profile: profileName,
            model: `replay-mock:${profileName}`,
          }));
        }

        const matrix = await runEvalMatrix(selectedCases, {
          mode: parsed.mode,
          suite,
          targets,
        });

        const markdown = formatMatrixMarkdownReport(matrix);
        console.log(markdown);

        if (parsed.outputMd) {
          writeReportFile(parsed.outputMd, `${markdown}\n`);
        }
        if (parsed.outputJson) {
          writeReportFile(parsed.outputJson, `${JSON.stringify(matrix, null, 2)}\n`);
        }

        const exitCode = computeEvalExitCode({
          totalCases: matrix.caseIds.length,
          failedCases: matrix.runs.reduce((acc, r) => acc + r.failedCases, 0),
          incompleteCases: matrix.runs.reduce((acc, r) => acc + r.incompleteCases, 0),
        });
        if (exitCode !== 0) {
          process.exit(exitCode);
        }
        return;
      }

      const live = parsed.mode === "live" ? loadLiveRuntime().defaultModel : undefined;
      const report = await runEvalSuite(selectedCases, {
        mode: parsed.mode,
        suite,
        ...(live
          ? {
              provider: live.provider,
              model: live.model,
              ...(live.profile ? { profile: live.profile } : {}),
            }
          : {}),
      });

      console.log(formatEvalReport(report, { verbose: parsed.verbose }));

      if (parsed.outputMd) {
        writeReportFile(parsed.outputMd, `${formatEvalMarkdownReport(report)}\n`);
      }
      if (parsed.outputJson) {
        writeReportFile(parsed.outputJson, `${JSON.stringify(report, null, 2)}\n`);
      }

      const exitCode = computeEvalExitCode({
        totalCases: report.totalCases,
        failedCases: report.failedCases,
        incompleteCases: report.incompleteCases,
      });
      if (exitCode !== 0) {
        process.exit(exitCode);
      }
    } catch (err) {
      console.error(`[tau:eval] Fatal eval runner error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  })();
}
