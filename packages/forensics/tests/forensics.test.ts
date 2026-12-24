import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_RATE_CARDS,
  analyzeCacheForensics,
  bootstrapPairedDiffCi95,
  compareHarborJobs,
  exactMcNemarPValue,
  ingestHarborJobs,
  normalizeHarborTrial,
  renderPairedMarkdownReport,
  runForensicsCli,
  type NormalizedStep,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "tau-forensics-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface MockTrialSpec {
  readonly taskName: string;
  readonly trialSuffix: string;
  readonly agentName: string;
  readonly agentVersion?: string;
  readonly reward: number | null;
  readonly rewardValid?: boolean;
  readonly exceptionType?: string;
  readonly exceptionMessage?: string;
  readonly setupSec?: number;
  readonly execSec?: number;
  readonly atifV2Lines?: readonly Record<string, unknown>[];
  readonly dshEventsLines?: readonly Record<string, unknown>[];
  readonly verifierStdout?: string;
}

function writeMockTrial(jobDir: string, spec: MockTrialSpec): string {
  const trialDir = join(jobDir, `${spec.taskName}__${spec.trialSuffix}`);
  mkdirSync(join(trialDir, "agent"), { recursive: true });
  mkdirSync(join(trialDir, "verifier"), { recursive: true });

  const startMs = Date.parse("2026-12-20T03:00:00.000Z");
  const setupEndMs = startMs + (spec.setupSec ?? 10) * 1000;
  const execEndMs = setupEndMs + (spec.execSec ?? 20) * 1000;
  const verifierEndMs = execEndMs + 5000;

  writeFileSync(
    join(trialDir, "result.json"),
    JSON.stringify(
      {
        task_name: spec.taskName,
        task_checksum: `sha_${spec.taskName}`,
        source: "terminal-bench@2.0",
        agent_info: {
          name: spec.agentName,
          version: spec.agentVersion ?? "0.3.0",
          model_info: { name: "deepseek-v4.1-flash:1214", provider: "ollama" },
        },
        agent_result: {
          n_input_tokens: null,
          n_cache_tokens: null,
          n_output_tokens: null,
          cost_usd: null,
        },
        verifier_result:
          spec.reward !== null ? { rewards: { reward: spec.reward } } : null,
        reward_valid: spec.rewardValid ?? spec.reward !== null,
        exception_info: spec.exceptionType
          ? {
              exception_type: spec.exceptionType,
              exception_message: spec.exceptionMessage ?? spec.exceptionType,
            }
          : null,
        started_at: new Date(startMs).toISOString(),
        finished_at: new Date(verifierEndMs).toISOString(),
        environment_setup: {
          started_at: new Date(startMs).toISOString(),
          finished_at: new Date(startMs + 1000).toISOString(),
        },
        agent_setup: {
          started_at: new Date(startMs + 1000).toISOString(),
          finished_at: new Date(setupEndMs).toISOString(),
        },
        agent_execution: {
          started_at: new Date(setupEndMs).toISOString(),
          finished_at: new Date(execEndMs).toISOString(),
        },
        verifier: {
          started_at: new Date(execEndMs).toISOString(),
          finished_at: new Date(verifierEndMs).toISOString(),
        },
      },
      null,
      2
    ),
    "utf8"
  );

  if (spec.atifV2Lines) {
    writeFileSync(
      join(trialDir, "agent", "trajectory.atif.jsonl"),
      `${spec.atifV2Lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      "utf8"
    );
  }
  if (spec.dshEventsLines) {
    writeFileSync(
      join(trialDir, "agent", "dsh-events.jsonl"),
      `${spec.dshEventsLines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      "utf8"
    );
  }
  if (spec.verifierStdout) {
    writeFileSync(join(trialDir, "verifier", "test-stdout.txt"), spec.verifierStdout, "utf8");
  }
  return trialDir;
}

describe("@tau/forensics — DSH normalization & 4-point repair", () => {
  it("repairs running status, dropped truncated flags, missing canonical types, and implicit bash failures", () => {
    const jobDir = makeTempDir();
    writeMockTrial(jobDir, {
      taskName: "polyglot-c-py",
      trialSuffix: "dsh1",
      agentName: "deepseek-harness",
      agentVersion: "0.3.0-rc.4",
      reward: 1.0,
      setupSec: 120,
      execSec: 60,
      atifV2Lines: [
        { type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" } },
        {
          type: "trajectory",
          session_id: "s1",
          trajectory_id: "t1",
          trajectory: {
            status: "running",
            agent: { name: "deepseek-harness", version: "0.3.0-rc.4" },
          },
        },
        {
          type: "step",
          trajectory_id: "t1",
          step: {
            step_id: 1,
            source: "user",
            content: [{ type: "text", text: "Solve task" }],
          },
        },
        {
          type: "step",
          trajectory_id: "t1",
          step: {
            step_id: 2,
            source: "agent",
            content: [{ type: "reasoning", reasoning: { text: "Checking python..." } }],
            actions: [
              {
                action_id: "call_1",
                name: "bash",
                arguments: { command: "python3 --version" },
                output: [{ type: "text", text: "[stderr]\nbash: line 1: python3: command not found\n" }],
              },
              {
                action_id: "call_2",
                name: "apply_patch",
                arguments: { input: "*** Update File: /app/main.py.c\n@@\n+ok" },
                output: [{ type: "text", text: "Success" }],
              },
            ],
            metrics: { input_tokens: 6144, output_tokens: 200, cache_read_tokens: 5760 },
          },
        },
      ],
      dshEventsLines: [
        { type: "status", phase: "step_start", turn: 1, step: 1 },
        { type: "thinking", text: "Checking python...", truncated: true },
        { type: "tool_result", callId: "call_1", status: "completed", result: "...", truncated: true },
        { type: "final", sessionId: "s1", reason: { kind: "completed" } },
      ],
    });

    const rawTrials = ingestHarborJobs([jobDir]);
    expect(rawTrials).toHaveLength(1);
    const norm = normalizeHarborTrial(rawTrials[0]!);

    expect(norm.terminalStatus).toBe("completed");
    expect(norm.repairs.map((r) => r.code)).toEqual(
      expect.arrayContaining([
        "dsh_status_repaired",
        "dsh_truncated_recovered",
        "canonical_inferred",
        "dsh_implicit_exit_code",
      ])
    );

    const agentStep = norm.steps[1]!;
    expect(agentStep.thinkingTruncated).toBe(true);
    expect(agentStep.actions[0]!.canonicalKind).toBe("shell_command");
    expect(agentStep.actions[0]!.errored).toBe(true);
    expect(agentStep.actions[0]!.exitCode).toBe(127);
    expect(agentStep.actions[0]!.truncated).toBe(true);
    expect(agentStep.actions[1]!.canonicalKind).toBe("file_edit");
    expect(agentStep.actions[1]!.summary).toContain("apply_patch(/app/main.py.c)");
  });
});

describe("@tau/forensics — three-way KV Cache classification & implicit bloat", () => {
  it("distinguishes prefill_dilution, compaction_cache_reset, unexpected_prefix_invalidation, and implicit bloat", () => {
    const mkStep = (
      stepId: number,
      inputTokens: number,
      outputTokens: number,
      cacheReadTokens: number,
      opts?: { compactionKind?: "compact" | "prune" | null; toolBytes?: number; truncated?: boolean }
    ): NormalizedStep => ({
      stepId,
      source: "agent",
      startTime: null,
      endTime: null,
      thinking: "",
      thinkingTruncated: false,
      text: "",
      actions:
        opts?.toolBytes !== undefined
          ? [
              {
                actionId: `a_${stepId}`,
                stepId,
                rawName: "bash",
                canonicalKind: "shell_command",
                arguments: { command: "cat big.log" },
                outputText: "x".repeat(opts.toolBytes),
                outputBytes: opts.toolBytes,
                errored: false,
                errorCode: null,
                exitCode: 0,
                timedOut: false,
                truncated: opts.truncated ?? false,
                durationMs: 10,
                summary: "cat big.log",
              },
            ]
          : [],
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: null,
      ttftMs: 200,
      durationMs: 1000,
      compactionTriggered: Boolean(opts?.compactionKind),
      compactionKind: opts?.compactionKind ?? null,
      stopReason: "tools",
      errorCode: null,
    });

    const steps: NormalizedStep[] = [
      // Step 2: baseline steady cache (90%)
      mkStep(2, 10000, 200, 8960, { toolBytes: 2000, truncated: true }),
      // Step 3: huge Δin (+19000) while tool output was truncated to 2KB -> prefill_dilution + implicit_bloat
      mkStep(3, 29200, 300, 9600),
      // Step 4: explicit compaction drops cache_read 9600 -> 2560 and shrinks input -> compaction_cache_reset
      mkStep(4, 9000, 200, 2560, { compactionKind: "compact" }),
      // Step 5: steady climb
      mkStep(5, 11000, 200, 8960),
      // Step 6: cache_read drops 8960 -> 0 WITHOUT compaction -> unexpected_prefix_invalidation
      mkStep(6, 12000, 200, 0),
    ];

    const res = analyzeCacheForensics(steps);
    expect(res.prefillDilutionEvents.map((e) => e.stepId)).toEqual([3]);
    expect(res.implicitBloatEvents.map((e) => e.stepId)).toEqual([3]);
    expect(res.compactionResetEvents.map((e) => e.stepId)).toEqual([4]);
    expect(res.unexpectedInvalidationEvents.map((e) => e.stepId)).toEqual([6]);
    expect(res.aligned64StepRatio).toBe(1);
    expect(res.maxDeltaInputTokens).toBe(19000);
  });
});

describe("@tau/forensics — paired AB/BA stats, blockedPairs, timeout isolation, and report", () => {
  it("excludes blocked infra pairs, isolates non-timeout subset, computes pass^k, and renders Markdown", () => {
    const baseJob1 = makeTempDir("base-k1-");
    const baseJob2 = makeTempDir("base-k2-");
    const candJob1 = makeTempDir("cand-k1-");
    const candJob2 = makeTempDir("cand-k2-");

    const okAtif = (agent: string, inTok: number, cacheTok: number, compacted = false) => [
      { type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" } },
      {
        type: "trajectory",
        session_id: "s",
        trajectory_id: "t",
        trajectory: { status: "completed", agent: { name: agent, version: "1.0" } },
      },
      {
        type: "step",
        trajectory_id: "t",
        step: {
          step_id: 2,
          source: "agent",
          ...(compacted ? { compaction: { trigger: "limit", boundary: "replace" } } : {}),
          content: [{ type: "text", text: "done" }],
          actions: [],
          metrics: { input_tokens: inTok, output_tokens: 400, cache_read_tokens: cacheTok, time_to_first_token_ms: 300 },
        },
      },
    ];

    // Task A: tie_pass (both pass k=2)
    for (const [bDir, cDir, suf] of [
      [baseJob1, candJob1, "r1"],
      [baseJob2, candJob2, "r2"],
    ] as const) {
      writeMockTrial(bDir, {
        taskName: "task-a",
        trialSuffix: suf,
        agentName: "deepseek-harness",
        reward: 1.0,
        setupSec: 100,
        execSec: 30,
        atifV2Lines: okAtif("deepseek-harness", 20000, 16000),
      });
      writeMockTrial(cDir, {
        taskName: "task-a",
        trialSuffix: suf,
        agentName: "tau",
        reward: 1.0,
        setupSec: 20,
        execSec: 25,
        atifV2Lines: okAtif("tau", 18000, 15000),
      });
    }

    // Task B: baseline_win (DSH passes, Tau fails after compaction -> harness attribution)
    writeMockTrial(baseJob1, {
      taskName: "task-b",
      trialSuffix: "r1",
      agentName: "deepseek-harness",
      reward: 1.0,
      setupSec: 100,
      execSec: 40,
      atifV2Lines: okAtif("deepseek-harness", 30000, 26000),
    });
    writeMockTrial(candJob1, {
      taskName: "task-b",
      trialSuffix: "r1",
      agentName: "tau",
      reward: 0.0,
      setupSec: 18,
      execSec: 50,
      atifV2Lines: okAtif("tau", 32000, 28000, true),
      verifierStdout: "=== FAILURES ===\nAssertionError: Expected only main.py.c, found ['main.py.c', 'cmain']",
    });

    // Task C: blocked pair (baseline hits ApiRateLimitError -> excluded from active denominator!)
    writeMockTrial(baseJob1, {
      taskName: "task-c",
      trialSuffix: "r1",
      agentName: "deepseek-harness",
      reward: null,
      exceptionType: "ApiRateLimitError",
      exceptionMessage: "429 Too Many Requests",
    });
    writeMockTrial(candJob1, {
      taskName: "task-c",
      trialSuffix: "r1",
      agentName: "tau",
      reward: 1.0,
      atifV2Lines: okAtif("tau", 15000, 12000),
    });

    // Task D: baseline times out, candidate wins -> separated in non-timeout subset
    writeMockTrial(baseJob1, {
      taskName: "task-d",
      trialSuffix: "r1",
      agentName: "deepseek-harness",
      reward: 0.0,
      exceptionType: "AgentTimeoutError",
      atifV2Lines: okAtif("deepseek-harness", 40000, 32000),
    });
    writeMockTrial(candJob1, {
      taskName: "task-d",
      trialSuffix: "r1",
      agentName: "tau",
      reward: 1.0,
      atifV2Lines: okAtif("tau", 22000, 18000),
    });

    const report = compareHarborJobs({
      baselineDirs: [baseJob1, baseJob2],
      candidateDirs: [candJob1, candJob2],
      baselineLabel: "DSH",
      candidateLabel: "Tau",
      rateCard: BUILTIN_RATE_CARDS["deepseek-api"],
    });

    expect(report.stats.totalTasks).toBe(4);
    expect(report.stats.blockedTasks).toBe(1);
    expect(report.stats.activeTasks).toBe(3);
    expect(report.blockedPairs[0]!.taskName).toBe("task-c");
    expect(report.stats.candidateWins).toBe(1); // task-d
    expect(report.stats.baselineWins).toBe(1); // task-b
    expect(report.stats.tiePass).toBe(1); // task-a
    expect(report.stats.nonTimeoutTasks).toBe(2); // task-a + task-b (task-d excluded from non-timeout)
    expect(report.stats.baselineNonTimeoutPassRate).toBe(1.0);
    expect(report.stats.candidateNonTimeoutPassRate).toBe(0.5);
    expect(report.stats.multiRunTasks).toBe(1); // task-a has k=2
    expect(report.stats.baselinePassPowKRate).toBe(1.0);
    expect(report.stats.candidatePassPowKRate).toBe(1.0);
    expect(report.candidate.costSource).toBe("estimated (reference rate card)");

    // Task B attribution on Tau should land in `harness` because compaction fired before failure
    const taskB = report.pairs.find((p) => p.taskName === "task-b")!;
    expect(taskB.candidateRuns[0]!.attribution.layer).toBe("harness");

    const md = renderPairedMarkdownReport(report);
    expect(md).toContain("Paired Agent Harness Forensics Report: DSH vs Tau");
    expect(md).toContain("Non-Timeout Subset Pass Rate");
    expect(md).toContain("Blocked Pairs");
    expect(md).toContain("AssertionError: Expected only main.py.c");

    // Verify CLI end-to-end writing both MD and JSON
    const outDir = makeTempDir("out-");
    const outMd = join(outDir, "report.md");
    const outJson = join(outDir, "report.json");
    const code = runForensicsCli([
      "compare",
      "--baseline",
      baseJob1,
      "--candidate",
      candJob1,
      "--baseline-label",
      "DSH",
      "--candidate-label",
      "Tau",
      "--out-md",
      outMd,
      "--out-json",
      outJson,
    ]);
    expect(code).toBe(0);
  });

  it("computes exact McNemar p-value and deterministic bootstrap CI", () => {
    expect(exactMcNemarPValue(0, 0)).toBeNull();
    expect(exactMcNemarPValue(1, 1)).toBe(1);
    expect(exactMcNemarPValue(6, 0)).toBeCloseTo(0.03125, 5);

    const ci1 = bootstrapPairedDiffCi95([1, 1, 0, 0, 1, 1]);
    const ci2 = bootstrapPairedDiffCi95([1, 1, 0, 0, 1, 1]);
    expect(ci1).toEqual(ci2);
    expect(ci1![0]).toBeLessThanOrEqual(ci1![1]);
  });

  it("attributes missing-trajectory AgentTimeoutError to budget (unblocked) while keeping AgentSetupTimeoutError in environment (blocked)", () => {
    const baseJob = makeTempDir("timeout-base-");
    const candJob = makeTempDir("timeout-cand-");

    const simpleOkAtif = (agentName: string): Record<string, unknown>[] => [
      { type: "meta", meta: { schema_version: "ATIF-v2.0" } },
      {
        type: "trajectory",
        trajectory: { status: "completed", agent: { name: agentName, version: "1.0" } },
      },
      { type: "step", step: { step_id: 1, source: "user" } },
      {
        type: "step",
        step: {
          step_id: 2,
          source: "agent",
          metrics: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0 },
          actions: [],
        },
      },
    ];

    // Task 1: Baseline passed; Candidate hit AgentTimeoutError with no trajectory -> must be `budget`, NOT blocked!
    writeMockTrial(baseJob, {
      taskName: "timeout-task",
      trialSuffix: "b1",
      agentName: "deepseek-harness",
      reward: 1,
      atifV2Lines: simpleOkAtif("deepseek-harness"),
    });
    writeMockTrial(candJob, {
      taskName: "timeout-task",
      trialSuffix: "c1",
      agentName: "tau",
      reward: 0,
      execSec: 900,
      exceptionType: "AgentTimeoutError",
      exceptionMessage: "Agent execution timed out after 900 seconds",
      // No atifV2Lines -> produces `missing_trajectory` repair
    });

    // Task 2: Baseline hit AgentSetupTimeoutError with no trajectory -> must stay `environment` & blocked!
    writeMockTrial(baseJob, {
      taskName: "setup-crash-task",
      trialSuffix: "b2",
      agentName: "deepseek-harness",
      reward: 0,
      exceptionType: "AgentSetupTimeoutError",
      exceptionMessage: "npm install timed out",
    });
    writeMockTrial(candJob, {
      taskName: "setup-crash-task",
      trialSuffix: "c2",
      agentName: "tau",
      reward: 1,
      atifV2Lines: simpleOkAtif("tau"),
    });

    const report = compareHarborJobs({
      baselineDirs: [baseJob],
      candidateDirs: [candJob],
      baselineLabel: "DSH",
      candidateLabel: "Tau",
      rateCard: BUILTIN_RATE_CARDS["deepseek-api"]!,
    });

    const timeoutPair = report.pairs.find((p) => p.taskName === "timeout-task")!;
    expect(timeoutPair.blocked).toBe(false);
    expect(timeoutPair.candidateRuns[0]!.attribution.layer).toBe("budget");
    expect(timeoutPair.candidateRuns[0]!.trial.timedOut).toBe(true);

    const setupCrashPair = report.pairs.find((p) => p.taskName === "setup-crash-task")!;
    expect(setupCrashPair.blocked).toBe(true);
    expect(setupCrashPair.baselineRuns[0]!.attribution.layer).toBe("environment");
  });
});
