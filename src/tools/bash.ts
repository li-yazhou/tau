import { z } from "zod";
import { defineTool, type AgentTool } from "../core/tool.js";
import { createDefaultCommandExecutor, type CommandExecutor } from "./executor.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;

export interface BashToolOptions {
  readonly executor?: CommandExecutor;
}

const bashParameters = z.object({
  command: z.string().min(1).describe("Shell command to execute via bash -c"),
  timeoutMs: z
    .number()
    .int()
    .min(100)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`Command timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS}, max: ${MAX_TIMEOUT_MS})`),
});

export function createBashTool(options: BashToolOptions = {}): AgentTool<typeof bashParameters> {
  let cachedDefaultExecutor: CommandExecutor | undefined;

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
    description:
      "Execute a shell command. Already runs in the workspace root (avoid redundant 'cd <cwd> && ...'). Prefer single read-only commands when inspecting files. Confined by macOS Seatbelt sandbox when available; streams stdout/stderr live and kills the entire process group on timeout or abort.",
    parameters: bashParameters,
    async execute(args, ctx) {
      if (ctx.signal.aborted) {
        return {
          content: "Command aborted before execution.",
          isError: true,
        };
      }

      const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
      const finalText = (header + res.output).trim() || "(no output)";

      return {
        content: finalText,
        isError,
        details: {
          executor: executor.name,
          exitCode: res.exitCode,
          signal: res.signal,
          timedOut: res.timedOut,
          aborted: res.aborted,
          truncated: res.truncated,
        },
      };
    },
  });
}

export const bashTool = createBashTool();
