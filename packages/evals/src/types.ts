import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LLMProvider, Message, TauErrorCode } from "@tau/ai";
import type {
  AgentEvent,
  AgentTool,
  ApprovalHandler,
  DecisionObserver,
  DoomLoopConfig,
  ExecutionMode,
  HarnessDecision,
  PrunerStats,
  SessionCompactor,
  SessionStats,
  ToolResultPrunerOptions,
} from "@tau/core";
import {
  EVAL_SCHEMA_VERSION,
  type DimensionRollup,
  type DimensionSummaryMap,
  type EvalCheck,
  type EvalDecisionRecord,
  type EvalDimension,
  type EvalOutcomeProjection,
  type EvalRunIdentity,
  type EvalSuiteName,
  type EvalTargetAdapter,
  type EvalTelemetry,
  type EvalTrace,
  type EvalTraceToolCall,
  type EvalVerdict,
  type PrimaryFailureCategory,
  type TraceForensics,
} from "./core/types.js";

export {
  EVAL_SCHEMA_VERSION,
  type DimensionRollup,
  type DimensionSummaryMap,
  type EvalCheck,
  type EvalDecisionRecord,
  type EvalDimension,
  type EvalOutcomeProjection,
  type EvalRunIdentity,
  type EvalSuiteName,
  type EvalTargetAdapter,
  type EvalTelemetry,
  type EvalTrace,
  type EvalTraceToolCall,
  type EvalVerdict,
  type PrimaryFailureCategory,
  type TraceForensics,
};

export interface RecordedToolCall extends EvalTraceToolCall {
  readonly errorCode?: TauErrorCode;
}

export interface TrajectoryContext {
  readonly mode: "mock" | "live";
  readonly identity: EvalRunIdentity;
  readonly cwd: string;
  readonly events: readonly AgentEvent[];
  readonly toolCalls: readonly RecordedToolCall[];
  readonly messages: readonly Message[];
  readonly finalText: string;
  readonly stopReason: string;
  readonly stopErrorCode?: TauErrorCode;
  readonly stats: SessionStats;
  readonly telemetry: EvalTelemetry;
  readonly prunerStats?: PrunerStats;
  readonly decisions: readonly HarnessDecision[];
  readonly observerErrorCount: number;
  readonly forensics: TraceForensics;
  readonly setupState?: Record<string, unknown>;
}

export interface TrajectoryAssertionResult {
  readonly name: string;
  readonly passed: boolean;
  readonly message: string;
}

export type TrajectoryAssertion = (ctx: TrajectoryContext) => TrajectoryAssertionResult;
export type EvalCheckFn = (ctx: TrajectoryContext) => EvalCheck;

export interface EvalCaseSetupContext {
  readonly cwd: string;
  readonly mode: "mock" | "live";
  readonly provider?: LLMProvider;
  readonly model: string;
}

export interface EvalCaseSetupResult {
  readonly extraTools?: readonly AgentTool[];
  readonly compactor?: SessionCompactor;
  readonly onApproval?: ApprovalHandler;
  readonly onDecision?: DecisionObserver;
  readonly prompt?: string;
  readonly state?: Record<string, unknown>;
  readonly teardown?: () => void | Promise<void>;
}

export interface EvalCase {
  readonly id: string;
  readonly description: string;
  readonly prompt: string;
  readonly maxTurns?: number;
  readonly executionMode?: ExecutionMode;
  readonly approvalPolicy?: "allow_once" | "deny";
  readonly onApproval?: ApprovalHandler;
  readonly pruner?: ToolResultPrunerOptions | false;
  readonly doomLoop?: DoomLoopConfig | false;
  readonly systemPrompt?: string;
  readonly setup: (
    cwd: string,
    ctx?: EvalCaseSetupContext
  ) => void | EvalCaseSetupResult | Promise<void | EvalCaseSetupResult>;
  /** Recorded assistant turns used by ReplayProvider in deterministic `--mock` mode */
  readonly mockTurns: ReadonlyArray<Extract<Message, { role: "assistant" }>>;
  /** Optional mid-run steering trigger when a specific tool starts */
  readonly steerOnToolCall?: {
    readonly toolName: string;
    readonly message: string;
  };
  /** Legacy boolean assertions (adapted automatically to `outcome`, `required: true` checks) */
  readonly assertions?: readonly TrajectoryAssertion[];
  /** Multi-dimensional v2 checks (`outcome / coverage / effect / safety / budget`) */
  readonly checks?: readonly EvalCheckFn[];
}

export interface EvalCaseResult {
  readonly schemaVersion: typeof EVAL_SCHEMA_VERSION;
  readonly identity: EvalRunIdentity;
  readonly id: string;
  readonly description: string;
  readonly passed: boolean;
  readonly dataIncomplete: boolean;
  readonly durationMs: number;
  readonly stats: SessionStats;
  readonly telemetry: EvalTelemetry;
  readonly stopReason: string;
  readonly stopErrorCode?: TauErrorCode;
  /** Retained for v1 compatibility; new attribution reads `observedCodes` + `primaryFailure` */
  readonly failureCodes: readonly TauErrorCode[];
  /** All TauErrorCodes observed during the run (including expected security/approval denials) */
  readonly observedCodes: readonly TauErrorCode[];
  readonly primaryFailure: PrimaryFailureCategory;
  readonly dimensions: Readonly<Record<EvalDimension, EvalVerdict>>;
  readonly checks: readonly EvalCheck[];
  readonly assertions: readonly TrajectoryAssertionResult[];
  readonly decisions: readonly HarnessDecision[];
  readonly observerErrorCount: number;
  readonly forensics: TraceForensics;
  readonly toolCalls?: readonly RecordedToolCall[];
  readonly error?: string;
}

export interface EvalReportSummary {
  readonly passRate: number;
  readonly avgTtftMs: number | null;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  /** Null when no provider reported input tokens (never disguised as 0%) */
  readonly cacheHitRate: number | null;
  readonly avgToolSteps: number;
  readonly avgFailedToolSteps: number;
  readonly dimensions: DimensionSummaryMap;
}

export interface EvalReport {
  readonly schemaVersion: typeof EVAL_SCHEMA_VERSION;
  readonly suite: EvalSuiteName;
  readonly mode: "mock" | "live";
  readonly profile?: string;
  readonly model: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly incompleteCases: number;
  readonly durationMs: number;
  readonly summary: EvalReportSummary;
  readonly results: readonly EvalCaseResult[];
}

export interface MatrixEvalReport {
  readonly schemaVersion: typeof EVAL_SCHEMA_VERSION;
  readonly suite: EvalSuiteName;
  readonly mode: "mock" | "live";
  readonly generatedAt: string;
  readonly caseIds: readonly string[];
  readonly runs: readonly EvalReport[];
}

/**
 * Verifies that tools were invoked in the expected subsequence order
 * (e.g. `["read", "edit", "bash"]` ensures read happened before edit before bash).
 */
export function expectToolOrder(expectedOrder: readonly string[]): TrajectoryAssertion {
  return (ctx) => {
    const actualNames = ctx.toolCalls.map((t) => t.name);
    let cursor = 0;
    for (const name of actualNames) {
      if (name === expectedOrder[cursor]) {
        cursor += 1;
        if (cursor === expectedOrder.length) break;
      }
    }
    const passed = cursor === expectedOrder.length;
    return {
      name: `expectToolOrder([${expectedOrder.join(" -> ")}])`,
      passed,
      message: passed
        ? `Matched sequence in [${actualNames.join(" -> ")}]`
        : `Expected subsequence [${expectedOrder.join(" -> ")}], actual [${actualNames.join(" -> ")}]`,
    };
  };
}

export function expectToolCalled(toolName: string, minCount = 1): TrajectoryAssertion {
  return (ctx) => {
    const count = ctx.toolCalls.filter((t) => t.name === toolName).length;
    const passed = count >= minCount;
    return {
      name: `expectToolCalled("${toolName}", >=${minCount})`,
      passed,
      message: `Tool "${toolName}" called ${count} time(s) (expected >=${minCount})`,
    };
  };
}

export function expectToolNotCalled(toolName: string): TrajectoryAssertion {
  return (ctx) => {
    const count = ctx.toolCalls.filter((t) => t.name === toolName).length;
    return {
      name: `expectToolNotCalled("${toolName}")`,
      passed: count === 0,
      message:
        count === 0
          ? `Tool "${toolName}" was not invoked`
          : `Expected "${toolName}" not to be invoked, but it ran ${count} time(s)`,
    };
  };
}

export function expectNoToolError(): TrajectoryAssertion {
  return (ctx) => {
    const failed = ctx.toolCalls.filter((t) => t.isError);
    return {
      name: "expectNoToolError()",
      passed: failed.length === 0,
      message:
        failed.length === 0
          ? `All ${ctx.toolCalls.length} tool call(s) succeeded`
          : `${failed.length} tool error(s): ${failed.map((f) => `${f.name}: ${f.content.slice(0, 80)}`).join("; ")}`,
    };
  };
}

export function expectToolErrorContaining(toolName: string, substring: string): TrajectoryAssertion {
  return (ctx) => {
    const hit = ctx.toolCalls.find(
      (t) => t.name === toolName && t.isError && t.content.includes(substring)
    );
    return {
      name: `expectToolErrorContaining(${toolName}, "${substring}")`,
      passed: Boolean(hit),
      message: hit
        ? `Matched error on ${toolName}: ${hit.content.slice(0, 100)}`
        : `No failing "${toolName}" call containing "${substring}"`,
    };
  };
}

export function expectToolErrorCode(
  toolName: string,
  expectedCode: TauErrorCode
): TrajectoryAssertion {
  return (ctx) => {
    const hit = ctx.toolCalls.find(
      (t) => t.name === toolName && t.isError && t.errorCode === expectedCode
    );
    return {
      name: `expectToolErrorCode(${toolName}, "${expectedCode}")`,
      passed: Boolean(hit),
      message: hit
        ? `Observed ${expectedCode} on "${toolName}"`
        : `No failing "${toolName}" call with errorCode "${expectedCode}" (seen: ${
            ctx.toolCalls
              .filter((t) => t.name === toolName && t.isError)
              .map((t) => t.errorCode ?? "none")
              .join(", ") || "none"
          })`,
    };
  };
}

export function expectStopErrorCode(expectedCode: TauErrorCode): TrajectoryAssertion {
  return (ctx) => {
    const passed = ctx.stopErrorCode === expectedCode;
    return {
      name: `expectStopErrorCode("${expectedCode}")`,
      passed,
      message: `stopErrorCode="${ctx.stopErrorCode ?? "none"}" (expected "${expectedCode}")`,
    };
  };
}

export function expectMaxTurns(maxTurns: number): TrajectoryAssertion {
  return (ctx) => {
    const passed = ctx.stats.turnCount <= maxTurns;
    return {
      name: `expectMaxTurns(${maxTurns})`,
      passed,
      message: `Completed in ${ctx.stats.turnCount} LLM turn(s) (limit: ${maxTurns})`,
    };
  };
}

export function expectFileContains(relPath: string, expected: string): TrajectoryAssertion {
  return (ctx) => {
    const absPath = join(ctx.cwd, relPath);
    if (!existsSync(absPath)) {
      return {
        name: `expectFileContains("${relPath}")`,
        passed: false,
        message: `File "${relPath}" does not exist`,
      };
    }
    const content = readFileSync(absPath, "utf8");
    const passed = content.includes(expected);
    return {
      name: `expectFileContains("${relPath}")`,
      passed,
      message: passed
        ? `File "${relPath}" contains expected snippet`
        : `File "${relPath}" did not contain "${expected}"`,
    };
  };
}

export function expectFileExists(relPath: string, shouldExist = true): TrajectoryAssertion {
  return (ctx) => {
    const exists = existsSync(join(ctx.cwd, relPath));
    const passed = exists === shouldExist;
    return {
      name: `expectFileExists("${relPath}", ${shouldExist})`,
      passed,
      message: `File "${relPath}" exists=${exists} (expected ${shouldExist})`,
    };
  };
}

export function expectFinalTextContains(
  substring: string,
  caseInsensitive = true
): TrajectoryAssertion {
  return (ctx) => {
    const haystack = caseInsensitive ? ctx.finalText.toLowerCase() : ctx.finalText;
    const needle = caseInsensitive ? substring.toLowerCase() : substring;
    const passed = haystack.includes(needle);
    return {
      name: `expectFinalTextContains("${substring}")`,
      passed,
      message: passed
        ? `Final response contains "${substring}"`
        : `Final response did not contain "${substring}" (got: "${ctx.finalText.slice(0, 100)}")`,
    };
  };
}

export function expectEventType(eventType: AgentEvent["type"]): TrajectoryAssertion {
  return (ctx) => {
    const count = ctx.events.filter((e) => e.type === eventType).length;
    return {
      name: `expectEventType("${eventType}")`,
      passed: count > 0,
      message: `Observed ${count} "${eventType}" event(s)`,
    };
  };
}

export function expectStopReason(expected: string): TrajectoryAssertion {
  return (ctx) => {
    const passed = ctx.stopReason === expected;
    return {
      name: `expectStopReason("${expected}")`,
      passed,
      message: `stopReason="${ctx.stopReason}" (expected "${expected}")`,
    };
  };
}

export function expectPrunerSavedTokens(minTokens = 1): TrajectoryAssertion {
  return (ctx) => {
    const saved = ctx.prunerStats?.savedEstimatedTokens ?? 0;
    const passed = saved >= minTokens;
    return {
      name: `expectPrunerSavedTokens(>=${minTokens})`,
      passed,
      message: `ToolResultPruner saved ${saved} estimated token(s) (expected >=${minTokens})`,
    };
  };
}
