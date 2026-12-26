import { z } from "zod";
import { defineTool, type AgentTool } from "@tau/core";
import { createDefaultCommandExecutor, type CommandExecutor } from "./executor.js";
import { externalizeLargeOutput } from "./output-store.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const CONTAINER_DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;

export interface BashToolOptions {
  readonly executor?: CommandExecutor;
  readonly defaultTimeoutMs?: number;
  /** When true (headless container mode), uses a higher default timeout and removes host single-command L0 guidance. */
  readonly containerMode?: boolean;
}

function createBashParameters(defaultTimeoutMs: number) {
  return z.object({
    command: z.string().min(1).describe("Shell command to execute via bash -c"),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe(`Command timeout in milliseconds (default: ${defaultTimeoutMs}, max: ${MAX_TIMEOUT_MS})`),
  });
}

const bashParameters = createBashParameters(DEFAULT_TIMEOUT_MS);

export function createBashTool(options: BashToolOptions = {}): AgentTool<typeof bashParameters> {
  let cachedDefaultExecutor: CommandExecutor | undefined;
  const effectiveDefaultTimeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(
      100,
      options.defaultTimeoutMs ??
        (options.containerMode ? CONTAINER_DEFAULT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
    )
  );
  const parameters =
    effectiveDefaultTimeoutMs === DEFAULT_TIMEOUT_MS
      ? bashParameters
      : createBashParameters(effectiveDefaultTimeoutMs);

  const getExecutor = (): CommandExecutor => {
    if (options.executor) {
      return options.executor;
    }
    if (!cachedDefaultExecutor) {
      cachedDefaultExecutor = createDefaultCommandExecutor();
    }
    return cachedDefaultExecutor;
  };

  return defineTool({
    name: "bash",
    description: options.containerMode
      ? "Execute a stateless shell command (each call starts in the workspace root without persisting cd/env changes). Avoid redundant 'cd <cwd> && ...'. You may chain related inspection, build, or test commands in a single shell call. Streams stdout/stderr live and terminates the entire process group on timeout or abort."
      : "Execute a stateless shell command (each call starts in the workspace root without persisting cd/env changes). Avoid redundant 'cd <cwd> && ...'. Prefer single read-only commands when inspecting files. Streams stdout/stderr live and terminates the entire process group on timeout or abort.",
    parameters,
    async execute(args, ctx) {
      if (ctx.signal.aborted) {
        return {
          content: "Command aborted before execution.",
          isError: true,
        };
      }

      const timeoutMs = args.timeoutMs ?? effectiveDefaultTimeoutMs;
      const executor = getExecutor();
      const res = await executor.exec({
        command: args.command,
        cwd: ctx.cwd,
        timeoutMs,
        signal: ctx.signal,
        ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
      });

      const statusNotes: string[] = [];
      if (res.timedOut) {
        statusNotes.push(`Command timed out after ${timeoutMs}ms`);
      } else if (res.aborted) {
        statusNotes.push("Command aborted by user");
      } else if (res.signal) {
        statusNotes.push(`Terminated by signal ${res.signal}`);
      } else if (res.exitCode !== 0) {
        statusNotes.push(`Exit code: ${res.exitCode}`);
      }

      const isError = res.timedOut || res.aborted || res.exitCode !== 0;
      const header = statusNotes.length > 0 ? `[${statusNotes.join("; ")}]\n` : "";
      const rawFinalText = (header + res.output).trimEnd() || "(no output)";
      const stored = await externalizeLargeOutput({
        cwd: ctx.cwd,
        toolName: "bash",
        content: rawFinalText,
      });

      return {
        content: stored.content,
        isError,
        details: {
          executor: executor.name,
          exitCode: res.exitCode,
          signal: res.signal,
          timedOut: res.timedOut,
          aborted: res.aborted,
          truncated: res.truncated,
          externalized: stored.externalized,
          ...(stored.filePath ? { outputFile: stored.filePath } : {}),
        },
      };
    },
  });
}

export const bashTool = createBashTool();
