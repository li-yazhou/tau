import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { LLMProvider, TauErrorCode, TokenUsage } from "@tau/ai";
import {
  composeSystemPromptWithSections,
  DefaultSecurityPolicy,
  getTauErrorCode,
  loadProjectContext,
  SessionTracer,
  TAU_VERSION,
  TauAgent,
  warmupBashAstParser,
  type AgentTool,
  type ApprovalHandler,
  type ApprovalRequest,
  type ExecutionMode,
  type HarnessDecision,
  type SecurityEnvironmentProfile,
  type SessionCompactor,
} from "@tau/core";
import {
  createToolResultExternalizer,
  discoverSkills,
  resolveRuntimeConfig,
  TodoStore,
} from "@tau/agent";
import { resolveTauRepoRoot } from "../runtime-paths.js";
import {
  createStandardToolSet,
  createSurfaceCompactor,
  createSurfaceExtensionsAndMcp,
} from "../surface-runtime.js";

export type PipeOutputFormat = "text" | "json";

export interface PipeToolCallRecord {
  readonly toolUseId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly isError: boolean;
  readonly errorCode?: TauErrorCode;
  readonly durationMs: number;
  readonly outputPreview: string;
  /** Full un-truncated tool result content (used for ATIF / trajectory export). */
  readonly output?: string;
  readonly details?: Record<string, unknown>;
}

export interface PipeTurnRecord {
  readonly turnIndex: number;
  readonly turnId: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly ttftMs: number | null;
  readonly totalMs: number;
  readonly model: string;
  readonly thinking: string;
  readonly text: string;
  readonly toolCalls: readonly PipeToolCallRecord[];
  readonly usage?: TokenUsage;
  readonly cacheHitRate?: number | null;
}

export interface PipeTraceArtifact {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly agent: {
    readonly name: "tau";
    readonly version: string;
  };
  readonly cwd: string;
  readonly mode: ExecutionMode;
  readonly environmentProfile: SecurityEnvironmentProfile;
  readonly model: string;
  readonly provider?: string;
  readonly profile?: string;
  readonly prompt: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stopReason: PipeRunResult["stopReason"] | "running";
  readonly durationMs: number;
  readonly usage: TokenUsage;
  readonly turns: readonly PipeTurnRecord[];
  readonly decisions: readonly HarnessDecision[];
  readonly observerErrorCount: number;
  readonly deniedApprovals: readonly PipeDeniedApprovalRecord[];
  readonly error?: string;
  readonly errorCode?: TauErrorCode;
}

export interface PipeDeniedApprovalRecord {
  readonly toolName: string;
  readonly riskLevel: ApprovalRequest["riskLevel"];
  readonly summary: string;
  readonly reason: string;
}

export interface PipeRunResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly text: string;
  readonly stopReason: "completed" | "aborted" | "max_turns" | "doom_loop" | "error";
  readonly mode: ExecutionMode;
  readonly model: string;
  readonly profile?: string;
  readonly toolCalls: readonly PipeToolCallRecord[];
  readonly deniedApprovals: readonly PipeDeniedApprovalRecord[];
  readonly usage: TokenUsage;
  readonly durationMs: number;
  readonly turns?: readonly PipeTurnRecord[];
  readonly decisions?: readonly HarnessDecision[];
  readonly traceFile?: string;
  readonly error?: string;
  readonly errorCode?: TauErrorCode;
}

export interface PipeRunOptions {
  /** Prompt passed via `-p "<prompt>"` */
  readonly prompt?: string;
  /** Pre-read stdin text (when omitted, reads from `stdin` if non-TTY) */
  readonly stdinText?: string;
  /** Readable stream for piped stdin (defaults to `process.stdin`) */
  readonly stdin?: Readable & { readonly isTTY?: boolean };
  /** Output format: clean text or structured JSON on stdout (default: "text") */
  readonly outputFormat?: PipeOutputFormat;
  /** Execution mode: "code" (default) or "plan" (strict read-only) */
  readonly mode?: ExecutionMode;
  /** Optional profile name or direct model ID override */
  readonly model?: string;
  /** Auto-approve L2 actions in non-interactive mode */
  readonly yes?: boolean;
  /** Explicit container harness mode (for ephemeral Docker/Harbor sandboxes only) */
  readonly container?: boolean;
  /** Optional path to write the complete structured `PipeTraceArtifact` JSON (ATIF-ready) */
  readonly traceOut?: string;
  /** Working directory (defaults to `process.cwd()`) */
  readonly cwd?: string;
  /** Output streams (defaults to `process.stdout` / `process.stderr`) */
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  /** Optional max turns (defaults to `TAU_MAX_TURNS` or TauAgent default) */
  readonly maxTurns?: number;
  /** Optional cancellation signal */
  readonly signal?: AbortSignal;
  /** Dependency-injection hooks for deterministic tests */
  readonly provider?: LLMProvider;
  readonly tools?: readonly AgentTool[];
  readonly skipExtensions?: boolean;
  readonly skipMcp?: boolean;
}

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_PREVIEW_CHARS = 500;
const STDIN_PROBE_TIMEOUT_MS = 50;

/**
 * Probes an open non-TTY stdin stream briefly when `-p "<prompt>"` was already supplied.
 * - If piped data or EOF arrives immediately (e.g. `git diff | tau -p "review"`), reads all data to EOF.
 * - If stdin is an idle open pipe (common in container/Python subprocess runners), returns `""` without hanging.
 */
async function readPipedStdinNonBlocking(
  stream: Readable & { readonly isTTY?: boolean },
  maxBytes: number = MAX_STDIN_BYTES
): Promise<string> {
  if (stream.isTTY || stream.readableEnded) {
    return "";
  }
  if (stream.readableLength > 0) {
    return readPipedStdin(stream, maxBytes);
  }

  const ready = await new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const finish = (hasData: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("readable", onReadable);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onEnd);
      resolveProbe(hasData);
    };
    const onReadable = (): void => finish(true);
    const onEnd = (): void => finish(false);
    const timer = setTimeout(() => finish(false), STDIN_PROBE_TIMEOUT_MS);
    timer.unref?.();
    stream.once("readable", onReadable);
    stream.once("end", onEnd);
    stream.once("close", onEnd);
    stream.once("error", onEnd);
  });

  if (!ready) {
    return "";
  }
  return readPipedStdin(stream, maxBytes);
}

/**
 * Reads a piped non-TTY stream into a UTF-8 string with a defensive byte cap.
 */
export async function readPipedStdin(
  stream: Readable & { readonly isTTY?: boolean },
  maxBytes: number = MAX_STDIN_BYTES
): Promise<string> {
  if (stream.isTTY) {
    return "";
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    if (total + buf.length > maxBytes) {
      const remaining = Math.max(0, maxBytes - total);
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
      }
      total = maxBytes;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Combines explicit `-p` prompt text and optional piped stdin content into a single prompt.
 */
export function composePipePrompt(promptArg?: string, stdinText?: string): string {
  const cleanPrompt = promptArg?.trim() ?? "";
  const cleanStdin = stdinText?.trim() ?? "";

  if (cleanPrompt && cleanStdin) {
    return `<stdin>\n${cleanStdin}\n</stdin>\n\n${cleanPrompt}`;
  }
  if (cleanPrompt) {
    return cleanPrompt;
  }
  return cleanStdin;
}

/**
 * Runs a single non-interactive Tau prompt suitable for shell scripts and Unix pipes
 * (`tau -p "..."` or `git diff | tau -p "review this patch"`).
 *
 * - Keeps `stdout` strictly clean for text or JSON output (all diagnostics/warnings go to `stderr`).
 * - Fail-Closed by default: L2 actions are denied unless `--yes` is explicitly passed.
 * - L3 red lines (physical deletion, protected paths) and sandbox boundaries are NEVER bypassed.
 */
export async function runPipePrompt(options: PipeRunOptions): Promise<PipeRunResult> {
  const startMs = Date.now();
  const cwd = resolve(options.cwd ?? process.cwd());
  const outputFormat: PipeOutputFormat = options.outputFormat ?? "text";
  const mode: ExecutionMode = options.mode ?? "code";
  const autoApproveL2 = options.yes === true;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const stdinStream = options.stdin ?? process.stdin;

  const logStderr = (msg: string): void => {
    if (!stderr.writableEnded) {
      stderr.write(`${msg}\n`);
    }
  };

  const containerMode =
    options.container === true || process.env["TAU_CONTAINER_HARNESS"] === "1";
  const environmentProfile: SecurityEnvironmentProfile = containerMode ? "container" : "host";
  const sessionId = `pipe_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const envMaxTurnsRaw = process.env["TAU_MAX_TURNS"]?.trim();
  const parsedEnvMaxTurns =
    envMaxTurnsRaw && /^\d+$/.test(envMaxTurnsRaw) ? Number.parseInt(envMaxTurnsRaw, 10) : undefined;
  const effectiveMaxTurns =
    options.maxTurns ?? (parsedEnvMaxTurns && parsedEnvMaxTurns > 0 ? parsedEnvMaxTurns : undefined);

  const hasExplicitPrompt =
    options.prompt !== undefined && options.prompt.trim().length > 0 && options.prompt.trim() !== "-";
  const promptArg = options.prompt?.trim() === "-" ? undefined : options.prompt;
  const stdinText =
    options.stdinText !== undefined
      ? options.stdinText
      : hasExplicitPrompt
        ? await readPipedStdinNonBlocking(stdinStream)
        : await readPipedStdin(stdinStream);
  const fullPrompt = composePipePrompt(promptArg, stdinText);

  const resolvedTracePath = options.traceOut ? resolve(cwd, options.traceOut) : undefined;
  let traceWriteChain: Promise<void> = Promise.resolve();

  const writeTraceArtifactAtomic = async (
    artifact: PipeTraceArtifact
  ): Promise<string | undefined> => {
    if (!resolvedTracePath) return undefined;
    const outPath = resolvedTracePath;
    const tmpPath = `${outPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    await mkdir(dirname(outPath), { recursive: true });
    try {
      await writeFile(tmpPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
      await rename(tmpPath, outPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
    return outPath;
  };

  const writeTraceArtifactSyncBestEffort = (artifact: PipeTraceArtifact): void => {
    if (!resolvedTracePath) return;
    const outPath = resolvedTracePath;
    const tmpPath = `${outPath}.tmp.${process.pid}.sig`;
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(tmpPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
      renameSync(tmpPath, outPath);
    } catch {
      // Best-effort snapshot on process termination signals
    }
  };

  const scheduleIncrementalTraceWrite = (artifact: PipeTraceArtifact): void => {
    if (!resolvedTracePath) return;
    traceWriteChain = traceWriteChain
      .then(async () => {
        await writeTraceArtifactAtomic(artifact);
      })
      .catch(() => {
        // Incremental flush errors must not abort the agent run; final write still reports errors
      });
  };

  const writeTraceArtifact = async (artifact: PipeTraceArtifact): Promise<string | undefined> => {
    if (!resolvedTracePath) return undefined;
    await traceWriteChain;
    return writeTraceArtifactAtomic(artifact);
  };

  if (!fullPrompt) {
    const error = "No prompt provided. Pass `-p \"<prompt>\"` or pipe content via stdin.";
    const result: PipeRunResult = {
      ok: false,
      exitCode: 2,
      text: "",
      stopReason: "error",
      mode,
      model: options.model ?? "unknown",
      toolCalls: [],
      deniedApprovals: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs: Date.now() - startMs,
      error,
    };
    if (outputFormat === "json") {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      logStderr(`[tau] ${error}`);
    }
    return result;
  }

  void warmupBashAstParser().catch(() => {});

  // Scope container env flags cleanly to this run when requested via `--container`
  const prevContainerEnv = process.env["TAU_CONTAINER_HARNESS"];
  const prevPathAccessEnv = process.env["TAU_PATH_ACCESS"];
  if (options.container === true) {
    process.env["TAU_CONTAINER_HARNESS"] = "1";
    if (!process.env["TAU_PATH_ACCESS"]) {
      process.env["TAU_PATH_ACCESS"] = "unrestricted";
    }
  }

  let activeProvider: LLMProvider;
  let activeModel: string = options.model ?? "unknown";
  let activeProviderLabel: string | undefined;
  let activeProfile: string | undefined;
  let activeReasoningEffort: "low" | "medium" | "high" | undefined;
  let activeContextWindow: number | undefined;
  let compactor: SessionCompactor | undefined;
  let exploreModelConfig:
    | { provider: LLMProvider; model: string; reasoningEffort?: "low" | "medium" | "high" }
    | undefined;

  let disposeExtMcp: (() => Promise<void>) | null = null;
  let tracer: SessionTracer | null = null;
  const deniedApprovals: PipeDeniedApprovalRecord[] = [];
  const decisions: HarnessDecision[] = [];
  const turns: PipeTurnRecord[] = [];
  const toolCalls: PipeToolCallRecord[] = [];

  try {
    if (options.provider) {
      activeProvider = options.provider;
      activeModel = options.model ?? "injected-provider";
      activeProviderLabel = options.provider.name;
    } else {
      const repoRoot = resolveTauRepoRoot();
      const runtime = resolveRuntimeConfig({
        cwd,
        ...(repoRoot ? { fallbackEnvDirs: [repoRoot] } : {}),
        onRetry: ({ attempt, maxRetries, delayMs, error, profile }) => {
          logStderr(
            `[tau] LLM retry (${profile}) ${attempt}/${maxRetries} in ${delayMs}ms: ${error.message}`
          );
        },
        onWarning: (msg) => logStderr(`[tau] ${msg}`),
      });

      const selected = options.model
        ? runtime.models.resolveOrOverrideModel(options.model)
        : runtime.defaultModel;

      activeProvider = selected.provider;
      activeModel = selected.model;
      activeProviderLabel = selected.providerLabel;
      activeProfile = selected.profile;
      activeReasoningEffort = selected.reasoningEffort;
      activeContextWindow = selected.contextWindow;
      compactor = createSurfaceCompactor(runtime.compactModel, {
        contextWindow: activeContextWindow,
      });
      exploreModelConfig = runtime.exploreModel;
    }

    const extBundle = await createSurfaceExtensionsAndMcp({
      cwd,
      ...(options.skipExtensions ? { skipExtensions: true } : {}),
      ...(options.skipMcp ? { skipMcp: true } : {}),
      onHookError: (event, err) => {
        logStderr(
          `[tau] extension error in ${event}: ${err instanceof Error ? err.message : String(err)}`
        );
      },
      onExtensionWarning: (message, filePath) =>
        logStderr(
          filePath
            ? `[tau] extension warning (${filePath}): ${message}`
            : `[tau] extension warning: ${message}`
        ),
      onExtensionError: (filePath, err) =>
        logStderr(
          `[tau] extension load failed (${filePath}): ${err instanceof Error ? err.message : String(err)}`
        ),
      onMcpWarning: (msg) => logStderr(msg),
      onMcpError: (serverName, err) =>
        logStderr(
          `[tau] mcp connect failed (${serverName}): ${err instanceof Error ? err.message : String(err)}`
        ),
    });
    const extensions = extBundle.extensions;
    disposeExtMcp = extBundle.dispose;

    const onApproval: ApprovalHandler = async (req) => {
      if (autoApproveL2) {
        return "allow_once";
      }
      deniedApprovals.push({
        toolName: req.toolName,
        riskLevel: req.riskLevel,
        summary: req.summary,
        reason: req.reason,
      });
      logStderr(
        `[tau] Denied ${req.toolName} (${req.summary}) in non-interactive mode (Fail-Closed). Re-run with --yes to approve L2 actions, or --mode plan for read-only analysis.`
      );
      return "deny";
    };

    tracer = new SessionTracer({
      sessionId,
      model: activeModel,
    });

    const projectContext = loadProjectContext(cwd);
    const skillRegistry = discoverSkills(cwd);

    const tools: AgentTool[] = options.tools
      ? [...options.tools]
      : createStandardToolSet({
          cwd,
          ...(containerMode
            ? { sandboxMode: "none", containerMode: true, includeWebTools: false }
            : {
                todoStore: new TodoStore(),
                ...(exploreModelConfig ? { exploreModel: exploreModelConfig } : {}),
              }),
          skillRegistry,
          onWarning: (msg) => logStderr(msg),
        }).tools;

    const basePrompt = containerMode
      ? "You are tau running in non-interactive container mode (-p). Be concise and direct. Work efficiently inside the container: run independent read-only tool calls in parallel and batch related inspection, build, or test commands in bash when helpful. Verify your solution with targeted real commands covering key requirements and edge cases, then stop immediately once verified—avoid redundant re-checks."
      : "You are tau running in non-interactive CLI pipe mode (-p). Be concise, accurate, and directly answer the user's request. Prefer read/glob/grep over bash for inspection. Safety policy: physical file deletion is permanently forbidden—never attempt rm, unlink, rmdir, or git clean.";
    const composed = composeSystemPromptWithSections({
      basePrompt,
      projectContext,
      skillsIndex: skillRegistry.buildPromptIndex(),
    });

    const securityPolicy = containerMode
      ? new DefaultSecurityPolicy({
          environmentProfile: "container",
          pathAccess:
            process.env["TAU_PATH_ACCESS"] === "workspace" ? "workspace" : "unrestricted",
        })
      : undefined;

    const agent = new TauAgent({
      provider: activeProvider,
      model: activeModel,
      ...(activeProviderLabel ? { providerLabel: activeProviderLabel } : {}),
      ...(activeProfile ? { profile: activeProfile } : {}),
      ...(activeReasoningEffort ? { reasoningEffort: activeReasoningEffort } : {}),
      ...(activeContextWindow !== undefined ? { contextWindow: activeContextWindow } : {}),
      cwd,
      tools,
      mode,
      ...(effectiveMaxTurns !== undefined ? { maxTurns: effectiveMaxTurns } : {}),
      ...(compactor ? { compactor } : {}),
      pruner: {
        externalizer: createToolResultExternalizer(cwd),
      },
      extensions,
      security: {
        ...(securityPolicy ? { policy: securityPolicy } : {}),
        onApproval,
      },
      onDecision: (decision) => {
        decisions.push(decision);
      },
      systemPrompt: composed.prompt,
      systemPromptSections: composed.sections,
    });

    const pendingInputs = new Map<string, Record<string, unknown>>();
    let accumulatedText = "";
    let streamedTextChunks = 0;
    let stopReason: PipeRunResult["stopReason"] = "completed";
    let errorMessage: string | undefined;
    let errorCode: TauErrorCode | undefined;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;

    interface MutablePipeTurn {
      turnIndex: number;
      turnId: string;
      startedAt: number;
      firstTokenAt: number | null;
      model: string;
      thinking: string;
      text: string;
      toolCalls: PipeToolCallRecord[];
      usage?: TokenUsage;
    }
    let currentTurn: MutablePipeTurn | null = null;
    const snapshotTurn = (turn: MutablePipeTurn): PipeTurnRecord => {
      const finishedAt = Date.now();
      const ttftMs =
        turn.firstTokenAt !== null ? Math.max(0, turn.firstTokenAt - turn.startedAt) : null;
      const cacheHitRate =
        turn.usage && turn.usage.inputTokens > 0
          ? Math.min(1, Math.max(0, (turn.usage.cacheReadTokens ?? 0) / turn.usage.inputTokens))
          : null;
      return {
        turnIndex: turn.turnIndex,
        turnId: turn.turnId,
        startedAt: turn.startedAt,
        finishedAt,
        ttftMs,
        totalMs: Math.max(0, finishedAt - turn.startedAt),
        model: turn.model,
        thinking: turn.thinking,
        text: turn.text,
        toolCalls: [...turn.toolCalls],
        ...(turn.usage ? { usage: turn.usage } : {}),
        cacheHitRate,
      };
    };

    const buildInProgressArtifact = (includeActiveTurn: boolean): PipeTraceArtifact => {
      const snapshotTurns =
        includeActiveTurn && currentTurn ? [...turns, snapshotTurn(currentTurn)] : [...turns];
      return {
        schemaVersion: 1,
        sessionId,
        agent: { name: "tau", version: TAU_VERSION },
        cwd,
        mode,
        environmentProfile,
        model: activeModel,
        ...(activeProviderLabel ? { provider: activeProviderLabel } : {}),
        ...(activeProfile ? { profile: activeProfile } : {}),
        prompt: fullPrompt,
        ok: false,
        exitCode: 1,
        stopReason: "running",
        durationMs: Date.now() - startMs,
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          ...(totalCacheReadTokens > 0 ? { cacheReadTokens: totalCacheReadTokens } : {}),
        },
        turns: snapshotTurns,
        decisions: [...decisions],
        observerErrorCount: agent.getLastDecisionReport().observerErrorCount,
        deniedApprovals: [...deniedApprovals],
      };
    };

    const finalizeTurn = (flushIncremental = true): void => {
      if (!currentTurn) return;
      turns.push(snapshotTurn(currentTurn));
      currentTurn = null;
      if (flushIncremental && resolvedTracePath) {
        scheduleIncrementalTraceWrite(buildInProgressArtifact(false));
      }
    };

    // Persist an initial running trace skeleton and keep flushing after every turn so
    // external container timeouts (SIGTERM / SIGKILL) preserve full trajectory history.
    if (resolvedTracePath) {
      scheduleIncrementalTraceWrite(buildInProgressArtifact(false));
    }

    const onTerminationSignal = (): void => {
      writeTraceArtifactSyncBestEffort(buildInProgressArtifact(true));
      agent.abort();
    };
    if (resolvedTracePath) {
      process.once("SIGTERM", onTerminationSignal);
      process.once("SIGINT", onTerminationSignal);
    }

    try {
      for await (const event of agent.run(fullPrompt, options.signal)) {
        tracer.observe(event);
        switch (event.type) {
          case "turn_start": {
            finalizeTurn();
            currentTurn = {
              turnIndex: turns.length,
              turnId: event.turnId,
              startedAt: Date.now(),
              firstTokenAt: null,
              model: activeModel,
              thinking: "",
              text: "",
              toolCalls: [],
            };
            break;
          }
          case "llm_event": {
            const ev = event.event;
            if (
              currentTurn &&
              currentTurn.firstTokenAt === null &&
              (ev.type === "text_delta" ||
                ev.type === "thinking_delta" ||
                ev.type === "tool_call_complete" ||
                ev.type === "message_done")
            ) {
              currentTurn.firstTokenAt = Date.now();
            }
            if (ev.type === "thinking_delta" && ev.delta.length > 0) {
              if (currentTurn) currentTurn.thinking += ev.delta;
            } else if (ev.type === "text_delta" && ev.delta.length > 0) {
              accumulatedText += ev.delta;
              if (currentTurn) currentTurn.text += ev.delta;
              streamedTextChunks += 1;
              if (outputFormat === "text") {
                stdout.write(ev.delta);
              }
            } else if (ev.type === "message_done") {
              if (currentTurn) {
                if (ev.message.model) currentTurn.model = ev.message.model;
                if (!currentTurn.thinking) {
                  currentTurn.thinking = ev.message.content
                    .filter((b) => b.type === "thinking")
                    .map((b) => b.thinking)
                    .join("");
                }
                if (!currentTurn.text) {
                  currentTurn.text = ev.message.content
                    .filter((b) => b.type === "text")
                    .map((b) => b.text)
                    .join("");
                }
                if (ev.message.usage) {
                  currentTurn.usage = ev.message.usage;
                }
              }
              const usage = ev.message.usage;
              if (usage) {
                totalInputTokens += usage.inputTokens;
                totalOutputTokens += usage.outputTokens;
                totalCacheReadTokens += usage.cacheReadTokens ?? 0;
              }
            } else if (ev.type === "error") {
              errorMessage = ev.error.message;
              errorCode = getTauErrorCode(ev.error) ?? errorCode;
              const tag = errorCode ? `LLM error · ${errorCode}` : "LLM error";
              logStderr(`[tau] ${tag}: ${ev.error.message}`);
            }
            break;
          }
          case "tool_start": {
            pendingInputs.set(event.toolUseId, event.input);
            if (outputFormat === "text") {
              logStderr(`[tool:${event.name}]`);
            }
            break;
          }
          case "tool_end": {
            const preview =
              event.result.content.length > MAX_TOOL_PREVIEW_CHARS
                ? `${event.result.content.slice(0, MAX_TOOL_PREVIEW_CHARS)}...`
                : event.result.content;
            const record: PipeToolCallRecord = {
              toolUseId: event.toolUseId,
              name: event.name,
              input: pendingInputs.get(event.toolUseId) ?? {},
              isError: Boolean(event.result.isError),
              ...(event.result.errorCode ? { errorCode: event.result.errorCode } : {}),
              durationMs: event.durationMs,
              outputPreview: preview,
              ...(options.traceOut ? { output: event.result.content } : {}),
              ...(event.result.details ? { details: event.result.details } : {}),
            };
            toolCalls.push(record);
            currentTurn?.toolCalls.push({
              ...record,
              output: event.result.content,
            });
            pendingInputs.delete(event.toolUseId);
            break;
          }
          case "turn_end": {
            finalizeTurn(false);
            stopReason = event.reason;
            if (event.errorCode) {
              errorCode = event.errorCode;
            }
            break;
          }
          default:
            break;
        }
      }
      finalizeTurn(false);
    } finally {
      if (resolvedTracePath) {
        process.off("SIGTERM", onTerminationSignal);
        process.off("SIGINT", onTerminationSignal);
      }
    }

    const ok = stopReason === "completed" && !errorMessage;
    const exitCode = ok ? 0 : stopReason === "aborted" ? 130 : 1;
    const usage: TokenUsage = {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      ...(totalCacheReadTokens > 0 ? { cacheReadTokens: totalCacheReadTokens } : {}),
    };
    const durationMs = Date.now() - startMs;
    const observerErrorCount = agent.getLastDecisionReport().observerErrorCount;

    const traceFile = await writeTraceArtifact({
      schemaVersion: 1,
      sessionId,
      agent: { name: "tau", version: TAU_VERSION },
      cwd,
      mode,
      environmentProfile,
      model: activeModel,
      ...(activeProviderLabel ? { provider: activeProviderLabel } : {}),
      ...(activeProfile ? { profile: activeProfile } : {}),
      prompt: fullPrompt,
      ok,
      exitCode,
      stopReason,
      durationMs,
      usage,
      turns,
      decisions,
      observerErrorCount,
      deniedApprovals,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(errorCode ? { errorCode } : {}),
    });

    const result: PipeRunResult = {
      ok,
      exitCode,
      text: accumulatedText,
      stopReason,
      mode,
      model: activeModel,
      ...(activeProfile ? { profile: activeProfile } : {}),
      toolCalls,
      deniedApprovals,
      usage,
      durationMs,
      ...(turns.length > 0 ? { turns } : {}),
      ...(decisions.length > 0 ? { decisions } : {}),
      ...(traceFile ? { traceFile } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(errorCode ? { errorCode } : {}),
    };

    if (outputFormat === "json") {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (streamedTextChunks > 0 && !accumulatedText.endsWith("\n")) {
      stdout.write("\n");
    }

    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = getTauErrorCode(err);
    const durationMs = Date.now() - startMs;
    const traceFile = await writeTraceArtifact({
      schemaVersion: 1,
      sessionId,
      agent: { name: "tau", version: TAU_VERSION },
      cwd,
      mode,
      environmentProfile,
      model: activeModel,
      ...(activeProviderLabel ? { provider: activeProviderLabel } : {}),
      ...(activeProfile ? { profile: activeProfile } : {}),
      prompt: fullPrompt,
      ok: false,
      exitCode: 1,
      stopReason: "error",
      durationMs,
      usage: { inputTokens: 0, outputTokens: 0 },
      turns,
      decisions,
      observerErrorCount: 0,
      deniedApprovals,
      error: message,
      ...(code ? { errorCode: code } : {}),
    }).catch(() => undefined);

    const result: PipeRunResult = {
      ok: false,
      exitCode: 1,
      text: "",
      stopReason: "error",
      mode,
      model: activeModel,
      ...(activeProfile ? { profile: activeProfile } : {}),
      toolCalls,
      deniedApprovals,
      usage: { inputTokens: 0, outputTokens: 0 },
      durationMs,
      ...(turns.length > 0 ? { turns } : {}),
      ...(decisions.length > 0 ? { decisions } : {}),
      ...(traceFile ? { traceFile } : {}),
      error: message,
      ...(code ? { errorCode: code } : {}),
    };

    if (outputFormat === "json") {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      logStderr(`[tau] ${message}`);
    }
    return result;
  } finally {
    if (options.container === true) {
      if (prevContainerEnv === undefined) {
        delete process.env["TAU_CONTAINER_HARNESS"];
      } else {
        process.env["TAU_CONTAINER_HARNESS"] = prevContainerEnv;
      }
      if (prevPathAccessEnv === undefined) {
        delete process.env["TAU_PATH_ACCESS"];
      } else {
        process.env["TAU_PATH_ACCESS"] = prevPathAccessEnv;
      }
    }
    if (tracer) {
      await tracer.flush();
    }
    if (disposeExtMcp) {
      await disposeExtMcp();
    }
  }
}
