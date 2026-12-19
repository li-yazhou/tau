import type { LLMProvider, Message, TauErrorCode } from "@tau/ai";
import {
  getTauErrorCode,
  ReplayProvider,
  SessionTracer,
  TauAgent,
  type AgentEvent,
  type HarnessDecision,
  type PrunerStats,
  type SessionStats,
} from "@tau/core";
import {
  createBashTool,
  createToolResultExternalizer,
  editTool,
  globTool,
  grepTool,
  LocalExecutor,
  readTool,
  writeTool,
} from "@tau/agent";
import type {
  EvalRunIdentity,
  EvalTargetAdapter,
  EvalTelemetry,
  EvalTrace,
} from "../core/types.js";
import type { EvalCase, EvalCaseSetupResult, RecordedToolCall } from "../types.js";

export interface TauAdapterRunInput {
  readonly evalCase: EvalCase;
  readonly mode: "mock" | "live";
  readonly identity: EvalRunIdentity;
  readonly provider?: LLMProvider;
  readonly profile?: string;
}

export interface TauEvalTrace extends EvalTrace<HarnessDecision> {
  readonly events: readonly AgentEvent[];
  readonly toolCalls: readonly RecordedToolCall[];
  readonly messages: readonly Message[];
  readonly stats: SessionStats;
  readonly prunerStats?: PrunerStats;
  readonly stopErrorCode?: TauErrorCode;
  readonly setupState?: Record<string, unknown>;
  readonly teardown?: () => void | Promise<void>;
}

function toEvalTelemetry(stats: SessionStats): EvalTelemetry {
  const hasTokenUsage = stats.inputTokens > 0 || stats.outputTokens > 0;
  return {
    turnCount: stats.turnCount,
    toolCallCount: stats.toolCallCount,
    toolErrorCount: stats.toolErrorCount,
    avgTtftMs: stats.avgTtftMs,
    inputTokens: hasTokenUsage ? stats.inputTokens : null,
    outputTokens: hasTokenUsage ? stats.outputTokens : null,
    cacheReadTokens: stats.inputTokens > 0 ? stats.cacheReadTokens : null,
    cacheHitRate: stats.inputTokens > 0 ? stats.cacheHitRate : null,
  };
}

/**
 * Tau implementation of `EvalTargetAdapter`: drives `TauAgent`, captures `onDecision`
 * mechanism events and `SessionTracer` telemetry, and outputs a standard `TauEvalTrace`.
 */
export class TauTargetAdapter implements EvalTargetAdapter<TauAdapterRunInput, TauEvalTrace> {
  readonly name = "tau";

  async runCase(
    input: TauAdapterRunInput,
    workspaceDir: string,
    signal?: AbortSignal
  ): Promise<TauEvalTrace> {
    const startMs = Date.now();
    const { evalCase, mode, identity } = input;
    const tracer = new SessionTracer({
      sessionId: `eval:${evalCase.id}`,
      model: identity.model,
    });

    let setupResult: EvalCaseSetupResult | void = undefined;
    const decisions: HarnessDecision[] = [];
    const events: AgentEvent[] = [];
    const toolCalls: RecordedToolCall[] = [];
    let agentRef: TauAgent | null = null;
    try {
      setupResult = await evalCase.setup(workspaceDir, {
        cwd: workspaceDir,
        mode,
        ...(input.provider ? { provider: input.provider } : {}),
        model: identity.model,
      });

      const provider =
        mode === "mock"
          ? new ReplayProvider(evalCase.mockTurns)
          : input.provider;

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
              externalizer: createToolResultExternalizer(workspaceDir),
              ...(evalCase.pruner ?? {}),
            };

      const customOnDecision = setupResult?.onDecision;

      const agent = new TauAgent({
        provider,
        model: identity.model,
        ...(input.profile ? { profile: input.profile } : {}),
        cwd: workspaceDir,
        tools,
        maxTurns: evalCase.maxTurns ?? 8,
        mode: evalCase.executionMode ?? "code",
        pruner: prunerConfig,
        ...(setupResult?.compactor ? { compactor: setupResult.compactor } : {}),
        ...(evalCase.doomLoop !== undefined ? { doomLoop: evalCase.doomLoop } : {}),
        security: {
          onApproval:
            setupResult?.onApproval ??
            evalCase.onApproval ??
            (async () => approvalOutcome),
        },
        onDecision: (decision) => {
          decisions.push(decision);
          customOnDecision?.(decision);
        },
        systemPrompt:
          evalCase.systemPrompt ??
          "You are Tau running in an automated coding evaluation workspace. Use glob/grep/read before edit, verify changes with bash when requested, and respect all safety policies.",
      });
      agentRef = agent;

      const pendingInputs = new Map<string, Record<string, unknown>>();
      let stopReason = "unknown";
      let stopErrorCode: TauErrorCode | undefined;
      let steeredOnce = false;

      const promptText = setupResult?.prompt ?? evalCase.prompt;
      for await (const event of agent.run(promptText, signal)) {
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
            toolUseId: event.toolUseId,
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
      const decisionReport = agent.getLastDecisionReport();

      return {
        identity,
        cwd: workspaceDir,
        finalText,
        stopReason,
        ...(stopErrorCode ? { stopErrorCode } : {}),
        events,
        toolCalls,
        messages,
        stats,
        telemetry: toEvalTelemetry(stats),
        ...(prunerStats ? { prunerStats } : {}),
        decisions,
        observerErrorCount: decisionReport.observerErrorCount,
        durationMs: Date.now() - startMs,
        ...(setupResult?.state ? { setupState: setupResult.state } : {}),
        ...(setupResult?.teardown ? { teardown: setupResult.teardown } : {}),
      };
    } catch (err) {
      const errCode = getTauErrorCode(err);
      const stats = tracer.getStats();
      const partialMessages = agentRef?.getMessages() ?? [];
      const prunerStats = agentRef?.getPruner()?.getStats();
      const decisionReport = agentRef?.getLastDecisionReport();
      return {
        identity,
        cwd: workspaceDir,
        finalText: "",
        stopReason: "error",
        ...(errCode ? { stopErrorCode: errCode } : {}),
        events,
        toolCalls,
        messages: partialMessages,
        stats,
        telemetry: toEvalTelemetry(stats),
        ...(prunerStats ? { prunerStats } : {}),
        decisions,
        observerErrorCount: decisionReport?.observerErrorCount ?? 0,
        durationMs: Date.now() - startMs,
        runtimeError: err instanceof Error ? err.message : String(err),
        ...(setupResult?.state ? { setupState: setupResult.state } : {}),
        ...(setupResult?.teardown ? { teardown: setupResult.teardown } : {}),
      };
    }
  }
}
