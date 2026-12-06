import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenAIProvider } from "../src/ai/adapters/openai.js";
import type { LLMProvider } from "../src/ai/provider.js";
import { RetryingProvider } from "../src/ai/retry.js";
import { TauAgent } from "../src/core/agent-loop.js";
import type { AgentEvent } from "../src/core/types.js";
import { ReplayProvider, SessionTracer } from "../src/observability/index.js";
import {
  createBashTool,
  editTool,
  globTool,
  grepTool,
  LocalExecutor,
  readTool,
  writeTool,
} from "../src/tools/index.js";
import { codingBasicCases } from "./cases/coding-basic.js";
import type { EvalCase, EvalCaseResult, EvalReport, RecordedToolCall } from "./types.js";

export interface RunEvalSuiteOptions {
  readonly mode: "mock" | "live";
  readonly provider?: LLMProvider;
  readonly model?: string;
  /** Optional substring filter on eval case id */
  readonly filter?: string;
}

export async function runEvalCase(
  evalCase: EvalCase,
  options: RunEvalSuiteOptions
): Promise<EvalCaseResult> {
  const startMs = Date.now();
  const workDir = mkdtempSync(join(tmpdir(), `tau-eval-${evalCase.id}-`));
  const tracer = new SessionTracer({
    sessionId: `eval:${evalCase.id}`,
    model: options.model ?? (options.mode === "mock" ? "replay-mock" : "live"),
  });

  try {
    await evalCase.setup(workDir);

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
    ];

    const approvalOutcome = evalCase.approvalPolicy ?? "allow_once";
    const agent = new TauAgent({
      provider,
      model: options.model ?? "replay-mock",
      cwd: workDir,
      tools,
      maxTurns: evalCase.maxTurns ?? 8,
      security: {
        onApproval: async () => approvalOutcome,
      },
      systemPrompt:
        "You are Tau running in an automated coding evaluation workspace. Use glob/grep/read before edit, verify changes with bash when requested, and respect all safety policies.",
    });

    const events: AgentEvent[] = [];
    const pendingInputs = new Map<string, Record<string, unknown>>();
    const toolCalls: RecordedToolCall[] = [];
    let stopReason = "unknown";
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
          durationMs: event.durationMs,
        });
      } else if (event.type === "turn_end") {
        stopReason = event.reason;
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
    const ctx = {
      cwd: workDir,
      events,
      toolCalls,
      finalText,
      stopReason,
      stats,
    };

    const assertions = evalCase.assertions.map((check) => check(ctx));
    const passed = assertions.every((a) => a.passed);

    return {
      id: evalCase.id,
      description: evalCase.description,
      passed,
      durationMs: Date.now() - startMs,
      stats,
      stopReason,
      assertions,
      toolCalls,
    };
  } catch (err) {
    return {
      id: evalCase.id,
      description: evalCase.description,
      passed: false,
      durationMs: Date.now() - startMs,
      stats: tracer.getStats(),
      stopReason: "error",
      assertions: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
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
    model: options.model ?? (options.mode === "mock" ? "replay-mock" : "live"),
    totalCases: results.length,
    passedCases,
    failedCases: results.length - passedCases,
    durationMs: Date.now() - startMs,
    results,
  };
}

export function formatEvalReport(
  report: EvalReport,
  options: { readonly verbose?: boolean } = {}
): string {
  const lines: string[] = [
    `Tau Trajectory Evals [${report.mode}] (model: ${report.model})`,
    `Passed: ${report.passedCases}/${report.totalCases} in ${report.durationMs}ms`,
    "",
  ];

  for (const res of report.results) {
    const icon = res.passed ? "PASS" : "FAIL";
    lines.push(
      `[${icon}] ${res.id} (${res.durationMs}ms, ${res.stats.turnCount} turn(s), ${res.stats.toolCallCount} tool call(s))`
    );
    if (res.error) {
      lines.push(`  ERROR: ${res.error}`);
    }
    if (options.verbose && res.toolCalls && res.toolCalls.length > 0) {
      for (const tc of res.toolCalls) {
        const flag = tc.isError ? "ERR" : "OK";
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

function loadLiveProvider(): { provider: LLMProvider; model: string } {
  const envPath = resolve(process.cwd(), ".env");
  if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore malformed .env
    }
  }

  const providerName = (process.env["TAU_PROVIDER"] ?? "openai").trim().toLowerCase();
  const isOllamaCloud = providerName === "ollama-cloud" || providerName === "ollama";
  const apiKey = isOllamaCloud
    ? (process.env["OLLAMA_API_KEY"] ?? process.env["OPENAI_API_KEY"] ?? "")
    : (process.env["OPENAI_API_KEY"] ?? "");
  const baseUrl =
    process.env["OPENAI_BASE_URL"] || (isOllamaCloud ? "https://ollama.com/v1" : undefined);
  const model =
    process.env["TAU_MODEL"] ?? (isOllamaCloud ? "deepseek-v4.1-flash:1017" : "gpt-4o-mini");

  if (!apiKey) {
    throw new Error(
      `Missing ${isOllamaCloud ? "OLLAMA_API_KEY" : "OPENAI_API_KEY"} for --live eval mode`
    );
  }

  const raw = new OpenAIProvider({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
  return { provider: new RetryingProvider(raw), model };
}

const isDirectExecution =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const args = process.argv.slice(2);
  const mode: "mock" | "live" = args.includes("--live") ? "live" : "mock";
  const verbose = args.includes("--verbose") || args.includes("-v");
  const filterIdx = args.indexOf("--filter");
  const filter = filterIdx !== -1 ? args[filterIdx + 1] : undefined;

  void (async () => {
    const live = mode === "live" ? loadLiveProvider() : undefined;
    const report = await runEvalSuite(codingBasicCases, {
      mode,
      ...(live ? { provider: live.provider, model: live.model } : {}),
      ...(filter ? { filter } : {}),
    });

    console.log(formatEvalReport(report, { verbose }));
    if (report.failedCases > 0) {
      process.exit(1);
    }
  })();
}
