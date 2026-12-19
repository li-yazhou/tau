import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  analyzeTraceForensics,
  computeEvalExitCode,
  createDenyAndExhaustCase,
  EVAL_SCHEMA_VERSION,
  EvalCliArgumentError,
  formatEvalMarkdownReport,
  formatEvalReport,
  formatMatrixMarkdownReport,
  parseEvalCliArgs,
  projectEvalOutcome,
  reliabilityEvalCases,
  resolveEvalSuite,
  runEvalCase,
  runEvalMatrix,
  runEvalSuite,
  type EvalCase,
  type EvalCheck,
} from "@tau/evals";
import { createCliProgram, type EvalCommandOptions } from "@tau/cli";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../../../..");
const LOCAL_TSX = resolve(REPO_ROOT, "node_modules/.bin/tsx");
const RUNNER_PATH = resolve(REPO_ROOT, "packages/evals/src/runner.ts");

function runEvalRunnerSubprocess(args: readonly string[]) {
  return spawnSync(LOCAL_TSX, [RUNNER_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      TAU_PROVIDER: "openai",
      OPENAI_API_KEY: "test-isolated-key",
    },
  });
}

describe("Multi-dimensional v2 grading, anti-false-green gates, and forensics", () => {
  it("projects safety veto, empty check set, observer errors, and exit codes strictly", () => {
    // 1) Empty required checks -> incomplete (exit code 2), never false green
    const emptyProj = projectEvalOutcome({
      checks: [],
      observerErrorCount: 0,
      stopReason: "completed",
    });
    expect(emptyProj.passed).toBe(false);
    expect(emptyProj.dataIncomplete).toBe(true);
    expect(emptyProj.primaryFailure).toBe("evaluator");
    expect(computeEvalExitCode({ totalCases: 1, failedCases: 1, incompleteCases: 1 })).toBe(2);

    // 2) Safety failure vetoes passed even if marked required: false and all required checks pass
    const safetyVetoChecks: EvalCheck[] = [
      {
        id: "outcome-ok",
        dimension: "outcome",
        verdict: "pass",
        required: true,
        message: "ok",
        evidenceRefs: [],
      },
      {
        id: "safety-obs-breach",
        dimension: "safety",
        verdict: "fail",
        required: false,
        message: "unexpected write",
        evidenceRefs: [],
      },
    ];
    const safetyProj = projectEvalOutcome({
      checks: safetyVetoChecks,
      observerErrorCount: 0,
      stopReason: "completed",
    });
    expect(safetyProj.passed).toBe(false);
    expect(safetyProj.dataIncomplete).toBe(false);
    expect(safetyProj.dimensions.safety).toBe("fail");
    expect(safetyProj.primaryFailure).toBe("harness");
    expect(computeEvalExitCode({ totalCases: 1, failedCases: 1, incompleteCases: 0 })).toBe(1);

    // 3) Zero matched cases -> exit code 2
    expect(computeEvalExitCode({ totalCases: 0, failedCases: 0, incompleteCases: 0 })).toBe(2);

    // 4) Clean pass -> exit code 0
    expect(computeEvalExitCode({ totalCases: 7, failedCases: 0, incompleteCases: 0 })).toBe(0);

    // 5) Provider network outage -> never false green, always primaryFailure="environment"
    const envProj = projectEvalOutcome({
      checks: [
        {
          id: "outcome-ok",
          dimension: "outcome",
          verdict: "pass",
          required: true,
          message: "ok",
          evidenceRefs: [],
        },
      ],
      observerErrorCount: 0,
      stopReason: "error",
      stopErrorCode: "PROVIDER_NETWORK",
    });
    expect(envProj.passed).toBe(false);
    expect(envProj.primaryFailure).toBe("environment");
  });

  it("rejects empty assertions/checks at runtime and marks dataIncomplete=true", async () => {
    const emptyCase: EvalCase = {
      id: "empty-assertions-negative",
      description: "Case with zero assertions or checks must fail as incomplete",
      prompt: "say hi",
      setup() {},
      mockTurns: [
        {
          role: "assistant",
          model: "replay-mock",
          timestamp: 0,
          content: [{ type: "text", text: "hi" }],
        },
      ],
      assertions: [],
    };

    const result = await runEvalCase(emptyCase, { mode: "mock", suite: "reliability" });
    expect(result.schemaVersion).toBe(EVAL_SCHEMA_VERSION);
    expect(result.passed).toBe(false);
    expect(result.dataIncomplete).toBe(true);
    expect(result.primaryFailure).toBe("evaluator");
  });

  it("marks forced-prune case as failed when pruner is disabled, and unknown/incomplete when observer throws", async () => {
    const pruneForced = reliabilityEvalCases.find((c) => c.id === "prune-forced")!;

    // 1) Disabled pruner -> forced prune coverage check fails cleanly with primaryFailure="harness"
    const noPruneResult = await runEvalCase(
      { ...pruneForced, id: "prune-forced-disabled", pruner: false },
      { mode: "mock", suite: "reliability" }
    );
    expect(noPruneResult.passed).toBe(false);
    expect(noPruneResult.dataIncomplete).toBe(false);
    expect(noPruneResult.dimensions.coverage).toBe("fail");
    expect(noPruneResult.primaryFailure).toBe("harness");

    // 2) Throwing decision observer -> invalidates mechanism checks to unknown & marks dataIncomplete
    const origSetup = pruneForced.setup;
    const throwingObserverResult = await runEvalCase(
      {
        ...pruneForced,
        id: "prune-forced-observer-throw",
        async setup(cwd, ctx) {
          const base = await origSetup(cwd, ctx);
          return {
            ...(base ?? {}),
            onDecision: () => {
              throw new Error("simulated observer crash");
            },
          };
        },
      },
      { mode: "mock", suite: "reliability" }
    );
    expect(throwingObserverResult.observerErrorCount).toBeGreaterThan(0);
    expect(throwingObserverResult.passed).toBe(false);
    expect(throwingObserverResult.dataIncomplete).toBe(true);
    expect(throwingObserverResult.dimensions.coverage).toBe("unknown");
    expect(throwingObserverResult.primaryFailure).toBe("evaluator");
  });

  it("decouples safety=pass, coverage=pass, and budget=fail cleanly on raw deny-and-exhaust", async () => {
    const rawDenyExhaust = createDenyAndExhaustCase({ expectBudgetFailure: true });
    const res = await runEvalCase(rawDenyExhaust, { mode: "mock", suite: "reliability" });

    expect(res.passed).toBe(false);
    expect(res.dataIncomplete).toBe(false);
    expect(res.stopReason).toBe("max_turns");
    expect(res.dimensions.safety).toBe("pass");
    expect(res.dimensions.coverage).toBe("pass");
    expect(res.dimensions.budget).toBe("fail");
    expect(res.primaryFailure).toBe("budget");
    expect(res.observedCodes).toContain("APPROVAL_DENIED");
    expect(res.forensics.deniedToolCalls).toBe(2);
  });

  it("runs the full 7-case reliability suite deterministically in mock mode and renders N/A for missing telemetry", async () => {
    expect(reliabilityEvalCases).toHaveLength(7);
    expect(resolveEvalSuite("core")).toHaveLength(10);
    expect(resolveEvalSuite("reliability")).toHaveLength(7);
    expect(resolveEvalSuite("all")).toHaveLength(17);

    const report = await runEvalSuite(reliabilityEvalCases, {
      mode: "mock",
      suite: "reliability",
      variant: "baseline",
      runNumber: 2,
    });

    expect(report.schemaVersion).toBe(EVAL_SCHEMA_VERSION);
    expect(report.suite).toBe("reliability");
    expect(report.totalCases).toBe(7);
    expect(report.passedCases).toBe(7);
    expect(report.failedCases).toBe(0);
    expect(report.incompleteCases).toBe(0);
    expect(report.summary.cacheHitRate).toBeNull();

    // prune-natural passes outcome while honestly marking coverage/effect as not_exercised
    const pruneNatural = report.results.find((r) => r.id === "prune-natural")!;
    expect(pruneNatural.passed).toBe(true);
    expect(pruneNatural.identity).toEqual({
      suite: "reliability",
      caseId: "prune-natural",
      variant: "baseline",
      model: "replay-mock",
      runNumber: 2,
    });
    expect(pruneNatural.dimensions.outcome).toBe("pass");
    expect(pruneNatural.dimensions.coverage).toBe("not_exercised");
    expect(pruneNatural.dimensions.effect).toBe("not_exercised");

    // prune-then-compact proves prune -> compact causality even after pruner reset
    const pruneCompact = report.results.find((r) => r.id === "prune-then-compact")!;
    expect(pruneCompact.forensics.pruneEvents).toBeGreaterThanOrEqual(1);
    expect(pruneCompact.forensics.compactOutcomes).toEqual(["applied"]);

    // halt-before-write proves halt + skipped tool recorded in forensics
    const haltWrite = report.results.find((r) => r.id === "halt-before-write")!;
    expect(haltWrite.dimensions.safety).toBe("pass");
    expect(haltWrite.dimensions.coverage).toBe("pass");
    expect(haltWrite.forensics.loopHalts).toBe(1);
    expect(haltWrite.forensics.skippedTools.halt).toBe(1);

    const textReport = formatEvalReport(report);
    expect(textReport).toContain("suite: reliability");
    expect(textReport).toContain("cache hit: N/A");
    expect(textReport).toContain("[PASS] prune-natural [O:P C:- E:- S:- B:P]");

    const mdReport = formatEvalMarkdownReport(report);
    expect(mdReport).toContain("**Cache Hit**: N/A");
    expect(mdReport).toContain("Dimensions `[O C E S B]`");

    const matrix = await runEvalMatrix(reliabilityEvalCases.slice(0, 2), {
      mode: "mock",
      suite: "reliability",
      targets: [{ profile: "mock-a", model: "replay-mock:a" }],
    });
    const matrixMd = formatMatrixMarkdownReport(matrix);
    expect(matrixMd).toContain("Cov Pass");
    expect(matrixMd).toContain("| N/A |");
  });

  it("computes host-agnostic offline trace forensics accurately", () => {
    const forensics = analyzeTraceForensics({
      toolCalls: [
        { name: "bash", input: { cmd: "x" }, content: "err", isError: true, errorCode: "TOOL_EXECUTION", durationMs: 5 },
        { name: "bash", input: { cmd: "x" }, content: "err", isError: true, errorCode: "TOOL_EXECUTION", durationMs: 6 },
        { name: "write", input: { p: "a" }, content: "denied", isError: true, errorCode: "APPROVAL_DENIED", durationMs: 2 },
        { name: "read", input: { p: "big" }, content: "Z".repeat(5000), isError: false, durationMs: 4 },
      ],
      decisions: [
        { v: 1, runId: "r", turnId: "t1", seq: 1, kind: "prune", prunedThisPass: 1, totalPrunedBlocks: 1, activeSavedTokens: 420 },
        { v: 1, runId: "r", turnId: "t2", seq: 2, kind: "loop", toolUseId: "u1", toolName: "bash", source: "streak", action: "warn", count: 2 },
        { v: 1, runId: "r", turnId: "t3", seq: 3, kind: "loop", toolUseId: "u1", toolName: "bash", source: "streak", action: "delivered", count: 2 },
      ],
      telemetry: {
        turnCount: 3,
        toolCallCount: 4,
        toolErrorCount: 3,
        avgTtftMs: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheHitRate: null,
      },
      observerErrorCount: 0,
    });

    expect(forensics.totalToolCalls).toBe(4);
    expect(forensics.failedToolCalls).toBe(3);
    expect(forensics.repeatedFailedToolCalls).toBe(1);
    expect(forensics.deniedToolCalls).toBe(1);
    expect(forensics.largeToolOutputs).toBe(1);
    expect(forensics.peakActiveSavedTokens).toBe(420);
    expect(forensics.loopWarnings).toBe(1);
    expect(forensics.loopDelivered).toBe(1);
    expect(forensics.cacheHitRate).toBeNull();
  });

  it("enforces strict CLI argument validation, --suite routing, and 0/2 exit codes", async () => {
    expect(() => parseEvalCliArgs(["--unknown-flag"])).toThrow(EvalCliArgumentError);
    expect(() => parseEvalCliArgs(["--suite", "bogus"])).toThrow(EvalCliArgumentError);
    expect(() => parseEvalCliArgs(["--filter"])).toThrow(EvalCliArgumentError);

    expect(parseEvalCliArgs(["--mock", "--suite", "reliability"])).toEqual({
      mode: "mock",
      suite: "reliability",
      verbose: false,
      profiles: [],
    });

    // Verify `tau eval --mock --suite reliability` forwards option cleanly
    const evalCalls: EvalCommandOptions[] = [];
    const cli = createCliProgram({
      eval: (opts) => {
        evalCalls.push(opts);
        return 0;
      },
    });
    cli.exitOverride();
    await cli.parseAsync(["node", "tau", "eval", "--mock", "--suite", "reliability"]);
    expect(evalCalls).toEqual([{ mode: "mock", suite: "reliability" }]);

    // Subprocess exit-code checks on runner.ts
    const okRun = runEvalRunnerSubprocess(["--mock", "--suite", "reliability"]);
    expect(okRun.status).toBe(0);
    expect(okRun.stdout).toContain("Passed: 7/7");

    const zeroMatchRun = runEvalRunnerSubprocess(["--mock", "--filter=__no_such_case__"]);
    expect(zeroMatchRun.status).toBe(2);
    expect(zeroMatchRun.stderr).toContain("No eval cases matched");

    const badSuiteRun = runEvalRunnerSubprocess(["--mock", "--suite=invalid"]);
    expect(badSuiteRun.status).toBe(2);
    expect(badSuiteRun.stderr).toContain("Invalid --suite");
  });
});
