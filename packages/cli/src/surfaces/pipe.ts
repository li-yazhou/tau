import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { LLMProvider, TauErrorCode, TokenUsage } from "@tau/ai";
import {
  composeSystemPromptWithSections,
  DynamicExtensionManager,
  ExtensionRegistry,
  getTauErrorCode,
  loadProjectContext,
  SessionCompactor,
  SessionTracer,
  TauAgent,
  warmupBashAstParser,
  type AgentTool,
  type ApprovalHandler,
  type ApprovalRequest,
  type ExecutionMode,
} from "@tau/core";
import {
  createBashTool,
  createDefaultCommandExecutor,
  createJitiModuleLoader,
  createLoadSkillTool,
  createSubagentTool,
  createTodoWriteTool,
  createToolResultExternalizer,
  createWebSearchProvider,
  createWebTools,
  discoverSkills,
  editTool,
  globTool,
  grepTool,
  McpManager,
  readTool,
  resolveRuntimeConfig,
  TodoStore,
  writeTool,
} from "@tau/agent";
import { resolveTauRepoRoot } from "../runtime-paths.js";

export type PipeOutputFormat = "text" | "json";

export interface PipeToolCallRecord {
  readonly toolUseId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly isError: boolean;
  readonly errorCode?: TauErrorCode;
  readonly durationMs: number;
  readonly outputPreview: string;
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
  /** Optional profile name override */
  readonly model?: string;
  /** Auto-approve L2 actions in non-interactive mode (L3 hard-denies and sandboxes remain enforced) */
  readonly yes?: boolean;
  /** Working directory (defaults to `process.cwd()`) */
  readonly cwd?: string;
  /** Output streams (defaults to `process.stdout` / `process.stderr`) */
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  /** Optional max turns (defaults to TauAgent default) */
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

  const stdinText =
    options.stdinText !== undefined ? options.stdinText : await readPipedStdin(stdinStream);
  const fullPrompt = composePipePrompt(options.prompt, stdinText);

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

  let activeProvider: LLMProvider;
  let activeModel: string;
  let activeProfile: string | undefined;
  let activeReasoningEffort: "low" | "medium" | "high" | undefined;
  let activeContextWindow: number | undefined;
  let compactor: SessionCompactor | undefined;
  let exploreModelConfig:
    | { provider: LLMProvider; model: string; reasoningEffort?: "low" | "medium" | "high" }
    | undefined;

  if (options.provider) {
    activeProvider = options.provider;
    activeModel = options.model ?? "injected-provider";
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
      ? runtime.models.resolve(options.model)
      : runtime.defaultModel;

    activeProvider = selected.provider;
    activeModel = selected.model;
    activeProfile = selected.profile;
    activeReasoningEffort = selected.reasoningEffort;
    activeContextWindow = selected.contextWindow;
    compactor = new SessionCompactor({
      provider: runtime.compactModel.provider,
      model: runtime.compactModel.model,
      ...(runtime.compactModel.reasoningEffort
        ? { reasoningEffort: runtime.compactModel.reasoningEffort }
        : {}),
    });
    exploreModelConfig = {
      provider: runtime.exploreModel.provider,
      model: runtime.exploreModel.model,
      ...(runtime.exploreModel.reasoningEffort
        ? { reasoningEffort: runtime.exploreModel.reasoningEffort }
        : {}),
    };
  }

  const extensions = new ExtensionRegistry({
    onHookError: (event, err) => {
      logStderr(
        `[tau] extension error in ${event}: ${err instanceof Error ? err.message : String(err)}`
      );
    },
  });

  const extensionManager = options.skipExtensions
    ? null
    : new DynamicExtensionManager(cwd, extensions, {
        moduleLoader: createJitiModuleLoader(),
        onWarning: (filePath, message) => logStderr(`[tau] extension warning (${filePath}): ${message}`),
        onError: (filePath, err) =>
          logStderr(
            `[tau] extension load failed (${filePath}): ${err instanceof Error ? err.message : String(err)}`
          ),
      });

  const mcpManager = options.skipMcp
    ? null
    : new McpManager(extensions, {
        onWarning: (msg) => logStderr(msg),
        onError: (serverName, err) =>
          logStderr(
            `[tau] mcp connect failed (${serverName}): ${err instanceof Error ? err.message : String(err)}`
          ),
      });

  const deniedApprovals: PipeDeniedApprovalRecord[] = [];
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

  const tracer = new SessionTracer({
    sessionId: "pipe",
    model: activeModel,
  });

  try {
    if (extensionManager) {
      await extensionManager.loadAll();
    }
    if (mcpManager) {
      await mcpManager.loadFromConfig(cwd);
    }

    const projectContext = loadProjectContext(cwd);
    const skillRegistry = discoverSkills(cwd);

    let tools: AgentTool[];
    if (options.tools) {
      tools = [...options.tools];
    } else {
      const executor = createDefaultCommandExecutor({
        onFallbackWarning: (msg) => logStderr(msg),
      });
      const searchProvider = createWebSearchProvider({
        onWarning: (msg) => logStderr(msg),
      });
      const todoStore = new TodoStore();
      tools = [
        readTool,
        globTool,
        grepTool,
        writeTool,
        editTool,
        createBashTool({ executor }),
        createTodoWriteTool({ store: todoStore }),
        ...(exploreModelConfig
          ? [
              createSubagentTool({
                provider: exploreModelConfig.provider,
                model: exploreModelConfig.model,
                ...(exploreModelConfig.reasoningEffort
                  ? { reasoningEffort: exploreModelConfig.reasoningEffort }
                  : {}),
                readonlyTools: [readTool, globTool, grepTool],
              }),
            ]
          : []),
        ...createWebTools(searchProvider),
        ...(skillRegistry.list().length > 0 ? [createLoadSkillTool(() => skillRegistry)] : []),
      ];
    }

    const basePrompt =
      "You are tau running in non-interactive CLI pipe mode (-p). Be concise, accurate, and directly answer the user's request. Prefer read/glob/grep over bash for inspection. Safety policy: physical file deletion is permanently forbidden—never attempt rm, unlink, rmdir, or git clean.";
    const composed = composeSystemPromptWithSections({
      basePrompt,
      projectContext,
      skillsIndex: skillRegistry.buildPromptIndex(),
    });

    const agent = new TauAgent({
      provider: activeProvider,
      model: activeModel,
      ...(activeProfile ? { profile: activeProfile } : {}),
      ...(activeReasoningEffort ? { reasoningEffort: activeReasoningEffort } : {}),
      ...(activeContextWindow !== undefined ? { contextWindow: activeContextWindow } : {}),
      cwd,
      tools,
      mode,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(compactor ? { compactor } : {}),
      pruner: {
        externalizer: createToolResultExternalizer(cwd),
      },
      extensions,
      security: { onApproval },
      systemPrompt: composed.prompt,
      systemPromptSections: composed.sections,
    });

    const pendingInputs = new Map<string, Record<string, unknown>>();
    const toolCalls: PipeToolCallRecord[] = [];
    let accumulatedText = "";
    let streamedTextChunks = 0;
    let stopReason: PipeRunResult["stopReason"] = "completed";
    let errorMessage: string | undefined;
    let errorCode: TauErrorCode | undefined;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;

    for await (const event of agent.run(fullPrompt, options.signal)) {
      tracer.observe(event);
      switch (event.type) {
        case "llm_event": {
          const ev = event.event;
          if (ev.type === "text_delta" && ev.delta.length > 0) {
            accumulatedText += ev.delta;
            streamedTextChunks += 1;
            if (outputFormat === "text") {
              stdout.write(ev.delta);
            }
          } else if (ev.type === "message_done") {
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
          toolCalls.push({
            toolUseId: event.toolUseId,
            name: event.name,
            input: pendingInputs.get(event.toolUseId) ?? {},
            isError: Boolean(event.result.isError),
            ...(event.result.errorCode ? { errorCode: event.result.errorCode } : {}),
            durationMs: event.durationMs,
            outputPreview: preview,
          });
          pendingInputs.delete(event.toolUseId);
          break;
        }
        case "turn_end": {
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

    const ok = stopReason === "completed" && !errorMessage;
    const exitCode = ok ? 0 : stopReason === "aborted" ? 130 : 1;
    const usage: TokenUsage = {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      ...(totalCacheReadTokens > 0 ? { cacheReadTokens: totalCacheReadTokens } : {}),
    };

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
      durationMs: Date.now() - startMs,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(errorCode ? { errorCode } : {}),
    };

    if (outputFormat === "json") {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (streamedTextChunks > 0 && !accumulatedText.endsWith("\n")) {
      stdout.write("\n");
    }

    return result;
  } finally {
    await tracer.flush();
    if (mcpManager) {
      await mcpManager.closeAll();
    }
    extensionManager?.unloadAll();
  }
}
