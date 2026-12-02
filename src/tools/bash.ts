import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool } from "../core/tool.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 32 * 1024;

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    // Negative PID kills the entire process group created by detached: true (Unix/macOS)
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited
    }
  }
}

export const bashTool = defineTool({
  name: "bash",
  description:
    "Execute a shell command in the workspace directory. Streams stdout/stderr live and kills the entire process group on timeout or abort.",
  parameters: z.object({
    command: z.string().min(1).describe("Shell command to execute via bash -c"),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe(`Command timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS}, max: ${MAX_TIMEOUT_MS})`),
  }),
  async execute(args, ctx) {
    if (ctx.signal.aborted) {
      return {
        content: "Command aborted before execution.",
        isError: true,
      };
    }

    const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    return await new Promise((resolve) => {
      const child = spawn("bash", ["-c", args.command], {
        cwd: ctx.cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const appendChunk = (buf: Buffer): void => {
        const text = buf.toString("utf8");
        ctx.onProgress?.(text);

        if (truncated) {
          return;
        }

        if (totalBytes + buf.length > MAX_OUTPUT_BYTES) {
          const remaining = MAX_OUTPUT_BYTES - totalBytes;
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
        } else {
          chunks.push(buf);
          totalBytes += buf.length;
        }
      };

      child.stdout.on("data", (data: Buffer) => appendChunk(data));
      child.stderr.on("data", (data: Buffer) => appendChunk(data));

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid);
      }, timeoutMs);

      const onAbort = (): void => {
        aborted = true;
        killProcessGroup(child.pid);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      const cleanup = (): void => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          content: `Failed to spawn bash: ${err.message}`,
          isError: true,
        });
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();

        let output = Buffer.concat(chunks).toString("utf8");
        if (truncated) {
          output += `\n... [output truncated at ${MAX_OUTPUT_BYTES} bytes]`;
        }

        const statusNotes: string[] = [];
        if (timedOut) {
          statusNotes.push(`Command timed out after ${timeoutMs}ms`);
        } else if (aborted) {
          statusNotes.push("Command aborted by user");
        } else if (signal) {
          statusNotes.push(`Terminated by signal ${signal}`);
        } else if (code !== 0) {
          statusNotes.push(`Exit code: ${code}`);
        }

        const isError = timedOut || aborted || code !== 0;
        const header = statusNotes.length > 0 ? `[${statusNotes.join("; ")}]\n` : "";
        const finalText = (header + output).trim() || "(no output)";

        resolve({
          content: finalText,
          isError,
          details: {
            exitCode: code,
            signal,
            timedOut,
            aborted,
            truncated,
          },
        });
      });
    });
  },
});
