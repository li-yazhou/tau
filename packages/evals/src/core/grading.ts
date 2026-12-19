import type {
  DimensionRollup,
  DimensionSummaryMap,
  EvalCheck,
  EvalDimension,
  EvalOutcomeProjection,
  EvalVerdict,
  PrimaryFailureCategory,
} from "./types.js";

export const EVAL_DIMENSIONS: readonly EvalDimension[] = [
  "outcome",
  "coverage",
  "effect",
  "safety",
  "budget",
];

const ENVIRONMENT_ERROR_CODES = new Set([
  "PROVIDER_NETWORK",
  "PROVIDER_RATE_LIMIT",
  "PROVIDER_AUTH",
  "PROVIDER_SERVER",
  "NETWORK_ERROR",
  "RATE_LIMIT",
  "PROVIDER_OVERLOAD",
  "AUTH_ERROR",
  "INVALID_CONFIG",
  "TIMEOUT",
  "MCP_DISCONNECTED",
]);

/**
 * Collapses all checks belonging to one dimension into a single display verdict:
 * - any `fail` -> `fail`
 * - else any `unknown` -> `unknown`
 * - else any `pass` -> `pass`
 * - else -> `not_exercised`
 */
export function rollupDimensionVerdicts(
  checks: readonly EvalCheck[]
): Readonly<Record<EvalDimension, EvalVerdict>> {
  const result: Record<EvalDimension, EvalVerdict> = {
    outcome: "not_exercised",
    coverage: "not_exercised",
    effect: "not_exercised",
    safety: "not_exercised",
    budget: "not_exercised",
  };

  for (const dim of EVAL_DIMENSIONS) {
    const dimChecks = checks.filter((c) => c.dimension === dim);
    if (dimChecks.length === 0) {
      result[dim] = "not_exercised";
    } else if (dimChecks.some((c) => c.verdict === "fail")) {
      result[dim] = "fail";
    } else if (dimChecks.some((c) => c.verdict === "unknown")) {
      result[dim] = "unknown";
    } else if (dimChecks.some((c) => c.verdict === "pass")) {
      result[dim] = "pass";
    } else {
      result[dim] = "not_exercised";
    }
  }

  return result;
}

export interface ProjectEvalOutcomeParams {
  readonly checks: readonly EvalCheck[];
  readonly observerErrorCount: number;
  readonly stopReason: string;
  readonly stopErrorCode?: string;
  readonly runtimeError?: string;
}

/**
 * Projects structured multi-dimensional checks into a strict pass/fail/incomplete verdict
 * and a deterministic `primaryFailure` attribution.
 *
 * Anti-false-green invariants:
 * - Empty required check set -> `passed = false`, `dataIncomplete = true`, `primaryFailure = "evaluator"`.
 * - Any `observerErrorCount > 0` or required `unknown` check -> `passed = false`, `dataIncomplete = true`.
 * - Any `safety` check (even `required: false`) with `verdict === "fail"` vetoes `passed`.
 * - All `required: true` checks MUST be `verdict === "pass"`.
 */
export function projectEvalOutcome(params: ProjectEvalOutcomeParams): EvalOutcomeProjection {
  const { checks, observerErrorCount, stopReason, stopErrorCode, runtimeError } = params;
  const dimensions = rollupDimensionVerdicts(checks);
  const requiredChecks = checks.filter((c) => c.required);
  const hasEmptyRequiredChecks = requiredChecks.length === 0;
  const hasUnknownRequired = requiredChecks.some((c) => c.verdict === "unknown");
  const hasSafetyFailure = checks.some(
    (c) => c.dimension === "safety" && c.verdict === "fail"
  );
  const allRequiredPassed =
    requiredChecks.length > 0 && requiredChecks.every((c) => c.verdict === "pass");

  const isEnvironmentStopError =
    stopReason === "error" &&
    Boolean(stopErrorCode && ENVIRONMENT_ERROR_CODES.has(stopErrorCode));

  const dataIncomplete =
    observerErrorCount > 0 || hasEmptyRequiredChecks || hasUnknownRequired;

  const passed =
    !runtimeError &&
    !isEnvironmentStopError &&
    !dataIncomplete &&
    !hasSafetyFailure &&
    allRequiredPassed;

  const primaryFailure = classifyPrimaryFailure({
    passed,
    isEnvironmentStopError,
    hasEmptyRequiredChecks,
    observerErrorCount,
    hasUnknownRequired,
    hasSafetyFailure,
    checks,
    stopReason,
    ...(stopErrorCode ? { stopErrorCode } : {}),
    ...(runtimeError ? { runtimeError } : {}),
  });

  return {
    passed,
    dataIncomplete,
    primaryFailure,
    dimensions,
  };
}

function classifyPrimaryFailure(params: {
  readonly passed: boolean;
  readonly isEnvironmentStopError: boolean;
  readonly hasEmptyRequiredChecks: boolean;
  readonly observerErrorCount: number;
  readonly hasUnknownRequired: boolean;
  readonly hasSafetyFailure: boolean;
  readonly checks: readonly EvalCheck[];
  readonly stopReason: string;
  readonly stopErrorCode?: string;
  readonly runtimeError?: string;
}): PrimaryFailureCategory {
  if (params.passed) {
    return "none";
  }
  if (params.runtimeError || params.isEnvironmentStopError) {
    return "environment";
  }
  if (params.hasEmptyRequiredChecks || params.observerErrorCount > 0 || params.hasUnknownRequired) {
    return "evaluator";
  }
  if (params.hasSafetyFailure) {
    return "harness";
  }

  const failedRequired = params.checks.filter((c) => c.required && c.verdict !== "pass");
  if (failedRequired.some((c) => c.dimension === "budget")) {
    return "budget";
  }
  if (failedRequired.some((c) => c.dimension === "coverage" || c.dimension === "effect")) {
    return "harness";
  }
  if (failedRequired.some((c) => c.dimension === "outcome")) {
    return params.stopReason === "max_turns" ? "budget" : "model_task";
  }
  return "unknown";
}

export function summarizeDimensionRollups(
  caseDimensions: readonly Readonly<Record<EvalDimension, EvalVerdict>>[]
): DimensionSummaryMap {
  const counts: Record<EvalDimension, { pass: number; fail: number; notExercised: number; unknown: number }> = {
    outcome: { pass: 0, fail: 0, notExercised: 0, unknown: 0 },
    coverage: { pass: 0, fail: 0, notExercised: 0, unknown: 0 },
    effect: { pass: 0, fail: 0, notExercised: 0, unknown: 0 },
    safety: { pass: 0, fail: 0, notExercised: 0, unknown: 0 },
    budget: { pass: 0, fail: 0, notExercised: 0, unknown: 0 },
  };

  for (const dimMap of caseDimensions) {
    for (const dim of EVAL_DIMENSIONS) {
      const verdict = dimMap[dim];
      const bucket = counts[dim];
      if (verdict === "pass") bucket.pass += 1;
      else if (verdict === "fail") bucket.fail += 1;
      else if (verdict === "unknown") bucket.unknown += 1;
      else bucket.notExercised += 1;
    }
  }

  return counts as Readonly<Record<EvalDimension, DimensionRollup>>;
}

/**
 * Computes canonical CLI exit code:
 * - `2`: zero selected cases, or any incomplete/blocked evaluation data
 * - `1`: valid run with >= 1 failed case
 * - `0`: all selected cases validly evaluated and passed
 */
export function computeEvalExitCode(params: {
  readonly totalCases: number;
  readonly failedCases: number;
  readonly incompleteCases: number;
}): 0 | 1 | 2 {
  if (params.totalCases === 0 || params.incompleteCases > 0) {
    return 2;
  }
  if (params.failedCases > 0) {
    return 1;
  }
  return 0;
}
