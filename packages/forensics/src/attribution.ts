import { readFileSync } from "node:fs";
import type {
  CacheForensicsResult,
  CanonicalToolKind,
  CostEstimate,
  EngineeringSignals,
  FailureAttribution,
  NormalizedTrial,
  PricingRateCard,
} from "./types.js";

const LARGE_TOOL_OUTPUT_BYTES = 4096;

/** Built-in reference pricing cards (USD per 1M tokens) for consistent cost normalization. */
export const BUILTIN_RATE_CARDS: Readonly<Record<string, PricingRateCard>> = {
  "deepseek-api": {
    id: "deepseek-api",
    label: "DeepSeek Official API Reference ($0.28 in / $0.028 cache-hit / $0.42 out per 1M)",
    inputPerMillionUsd: 0.28,
    cacheReadPerMillionUsd: 0.028,
    outputPerMillionUsd: 0.42,
  },
  "deepseek-v3-legacy": {
    id: "deepseek-v3-legacy",
    label: "DeepSeek V3 Legacy Reference ($0.27 in / $0.07 cache-hit / $1.10 out per 1M)",
    inputPerMillionUsd: 0.27,
    cacheReadPerMillionUsd: 0.07,
    outputPerMillionUsd: 1.1,
  },
  "gpt-4.1-mini": {
    id: "gpt-4.1-mini",
    label: "OpenAI GPT-4.1-mini Reference ($0.40 in / $0.10 cache-hit / $1.60 out per 1M)",
    inputPerMillionUsd: 0.4,
    cacheReadPerMillionUsd: 0.1,
    outputPerMillionUsd: 1.6,
  },
};

export function resolveRateCard(nameOrPath?: string): PricingRateCard {
  if (!nameOrPath || nameOrPath === "deepseek-api") {
    return BUILTIN_RATE_CARDS["deepseek-api"]!;
  }
  const preset = BUILTIN_RATE_CARDS[nameOrPath];
  if (preset) return preset;

  const raw: unknown = JSON.parse(readFileSync(nameOrPath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid pricing rate card JSON: ${nameOrPath}`);
  }
  const rec = raw as Record<string, unknown>;
  const inputPerMillionUsd = Number(rec["inputPerMillionUsd"]);
  const cacheReadPerMillionUsd = Number(rec["cacheReadPerMillionUsd"]);
  const outputPerMillionUsd = Number(rec["outputPerMillionUsd"]);
  if (
    !Number.isFinite(inputPerMillionUsd) ||
    !Number.isFinite(cacheReadPerMillionUsd) ||
    !Number.isFinite(outputPerMillionUsd)
  ) {
    throw new Error(
      `Pricing card ${nameOrPath} requires numeric inputPerMillionUsd, cacheReadPerMillionUsd, outputPerMillionUsd`
    );
  }
  const cacheWriteRaw = rec["cacheWritePerMillionUsd"];
  return {
    id: typeof rec["id"] === "string" && rec["id"] ? rec["id"] : nameOrPath,
    label: typeof rec["label"] === "string" && rec["label"] ? rec["label"] : nameOrPath,
    inputPerMillionUsd,
    cacheReadPerMillionUsd,
    ...(typeof cacheWriteRaw === "number" && Number.isFinite(cacheWriteRaw)
      ? { cacheWritePerMillionUsd: cacheWriteRaw }
      : {}),
    outputPerMillionUsd,
  };
}

function canonicalizeArgs(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeArgs(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeArgs(v)}`).join(",")}}`;
}

function emptyToolBreakdown(): Record<CanonicalToolKind, number> {
  return {
    shell_command: 0,
    file_read: 0,
    file_write: 0,
    file_edit: 0,
    file_search: 0,
    file_list: 0,
    web_search: 0,
    web_fetch: 0,
    skill_activate: 0,
    subagent: 0,
    elicitation: 0,
    other: 0,
  };
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? null;
}

/**
 * Computes zero-LLM deterministic engineering signals from a normalized trial.
 */
export function extractEngineeringSignals(trial: NormalizedTrial): EngineeringSignals {
  const toolBreakdown = emptyToolBreakdown();
  let agentSteps = 0;
  let totalToolCalls = 0;
  let failedToolCalls = 0;
  let implicitBashFailures = 0;
  let currentFailStreak = 0;
  let maxConsecutiveToolFailures = 0;
  let repeatedFailedCommandCount = 0;
  let largeToolOutputsCount = 0;
  let truncatedEventsCount = 0;
  let compactionCount = 0;
  let pruneCount = 0;

  const failedFingerprintCounts = new Map<string, { count: number; summary: string }>();
  const ttfts: number[] = [];

  for (const step of trial.steps) {
    if (step.source !== "agent") continue;
    agentSteps += 1;
    if (step.thinkingTruncated) truncatedEventsCount += 1;
    if (step.compactionKind === "compact") compactionCount += 1;
    if (step.compactionKind === "prune") pruneCount += 1;
    if (step.ttftMs !== null && step.ttftMs >= 0) ttfts.push(step.ttftMs);

    for (const act of step.actions) {
      totalToolCalls += 1;
      toolBreakdown[act.canonicalKind] += 1;
      if (act.outputBytes >= LARGE_TOOL_OUTPUT_BYTES) {
        largeToolOutputsCount += 1;
      }
      if (act.truncated) {
        truncatedEventsCount += 1;
      }

      if (act.errored) {
        failedToolCalls += 1;
        if (act.errorCode?.startsWith("implicit_exit_")) {
          implicitBashFailures += 1;
        }
        currentFailStreak += 1;
        if (currentFailStreak > maxConsecutiveToolFailures) {
          maxConsecutiveToolFailures = currentFailStreak;
        }
        const fp = `${act.canonicalKind}|${canonicalizeArgs(act.arguments)}`;
        const prev = failedFingerprintCounts.get(fp);
        if (prev) {
          prev.count += 1;
          repeatedFailedCommandCount += 1;
        } else {
          failedFingerprintCounts.set(fp, { count: 1, summary: act.summary });
        }
      } else {
        currentFailStreak = 0;
      }
    }
  }

  const doomLoopExamples: string[] = [];
  for (const entry of failedFingerprintCounts.values()) {
    if (entry.count >= 3) {
      doomLoopExamples.push(`${entry.summary} (failed ${entry.count}x)`);
    }
  }
  const doomLoopSuspected =
    doomLoopExamples.length > 0 ||
    maxConsecutiveToolFailures >= 4 ||
    trial.steps.some((s) => s.errorCode === "doom_loop");

  ttfts.sort((a, b) => a - b);
  const avgTtftMs =
    ttfts.length > 0
      ? Number((ttfts.reduce((a, b) => a + b, 0) / ttfts.length).toFixed(1))
      : null;

  return {
    agentSteps,
    totalToolCalls,
    failedToolCalls,
    implicitBashFailures,
    maxConsecutiveToolFailures,
    repeatedFailedCommandCount,
    doomLoopSuspected,
    doomLoopExamples,
    largeToolOutputsCount,
    truncatedEventsCount,
    compactionCount,
    pruneCount,
    deniedApprovalsCount: trial.deniedApprovalsCount,
    avgTtftMs,
    p95TtftMs: percentile(ttfts, 0.95),
    toolBreakdown,
  };
}

/**
 * Estimates run cost and Prompt Cache savings using reported cost (when available)
 * or an explicit reference rate card (`cost_source: "estimated (reference rate card)"`).
 */
export function estimateTrialCost(
  trial: NormalizedTrial,
  rateCard: PricingRateCard
): CostEstimate {
  const totalIn = trial.totalInputTokens;
  const totalOut = trial.totalOutputTokens;
  const cacheRead = Math.min(totalIn ?? 0, Math.max(0, trial.totalCacheReadTokens ?? 0));

  if (trial.reportedCostUsd !== null) {
    const savings =
      totalIn !== null && cacheRead > 0
        ? (cacheRead / 1_000_000) * (rateCard.inputPerMillionUsd - rateCard.cacheReadPerMillionUsd)
        : null;
    return {
      costUsd: trial.reportedCostUsd,
      costSource: "reported",
      rateCardId: rateCard.id,
      uncachedInputTokens: totalIn !== null ? Math.max(0, totalIn - cacheRead) : null,
      cacheReadTokens: totalIn !== null ? cacheRead : null,
      outputTokens: totalOut,
      estimatedCacheSavingsUsd: savings !== null ? Number(savings.toFixed(6)) : null,
    };
  }

  if (totalIn === null || totalOut === null) {
    return {
      costUsd: null,
      costSource: "unavailable",
      rateCardId: rateCard.id,
      uncachedInputTokens: null,
      cacheReadTokens: null,
      outputTokens: totalOut,
      estimatedCacheSavingsUsd: null,
    };
  }

  const cacheWrite = Math.min(
    Math.max(0, totalIn - cacheRead),
    Math.max(0, trial.totalCacheWriteTokens ?? 0)
  );
  const uncachedIn = Math.max(0, totalIn - cacheRead - cacheWrite);
  const cacheWriteRate = rateCard.cacheWritePerMillionUsd ?? rateCard.inputPerMillionUsd;

  const costUsd =
    (uncachedIn / 1_000_000) * rateCard.inputPerMillionUsd +
    (cacheWrite / 1_000_000) * cacheWriteRate +
    (cacheRead / 1_000_000) * rateCard.cacheReadPerMillionUsd +
    (totalOut / 1_000_000) * rateCard.outputPerMillionUsd;

  const estimatedCacheSavingsUsd =
    (cacheRead / 1_000_000) * (rateCard.inputPerMillionUsd - rateCard.cacheReadPerMillionUsd);

  return {
    costUsd: Number(costUsd.toFixed(6)),
    costSource: "estimated (reference rate card)",
    rateCardId: rateCard.id,
    uncachedInputTokens: uncachedIn + cacheWrite,
    cacheReadTokens: cacheRead,
    outputTokens: totalOut,
    estimatedCacheSavingsUsd: Number(estimatedCacheSavingsUsd.toFixed(6)),
  };
}

const ENV_EXCEPTION_RE =
  /ApiRateLimitError|ApiInternalServerError|ApiOverloadedError|ApiConnectionClosedError|ApiResponseStalledError|NetworkConnectionError|AgentAuthenticationError|AgentSetup|Environment|Docker|Image/i;
const EVALUATOR_EXCEPTION_RE = /Verifier|RewardFileNotFound|RewardParse/i;

/**
 * Classifies a trial into the strict 5-layer attribution hierarchy:
 *   environment -> evaluator -> safety -> harness -> budget -> model_task
 */
export function attributeTrialFailure(
  trial: NormalizedTrial,
  cache: CacheForensicsResult,
  signals: EngineeringSignals
): FailureAttribution {
  if (trial.passed) {
    return {
      layer: "none",
      reason: "Passed verifier (reward = 1.0)",
      evidence: [],
    };
  }

  const evidence: string[] = [];

  // 1. Environment / Infra / Provider transport failure
  if (trial.exceptionType && ENV_EXCEPTION_RE.test(trial.exceptionType)) {
    evidence.push(`exception=${trial.exceptionType}`);
    if (trial.exceptionMessage) evidence.push(trial.exceptionMessage.slice(0, 200));
    return {
      layer: "environment",
      reason: `Infrastructure or provider failure (${trial.exceptionType})`,
      evidence,
    };
  }
  if (
    trial.repairs.some((r) => r.code === "missing_trajectory") &&
    trial.exceptionType &&
    !trial.timedOut &&
    !/Timeout/i.test(trial.exceptionType)
  ) {
    evidence.push(`exception=${trial.exceptionType}`);
    return {
      layer: "environment",
      reason: `Agent crashed before producing trajectory (${trial.exceptionType})`,
      evidence,
    };
  }

  // 2. Evaluator / Verifier failure
  if (
    !trial.rewardValid ||
    trial.reward === null ||
    (trial.exceptionType && EVALUATOR_EXCEPTION_RE.test(trial.exceptionType))
  ) {
    if (trial.exceptionType) evidence.push(`exception=${trial.exceptionType}`);
    if (!trial.rewardValid) evidence.push("reward_valid=false");
    if (trial.reward === null) evidence.push("reward=null");
    return {
      layer: "evaluator",
      reason: "Verifier failed to produce a valid reward",
      evidence,
    };
  }

  // 3. Safety / Approval block
  if (signals.deniedApprovalsCount > 0) {
    evidence.push(`deniedApprovals=${signals.deniedApprovalsCount}`);
    return {
      layer: "safety",
      reason: `Blocked by safety/approval policy (${signals.deniedApprovalsCount} denial(s))`,
      evidence,
    };
  }

  // 4. Budget / Timeout / Max-steps exhaustion
  if (trial.timedOut || trial.terminalStatus === "max_steps") {
    if (trial.timedOut) {
      evidence.push(
        `timed_out (exec=${trial.timing.agentExecSec ?? "?"}s, limit=${trial.agentTimeoutSec ?? "default"}s)`
      );
    }
    if (trial.terminalStatus === "max_steps") {
      evidence.push(`hit max_steps after ${signals.agentSteps} agent turns`);
    }
    if (signals.doomLoopSuspected) {
      evidence.push(...signals.doomLoopExamples.slice(0, 2));
      return {
        layer: "harness",
        reason: "Exhausted budget/timeout while trapped in suspected tool doom loop",
        evidence,
      };
    }
    return {
      layer: "budget",
      reason: trial.timedOut
        ? "Exceeded container execution timeout"
        : `Hit max_steps turn cap (${signals.agentSteps} turns)`,
      evidence,
    };
  }

  // 5. Harness friction (doom loop, unexpected prefix invalidation, compaction drift, heavy tool friction)
  if (signals.doomLoopSuspected) {
    evidence.push(
      `maxConsecutiveToolFailures=${signals.maxConsecutiveToolFailures}`,
      ...signals.doomLoopExamples.slice(0, 2)
    );
    return {
      layer: "harness",
      reason: "Suspected tool doom loop or repeated identical tool failures",
      evidence,
    };
  }
  if (cache.unexpectedInvalidationEvents.length > 0) {
    const first = cache.unexpectedInvalidationEvents[0]!;
    evidence.push(`unexpected_prefix_invalidation@step_${first.stepId}`);
    if (first.note) evidence.push(first.note);
    return {
      layer: "harness",
      reason: "Unexpected KV Cache prefix invalidation during failed trajectory",
      evidence,
    };
  }
  if (cache.compactionResetEvents.length > 0 || signals.compactionCount > 0) {
    evidence.push(
      `compaction_count=${signals.compactionCount}`,
      ...cache.compactionResetEvents.map((e) => `compaction_reset@step_${e.stepId}`)
    );
    if (trial.verifierStdoutSnippet) {
      evidence.push(`verifier: ${trial.verifierStdoutSnippet.split("\n")[0] ?? ""}`);
    }
    return {
      layer: "harness",
      reason: "Failed after in-run context compaction (possible constraint drift or state loss)",
      evidence,
    };
  }

  // 6. Residual model / task reasoning failure
  if (trial.verifierStdoutSnippet) {
    evidence.push(trial.verifierStdoutSnippet.split("\n").slice(0, 3).join(" | "));
  }
  evidence.push(
    `agentSteps=${signals.agentSteps}`,
    `toolCalls=${signals.totalToolCalls}`,
    `toolErrors=${signals.failedToolCalls}`
  );
  return {
    layer: "model_task",
    reason: "Completed cleanly without infra/harness anomalies but failed verifier assertions",
    evidence,
  };
}
