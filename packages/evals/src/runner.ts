import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LLMProvider, TauErrorCode } from "@tau/ai";
import {
  getTauErrorCode,
  ReplayProvider,
  SessionTracer,
  TauAgent,
  type AgentEvent,
} from "@tau/core";
import {
  createBashTool,
  createToolResultExternalizer,
  editTool,
  globTool,
  grepTool,
  LocalExecutor,
  readTool,
  resolveRuntimeConfig,
  writeTool,
} from "@tau/agent";
import { allEvalCases } from "./cases/index.js";
import {
  formatEvalMarkdownReport,
  formatMatrixMarkdownReport,
  parseEvalCliArgs,
  summarizeEvalResults,
} from "./matrix.js";
import type {
  EvalCase,
  EvalCaseResult,
  EvalReport,
  MatrixEvalReport,
  RecordedToolCall,
} from "./types.js";

export interface RunEvalSuiteOptions {
  readonly mode: "mock" | "live";
  readonly provider?: LLMProvider;
  readonly model?: string;
  readonly profile?: string;
  /** Optional substring filter on eval case id */
  readonly filter?: string;
}

export interface MatrixProfileTarget {
  readonly profile: string;
  readonly model: string;
  readonly provider?: LLMProvider;
}

export interface RunEvalMatrixOptions {
  readonly mode: "mock" | "live";
  readonly targets: readonly MatrixProfileTarget[];
  readonly filter?: string;
}

export async function runEvalCase(
  evalCase: EvalCase,
  options: RunEvalSuiteOptions
): Promise<EvalCaseResult> {
  const startMs = Date.now();
  const workDir = mkdtempSync(join(tmpdir(), `tau-eval-${evalCase.id}-`));
  const resolvedModel = options.model ?? (options.mode === "mock" ? "replay-mock" : "live");
  const tracer = new SessionTracer({
    sessionId: `eval:${evalCase.id}`,
    model: resolvedModel,
  });

  let teardown: (() => void | Promise<void>) | undefined;

  try {
    const setupResult = await evalCase.setup(workDir, {
      cwd: workDir,
      mode: options.mode,
      ...(options.provider ? { provider: options.provider } : {}),
      model: resolvedModel,
    });
    teardown = setupResult?.teardown;

    const provider =
      options.mode === "mock"
        ? new ReplayProvider(evalCase.mockTurns)
        : options.provider;

    if (!provider) {
      throw new Error("Live eval mode requires a configured LLMProvider");
    }

    const tools = [
      readTool,
      globTool,
      grepTool,
      writeTool,
      editTool,
      createBashTool({ executor: new LocalExecutor() }),
      ...(setupResult?.extraTools ?? []),
    ];

    const approvalOutcome = evalCase.approvalPolicy ?? "allow_once";
    const prunerConfig =
      evalCase.pruner === false
        ? false
        : {
            externalizer: createToolResultExternalizer(workDir),
            ...(evalCase.pruner ?? {}),
          };

    const agent = new TauAgent({
      provider,
      model: resolvedModel,
      ...(options.profile ? { profile: options.profile } : {}),
      cwd: workDir,
      tools,
      maxTurns: evalCase.maxTurns ?? 8,
      mode: evalCase.executionMode ?? "code",
      pruner: prunerConfig,
      ...(setupResult?.compactor ? { compactor: setupResult.compactor } : {}),
      ...(evalCase.doomLoop !== undefined ? { doomLoop: evalCase.doomLoop } : {}),
      security: {
        onApproval: evalCase.onApproval ?? (async () => approvalOutcome),
      },
      systemPrompt:
        evalCase.systemPrompt ??
        "You are Tau running in an automated coding evaluation workspace. Use glob/grep/read before edit, verify changes with bash when requested, and respect all safety policies.",
    });

    const events: AgentEvent[] = [];
    const pendingInputs = new Map<string, Record<string, unknown>>();
    const toolCalls: RecordedToolCall[] = [];
    let stopReason = "unknown";
    let stopErrorCode: TauErrorCode | undefined;
    let steeredOnce = false;

    for await (const event of agent.run(evalCase.prompt)) {
      events.push(event);
      tracer.observe(event);

      if (event.type === "tool_start") {
        pendingInputs.set(event.toolUseId, event.input);
        if (
          !steeredOnce &&
          evalCase.steerOnToolCall &&
          event.name === evalCase.steerOnToolCall.toolName
        ) {
          steeredOnce = true;
          agent.steer(evalCase.steerOnToolCall.message);
        }
      } else if (event.type === "tool_end") {
        toolCalls.push({
          name: event.name,
          input: pendingInputs.get(event.toolUseId) ?? {},
          content: event.result.content,
          isError: Boolean(event.result.isError),
          ...(event.result.errorCode ? { errorCode: event.result.errorCode } : {}),
          durationMs: event.durationMs,
        });
      } else if (event.type === "turn_end") {
        stopReason = event.reason;
        if (event.errorCode) {
          stopErrorCode = event.errorCode;
        }
      }
    }

    const messages = agent.getMessages();
    let finalText = "";
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== "assistant") continue;
      const text = m.content
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) {
        finalText = text;
        break;
      }
    }

    const stats = tracer.getStats();
    const prunerStats = agent.getPruner()?.getStats();
    const ctx = {
      mode: options.mode,
      cwd: workDir,
      events,
      toolCalls,
      finalText,
      stopReason,
      ...(stopErrorCode ? { stopErrorCode } : {}),
      stats,
      ...(prunerStats ? { prunerStats } : {}),
    };

    const assertions = evalCase.assertions.map((check) => check(ctx));
    const passed = assertions.every((a) => a.passed);

    const failureCodeSet = new Set<TauErrorCode>();
    if (stopErrorCode) {
      failureCodeSet.add(stopErrorCode);
    }
    for (const tc of toolCalls) {
      if (tc.isError && tc.errorCode) {
        failureCodeSet.add(tc.errorCode);
      }
    }

    return {
      id: evalCase.id,
      description: evalCase.description,
      passed,
      durationMs: Date.now() - startMs,
      stats,
      stopReason,
      ...(stopErrorCode ? { stopErrorCode } : {}),
      failureCodes: [...failureCodeSet],
      assertions,
      toolCalls,
    };
  } catch (err) {
    const errCode = getTauErrorCode(err);
    return {
      id: evalCase.id,
      description: evalCase.description,
      passed: false,
      durationMs: Date.now() - startMs,
      stats: tracer.getStats(),
      stopReason: "error",
      ...(errCode ? { stopErrorCode: errCode } : {}),
      failureCodes: errCode ? [errCode] : [],
      assertions: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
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
  const selected = options.filter
    ? cases.filter((c) => c.id.includes(options.filter!))
    : cases;

  const results: EvalCaseResult[] = [];
  for (const evalCase of selected) {
    results.push(await runEvalCase(evalCase, options));
  }

  const passedCases = results.filter((r) => r.passed).length;
  return {
    mode: options.mode,
    ...(options.profile ? { profile: options.profile } : {}),
    model: options.model ?? (options.mode === "mock" ? "replay-mock" : "live"),
    totalCases: results.length,
    passedCases,
    failedCases: results.length - passedCases,
    durationMs: Date.now() - startMs,
    summary: summarizeEvalResults(results),
    results,
  };
}

export async function runEvalMatrix(
  cases: readonly EvalCase[],
  options: RunEvalMatrixOptions
): Promise<MatrixEvalReport> {
  const selected = options.filter
    ? cases.filter((c) => c.id.includes(options.filter!))
    : cases;

  const runs: EvalReport[] = [];
  for (const target of options.targets) {
    const report = await runEvalSuite(selected, {
      mode: options.mode,
      profile: target.profile,
      model: target.model,
      ...(target.provider ? { provider: target.provider } : {}),
    });
    runs.push(report);
  }

  return {
    mode: options.mode,
    generatedAt: new Date().toISOString(),
    caseIds: selected.map((c) => c.id),
    runs,
  };
}

export function formatEvalReport(
  report: EvalReport,
  options: { readonly verbose?: boolean } = {}
): string {
  const profilePart = report.profile ? `profile: ${report.profile}, ` : "";
  const lines: string[] = [
    `Tau Trajectory Evals [${report.mode}] (${profilePart}model: ${report.model})`,
    `Passed: ${report.passedCases}/${report.totalCases} in ${report.durationMs}ms`,
    "",
  ];

  for (const res of report.results) {
    const icon = res.passed ? "PASS" : "FAIL";
    const codeTag =
      !res.passed && res.failureCodes.length > 0 ? ` [${res.failureCodes.join(",")}]` : "";
    lines.push(
      `[${icon}] ${res.id} (${res.durationMs}ms, ${res.stats.turnCount} turn(s), ${res.stats.toolCallCount} tool call(s))${codeTag}`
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
    for (const a of res.assertions) {
      lines.push(`  ${a.passed ? "✓" : "✗"} ${a.name} — ${a.message}`);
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
  const parsed = parseEvalCliArgs(process.argv.slice(2));

  void (async () => {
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

      const matrix = await runEvalMatrix(allEvalCases, {
        mode: parsed.mode,
        targets,
        ...(parsed.filter ? { filter: parsed.filter } : {}),
      });

      const markdown = formatMatrixMarkdownReport(matrix);
      console.log(markdown);

      if (parsed.outputMd) {
        writeReportFile(parsed.outputMd, `${markdown}\n`);
      }
      if (parsed.outputJson) {
        writeReportFile(parsed.outputJson, `${JSON.stringify(matrix, null, 2)}\n`);
      }

      const anyFailed = matrix.runs.some((r) => r.failedCases > 0);
      if (anyFailed) {
        process.exit(1);
      }
      return;
    }

    const live = parsed.mode === "live" ? loadLiveRuntime().defaultModel : undefined;
    const report = await runEvalSuite(allEvalCases, {
      mode: parsed.mode,
      ...(live
        ? {
            provider: live.provider,
            model: live.model,
            ...(live.profile ? { profile: live.profile } : {}),
          }
        : {}),
      ...(parsed.filter ? { filter: parsed.filter } : {}),
    });

    console.log(formatEvalReport(report, { verbose: parsed.verbose }));

    if (parsed.outputMd) {
      writeReportFile(parsed.outputMd, `${formatEvalMarkdownReport(report)}\n`);
    }
    if (parsed.outputJson) {
      writeReportFile(parsed.outputJson, `${JSON.stringify(report, null, 2)}\n`);
    }

    if (report.failedCases > 0) {
      process.exit(1);
    }
  })();
}
