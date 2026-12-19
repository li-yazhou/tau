import type { EvalDecisionRecord, EvalTrace, TraceForensics } from "./types.js";

const LARGE_TOOL_OUTPUT_BYTES = 4096;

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

/**
 * Pure, zero-LLM-cost offline forensics analyzer consuming any standard `EvalTrace`.
 * Extracts tool friction, Prompt Cache hit ratio, and Harness mechanism decision counts
 * so both CLI reports and future WebUI / DSH diff views share one diagnostic source of truth.
 */
export function analyzeTraceForensics(
  trace: Pick<EvalTrace<EvalDecisionRecord>, "toolCalls" | "decisions" | "telemetry" | "observerErrorCount">
): TraceForensics {
  let failedToolCalls = 0;
  let repeatedFailedToolCalls = 0;
  let deniedToolCalls = 0;
  let largeToolOutputs = 0;

  const seenFailedFingerprints = new Set<string>();

  for (const tc of trace.toolCalls) {
    if (Buffer.byteLength(tc.content, "utf8") >= LARGE_TOOL_OUTPUT_BYTES) {
      largeToolOutputs += 1;
    }
    if (tc.isError) {
      failedToolCalls += 1;
      if (tc.errorCode === "APPROVAL_DENIED" || tc.errorCode === "SECURITY_HARD_DENY") {
        deniedToolCalls += 1;
      }
      const fp = `${tc.name}|${canonicalizeArgs(tc.input)}`;
      if (seenFailedFingerprints.has(fp)) {
        repeatedFailedToolCalls += 1;
      } else {
        seenFailedFingerprints.add(fp);
      }
    }
  }

  let pruneEvents = 0;
  let peakPrunedBlocks = 0;
  let peakActiveSavedTokens = 0;
  const compactOutcomes: ("applied" | "empty" | "failed" | "cancelled")[] = [];
  let loopWarnings = 0;
  let loopDelivered = 0;
  let loopHalts = 0;
  let skippedAbort = 0;
  let skippedSteer = 0;
  let skippedHalt = 0;

  for (const decision of trace.decisions) {
    switch (decision.kind) {
      case "prune":
        pruneEvents += 1;
        if (decision.totalPrunedBlocks > peakPrunedBlocks) {
          peakPrunedBlocks = decision.totalPrunedBlocks;
        }
        if (decision.activeSavedTokens > peakActiveSavedTokens) {
          peakActiveSavedTokens = decision.activeSavedTokens;
        }
        break;
      case "compact":
        compactOutcomes.push(decision.outcome);
        break;
      case "loop":
        if (decision.action === "warn") loopWarnings += 1;
        else if (decision.action === "delivered") loopDelivered += 1;
        else if (decision.action === "halt") loopHalts += 1;
        break;
      case "skipped":
        if (decision.reason === "abort") skippedAbort += 1;
        else if (decision.reason === "steer") skippedSteer += 1;
        else if (decision.reason === "halt") skippedHalt += 1;
        break;
      case "observer_error":
        break;
    }
  }

  return {
    totalToolCalls: trace.toolCalls.length,
    failedToolCalls,
    repeatedFailedToolCalls,
    deniedToolCalls,
    largeToolOutputs,
    pruneEvents,
    peakPrunedBlocks,
    peakActiveSavedTokens,
    compactOutcomes,
    loopWarnings,
    loopDelivered,
    loopHalts,
    skippedTools: {
      abort: skippedAbort,
      steer: skippedSteer,
      halt: skippedHalt,
    },
    cacheHitRate: trace.telemetry.cacheHitRate,
    observerErrorCount: trace.observerErrorCount,
  };
}
