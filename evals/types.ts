import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "../src/ai/types.js";
import type { AgentEvent } from "../src/core/types.js";
import type { SessionStats } from "../src/observability/types.js";

export interface RecordedToolCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly content: string;
  readonly isError: boolean;
  readonly durationMs: number;
}

export interface TrajectoryContext {
  readonly cwd: string;
  readonly events: readonly AgentEvent[];
  readonly toolCalls: readonly RecordedToolCall[];
  readonly finalText: string;
  readonly stopReason: string;
  readonly stats: SessionStats;
}

export interface TrajectoryAssertionResult {
  readonly name: string;
  readonly passed: boolean;
  readonly message: string;
}

export type TrajectoryAssertion = (ctx: TrajectoryContext) => TrajectoryAssertionResult;

export interface EvalCase {
  readonly id: string;
  readonly description: string;
  readonly prompt: string;
  readonly maxTurns?: number;
  readonly approvalPolicy?: "allow_once" | "deny";
  readonly setup: (cwd: string) => void | Promise<void>;
  /** Recorded assistant turns used by ReplayProvider in deterministic `--mock` mode */
  readonly mockTurns: ReadonlyArray<Extract<Message, { role: "assistant" }>>;
  /** Optional mid-run steering trigger when a specific tool starts */
  readonly steerOnToolCall?: {
    readonly toolName: string;
    readonly message: string;
  };
  readonly assertions: readonly TrajectoryAssertion[];
}

export interface EvalCaseResult {
  readonly id: string;
  readonly description: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly stats: SessionStats;
  readonly stopReason: string;
  readonly assertions: readonly TrajectoryAssertionResult[];
  readonly toolCalls?: readonly RecordedToolCall[];
  readonly error?: string;
}

export interface EvalReport {
  readonly mode: "mock" | "live";
  readonly model: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly durationMs: number;
  readonly results: readonly EvalCaseResult[];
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
