import {
  getTauErrorCode,
  isTauError,
  type ContentBlock,
  type TauErrorCode,
} from "@tau/ai";
import type { ExtensionRegistry } from "../extensions/registry.js";
import {
  normalizeApprovalOutcome,
  type ApprovalHandler,
  type ExecutionMode,
  type PolicyDecision,
  type SecurityPolicy,
  type SessionGrantReaderWriter,
} from "../security/types.js";
import type { DecisionRunEmitter } from "./decision-emitter.js";
import type { DoomLoopDetector } from "./doom-loop.js";
import type { AgentControlQueue } from "./queue.js";
import { executeToolSafely, type AgentTool, type ToolResult } from "./tool.js";
import type { AgentEvent } from "./types.js";

export type ToolUseBlock = Extract<ContentBlock, { type: "tool_use" }>;

export interface DoomWarningInfo {
  readonly toolUseId: string;
  readonly toolName: string;
  readonly count: number;
  readonly message: string;
}

export interface ToolDispatchParams {
  readonly turnId: string;
  readonly toolUses: readonly ToolUseBlock[];
  readonly toolMap: ReadonlyMap<string, AgentTool>;
  readonly cwd: string;
  readonly mode: ExecutionMode;
  readonly signal: AbortSignal;
  readonly securityPolicy: SecurityPolicy;
  readonly approvalHandler?: ApprovalHandler;
  readonly sessionGrants: SessionGrantReaderWriter;
  readonly extensions?: ExtensionRegistry;
  readonly controlQueue: AgentControlQueue;
  readonly doomLoopDetector: DoomLoopDetector | null;
  readonly decisionEmitter: DecisionRunEmitter;
}

export interface ToolDispatchOutcome {
  readonly toolResultBlocks: ContentBlock[];
  readonly abortedInToolLoop: boolean;
  readonly doomHaltMessage?: string;
  readonly doomWarning?: DoomWarningInfo;
  readonly steeredMessage?: string;
}

/**
 * Executes a single already-authorized tool call with extension `before_tool_call`
 * and `after_tool_result` hooks, forwarding live `onProgress` chunks to `onProgress`.
 */
async function executeAuthorizedToolWithHooks(params: {
  readonly toolUse: ToolUseBlock;
  readonly tool: AgentTool | undefined;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly extensions?: ExtensionRegistry;
  readonly onProgress: (chunk: string) => void;
}): Promise<ToolResult> {
  let result: ToolResult;
  const extDecision = params.extensions
    ? await params.extensions.runBeforeToolCall({
        toolName: params.toolUse.name,
        input: params.toolUse.input,
      })
    : { action: "allow" as const };

  if (extDecision.action === "block") {
    result = {
      content: extDecision.reason,
      isError: true,
      errorCode: "APPROVAL_DENIED",
    };
  } else if (!params.tool) {
    result = {
      content: `Unknown tool: "${params.toolUse.name}"`,
      isError: true,
      errorCode: "TOOL_VALIDATION",
    };
  } else {
    result = await executeToolSafely(params.tool, params.toolUse.input, {
      cwd: params.cwd,
      signal: params.signal,
      onProgress: params.onProgress,
    });
  }

  if (params.extensions) {
    result = await params.extensions.runAfterToolResult({
      toolName: params.toolUse.name,
      result,
    });
  }

  return result;
}

/**
 * Bridges callback-based tool progress (`onProgress`) into real-time `AgentEvent` yields.
 */
async function* runAuthorizedToolStreaming(params: {
  readonly toolUse: ToolUseBlock;
  readonly tool: AgentTool | undefined;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly extensions?: ExtensionRegistry;
}): AsyncGenerator<AgentEvent, ToolResult, void> {
  const chunks: string[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  let finalResult: ToolResult = { content: "", isError: false };

  const wake = (): void => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  const execution = executeAuthorizedToolWithHooks({
    ...params,
    onProgress: (chunk) => {
      chunks.push(chunk);
      wake();
    },
  }).then((res) => {
    finalResult = res;
    done = true;
    wake();
  });

  while (!done || chunks.length > 0) {
    if (chunks.length > 0) {
      const chunk = chunks.shift();
      if (chunk !== undefined) {
        yield { type: "tool_progress", toolUseId: params.toolUse.id, chunk };
      }
      continue;
    }
    if (!done) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }

  await execution;
  return finalResult;
}

/**
 * Executes a contiguous batch of policy-allowed readOnly tools concurrently via `Promise.all`
 * while streaming `tool_progress` and `tool_end` events live, and returns final `ToolResult`s
 * strictly ordered to match the input `batch` array.
 */
async function* runReadOnlyBatchConcurrently(
  batch: readonly ToolUseBlock[],
  toolMap: ReadonlyMap<string, AgentTool>,
  ctx: {
    readonly cwd: string;
    readonly signal: AbortSignal;
    readonly extensions?: ExtensionRegistry;
  }
): AsyncGenerator<AgentEvent, ToolResult[], void> {
  const results: Array<ToolResult | undefined> = new Array(batch.length);
  const eventQueue: AgentEvent[] = [];
  let notify: (() => void) | null = null;
  let remaining = batch.length;

  const wake = (): void => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  const pushEvent = (event: AgentEvent): void => {
    eventQueue.push(event);
    wake();
  };

  const runOne = async (slot: number, toolUse: ToolUseBlock): Promise<void> => {
    const startMs = Date.now();
    let result: ToolResult;

    try {
      result = await executeAuthorizedToolWithHooks({
        toolUse,
        tool: toolMap.get(toolUse.name),
        cwd: ctx.cwd,
        signal: ctx.signal,
        ...(ctx.extensions ? { extensions: ctx.extensions } : {}),
        onProgress: (chunk) => {
          pushEvent({ type: "tool_progress", toolUseId: toolUse.id, chunk });
        },
      });
    } catch (err) {
      result = {
        content: `Tool "${toolUse.name}" failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        errorCode: getTauErrorCode(err) ?? "TOOL_EXECUTION",
      };
    }

    results[slot] = result;
    const durationMs = Date.now() - startMs;
    pushEvent({
      type: "tool_end",
      toolUseId: toolUse.id,
      name: toolUse.name,
      result,
      durationMs,
    });
    remaining -= 1;
    wake();
  };

  const allDone = Promise.all(batch.map((item, slot) => runOne(slot, item)));

  while (remaining > 0 || eventQueue.length > 0) {
    if (eventQueue.length > 0) {
      const ev = eventQueue.shift();
      if (ev) {
        yield ev;
      }
      continue;
    }
    if (remaining > 0) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }

  await allDone;
  return results.map(
    (r) =>
      r ?? {
        content: "Concurrent tool execution produced no result.",
        isError: true,
        errorCode: "TOOL_EXECUTION",
      }
  );
}

/**
 * Dispatches all `tool_use` blocks in a turn with:
 * - Strict pre-dispatch precedence (`abort > doom_loop > steer`)
 * - Single-pass security policy caching (no duplicate evaluation on single read-only tools)
 * - Lazy diff-preview skipping when `workspace:write` is already granted or no approval UI exists
 * - Concurrent execution for adjacent policy-allowed read-only tool batches
 * - Synthetic error `tool_result` synthesis for skipped tools so LLM protocol invariants hold
 */
export async function* dispatchTurnToolCalls(
  params: ToolDispatchParams
): AsyncGenerator<AgentEvent, ToolDispatchOutcome, void> {
  const {
    turnId,
    toolUses,
    toolMap,
    cwd,
    mode,
    signal,
    securityPolicy,
    approvalHandler,
    sessionGrants,
    extensions,
    controlQueue,
    doomLoopDetector,
    decisionEmitter,
  } = params;

  const toolResultBlocks: ContentBlock[] = [];
  const prefetchedDecisions = new Map<string, PolicyDecision>();
  let steeredMessage: string | undefined;
  let doomWarning: DoomWarningInfo | undefined;
  let doomHaltMessage: string | undefined;
  let abortedInToolLoop = false;

  const evaluatePolicyOnce = async (toolUse: ToolUseBlock): Promise<PolicyDecision> => {
    const cached = prefetchedDecisions.get(toolUse.id);
    if (cached) {
      prefetchedDecisions.delete(toolUse.id);
      return cached;
    }
    const tool = toolMap.get(toolUse.name);
    const isFileWrite = toolUse.name === "write" || toolUse.name === "edit";
    const skipDiffPreview =
      isFileWrite &&
      (mode === "plan" || !approvalHandler || sessionGrants.has("workspace:write"));

    return securityPolicy.evaluate({
      toolName: toolUse.name,
      input: toolUse.input,
      cwd,
      mode,
      ...(tool?.readOnly !== undefined ? { toolReadOnly: tool.readOnly } : {}),
      ...(skipDiffPreview ? { skipDiffPreview: true } : {}),
    });
  };

  const isConcurrentReadOnlyEligible = async (tu: ToolUseBlock): Promise<boolean> => {
    const t = toolMap.get(tu.name);
    if (!t || t.readOnly !== true) {
      return false;
    }
    const decision = await securityPolicy.evaluate({
      toolName: tu.name,
      input: tu.input,
      cwd,
      toolReadOnly: true,
      mode,
    });
    prefetchedDecisions.set(tu.id, decision);
    return decision.action === "allow";
  };

  const observeDoomLoop = (
    toolUseId: string,
    toolName: string,
    input: Record<string, unknown>,
    isError: boolean
  ): void => {
    if (!doomLoopDetector) return;
    const decision = doomLoopDetector.observe({ toolName, input, isError });
    if (decision.action === "halt" && decision.message) {
      doomHaltMessage = decision.message;
      decisionEmitter.emit(turnId, {
        kind: "loop",
        toolUseId,
        toolName,
        source: "streak",
        action: "halt",
        count: decision.count,
      });
    } else if (decision.action === "warn" && decision.message) {
      doomWarning = {
        toolUseId,
        toolName,
        count: decision.count,
        message: decision.message,
      };
      decisionEmitter.emit(turnId, {
        kind: "loop",
        toolUseId,
        toolName,
        source: "streak",
        action: "warn",
        count: decision.count,
      });
    }
  };

  const skipRemainingTools = (
    startIndex: number,
    reason: "abort" | "steer" | "halt"
  ): string[] => {
    const skippedIds: string[] = [];
    const content =
      reason === "abort"
        ? "Skipped due to user abort"
        : reason === "halt"
          ? "Skipped due to doom-loop halt"
          : "Skipped due to user steering";
    for (let j = startIndex; j < toolUses.length; j++) {
      const skipped = toolUses[j];
      if (!skipped) continue;
      skippedIds.push(skipped.id);
      toolResultBlocks.push({
        type: "tool_result",
        toolUseId: skipped.id,
        content,
        isError: true,
      });
      decisionEmitter.emit(turnId, {
        kind: "skipped",
        toolUseId: skipped.id,
        toolName: skipped.name,
        reason,
      });
    }
    return skippedIds;
  };

  let i = 0;
  while (i < toolUses.length) {
    const toolUse = toolUses[i];
    if (!toolUse) {
      i++;
      continue;
    }

    // Unified pre-dispatch gate with strict precedence: abort > doom_loop > steer
    if (signal.aborted) {
      abortedInToolLoop = true;
      skipRemainingTools(i, "abort");
      break;
    }

    if (doomHaltMessage !== undefined) {
      skipRemainingTools(i, "halt");
      break;
    }

    const drainedSteer = controlQueue.drainSteer();
    if (drainedSteer !== undefined) {
      steeredMessage = drainedSteer;
      const skippedToolIds = skipRemainingTools(i, "steer");
      yield { type: "steered", skippedToolIds, message: steeredMessage };
      break;
    }

    // Collect maximal contiguous run of policy-allowed readOnly tools for concurrent execution
    let batchEnd = i;
    while (batchEnd < toolUses.length) {
      const candidate = toolUses[batchEnd];
      if (!candidate || !(await isConcurrentReadOnlyEligible(candidate))) {
        break;
      }
      batchEnd++;
    }

    const batchSize = batchEnd - i;
    if (batchSize >= 2) {
      const batch = toolUses.slice(i, batchEnd);
      for (const item of batch) {
        prefetchedDecisions.delete(item.id);
        yield {
          type: "tool_start",
          toolUseId: item.id,
          name: item.name,
          input: item.input,
        };
      }

      const batchResults = yield* runReadOnlyBatchConcurrently(batch, toolMap, {
        cwd,
        signal,
        ...(extensions ? { extensions } : {}),
      });

      for (let slot = 0; slot < batch.length; slot++) {
        const item = batch[slot];
        const res = batchResults[slot];
        if (!item || !res) continue;
        toolResultBlocks.push({
          type: "tool_result",
          toolUseId: item.id,
          content: res.content,
          isError: res.isError ?? false,
        });
        observeDoomLoop(item.id, item.name, item.input, res.isError ?? false);
      }

      i = batchEnd;
      continue;
    }

    yield {
      type: "tool_start",
      toolUseId: toolUse.id,
      name: toolUse.name,
      input: toolUse.input,
    };

    const startMs = Date.now();
    let result: ToolResult;

    const tool = toolMap.get(toolUse.name);
    const policyDecision = await evaluatePolicyOnce(toolUse);

    if (policyDecision.action === "deny") {
      result = {
        content: `[SECURITY BLOCKED] ${policyDecision.reason}`,
        isError: true,
        errorCode: "SECURITY_HARD_DENY",
      };
      if (extensions) {
        result = await extensions.runAfterToolResult({ toolName: toolUse.name, result });
      }
    } else {
      let approved = true;
      let denialMessage = "";
      let denialErrorCode: TauErrorCode = "APPROVAL_DENIED";

      if (policyDecision.action === "ask") {
        const grantKey = policyDecision.request.grantKey;
        if (grantKey && sessionGrants.has(grantKey)) {
          approved = true;
        } else if (!approvalHandler) {
          approved = false;
          denialErrorCode = "SECURITY_HARD_DENY";
          denialMessage = `[SECURITY BLOCKED] ${policyDecision.request.reason} (Fail-Closed: no approval handler configured).`;
        } else {
          try {
            const rawDecision = await approvalHandler(policyDecision.request, signal);
            const outcome = normalizeApprovalOutcome(rawDecision);
            if (signal.aborted) {
              approved = false;
              denialErrorCode = "ABORTED";
              denialMessage = `[ABORTED] ${policyDecision.request.summary}: approval cancelled because the run was aborted.`;
            } else if (outcome === "deny") {
              approved = false;
              denialErrorCode = "APPROVAL_DENIED";
              denialMessage = `[APPROVAL DENIED] ${policyDecision.request.summary}: user denied approval. Stop and ask the user how to proceed instead of trying alternative commands or workarounds for the same goal.`;
            } else if (outcome === "allow_session" && grantKey) {
              sessionGrants.grant(grantKey);
            }
          } catch (err) {
            approved = false;
            if (isTauError(err, "APPROVAL_TIMEOUT")) {
              denialErrorCode = "APPROVAL_TIMEOUT";
              denialMessage = `[APPROVAL TIMEOUT] ${policyDecision.request.summary}: approval request timed out (Fail-Closed).`;
            } else {
              denialErrorCode = getTauErrorCode(err) ?? "SECURITY_HARD_DENY";
              denialMessage = `[SECURITY BLOCKED] Approval handler failed (Fail-Closed): ${
                err instanceof Error ? err.message : String(err)
              }`;
            }
          }
        }
      }

      if (!approved) {
        result = {
          content: denialMessage,
          isError: true,
          errorCode: denialErrorCode,
        };
        if (extensions) {
          result = await extensions.runAfterToolResult({ toolName: toolUse.name, result });
        }
      } else {
        result = yield* runAuthorizedToolStreaming({
          toolUse,
          tool,
          cwd,
          signal,
          ...(extensions ? { extensions } : {}),
        });
      }
    }

    const durationMs = Date.now() - startMs;
    yield {
      type: "tool_end",
      toolUseId: toolUse.id,
      name: toolUse.name,
      result,
      durationMs,
    };

    toolResultBlocks.push({
      type: "tool_result",
      toolUseId: toolUse.id,
      content: result.content,
      isError: result.isError ?? false,
    });
    if (!signal.aborted && result.errorCode !== "ABORTED") {
      observeDoomLoop(toolUse.id, toolUse.name, toolUse.input, result.isError ?? false);
    }
    i++;
  }

  return {
    toolResultBlocks,
    abortedInToolLoop,
    ...(doomHaltMessage !== undefined ? { doomHaltMessage } : {}),
    ...(doomWarning !== undefined ? { doomWarning } : {}),
    ...(steeredMessage !== undefined ? { steeredMessage } : {}),
  };
}
