import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

export interface ExecRequest {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onProgress?: (chunk: string) => void;
}

export interface ExecResponse {
  readonly output: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly truncated: boolean;
}

export interface CommandExecutor {
  readonly name: string;
  exec(req: ExecRequest): Promise<ExecResponse>;
}

export interface SeatbeltExecutorOptions {
  /** Allow outbound network connections inside Seatbelt (default: false) */
  readonly allowNetwork?: boolean;
}

export type SandboxMode = "auto" | "seatbelt" | "none";

export interface ExecutorFactoryOptions {
  readonly mode?: SandboxMode;
  readonly allowNetwork?: boolean;
  readonly onFallbackWarning?: (message: string) => void;
}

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

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function canonicalizePath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Generates a macOS Seatbelt (SBPL v1) profile that physically restricts
 * filesystem writes to `cwd` and `/tmp`, protects git internals and `.tau/backups`,
 * denies reading user credential directories, and optionally blocks outbound network.
 */
export function buildSeatbeltProfile(
  cwd: string,
  options: SeatbeltExecutorOptions = {}
): string {
  const lexicalCwd = resolve(cwd);
  const realCwd = canonicalizePath(cwd);
  const lexicalTmp = resolve(tmpdir());
  const realTmp = canonicalizePath(tmpdir());
  const home = canonicalizePath(homedir());
  const allowNetwork = options.allowNetwork ?? false;

  const writableSubpaths = new Set<string>([
    realCwd,
    lexicalCwd,
    realTmp,
    lexicalTmp,
    "/tmp",
    "/private/tmp",
    "/private/var/tmp",
  ]);

  const allowWriteClauses = [...writableSubpaths]
    .map((p) => `  (subpath "${escapeSbplString(p)}")`)
    .join("\n");

  const protectedInsideCwd = [
    `(subpath "${escapeSbplString(`${realCwd}/.git/objects`)}")`,
    `(subpath "${escapeSbplString(`${realCwd}/.git/refs`)}")`,
    `(literal "${escapeSbplString(`${realCwd}/.git/HEAD`)}")`,
    `(subpath "${escapeSbplString(`${realCwd}/.tau/backups`)}")`,
  ];
  if (lexicalCwd !== realCwd) {
    protectedInsideCwd.push(
      `(subpath "${escapeSbplString(`${lexicalCwd}/.git/objects`)}")`,
      `(subpath "${escapeSbplString(`${lexicalCwd}/.git/refs`)}")`,
      `(literal "${escapeSbplString(`${lexicalCwd}/.git/HEAD`)}")`,
      `(subpath "${escapeSbplString(`${lexicalCwd}/.tau/backups`)}")`
    );
  }

  const lines = [
    "(version 1)",
    "(allow default)",
    ";; Lock down all writes outside workspace + temp",
    "(deny file-write*)",
    "(allow file-write*",
    allowWriteClauses,
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/dtracehelper"))',
    ";; Protect git internals and tau safety backup snapshots even inside cwd",
    "(deny file-write*",
    ...protectedInsideCwd.map((clause) => `  ${clause}`),
    ")",
    ";; Protect user credential directories from shell reads",
    "(deny file-read*",
    `  (subpath "${escapeSbplString(`${home}/.ssh`)}")`,
    `  (subpath "${escapeSbplString(`${home}/.aws`)}")`,
    `  (subpath "${escapeSbplString(`${home}/.gnupg`)}"))`,
  ];

  if (!allowNetwork) {
    lines.push(";; Block outbound network by default", "(deny network-outbound)");
  }

  return lines.join("\n");
}

function runSpawnedCommand(
  binary: string,
  args: readonly string[],
  req: ExecRequest,
  extraEnv?: Record<string, string>
): Promise<ExecResponse> {
  if (req.signal.aborted) {
    return Promise.resolve({
      output: "",
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      truncated: false,
    });
  }

  return new Promise((resolvePromise) => {
    const child = spawn(binary, args, {
      cwd: req.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    });

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const appendChunk = (buf: Buffer): void => {
      const text = buf.toString("utf8");
      req.onProgress?.(text);

      if (truncated) {
        return;
      }

      if (totalBytes + buf.length > MAX_CAPTURE_BYTES) {
        const remaining = MAX_CAPTURE_BYTES - totalBytes;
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
    }, req.timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      killProcessGroup(child.pid);
    };
    req.signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = (): void => {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", onAbort);
    };

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        output: `Failed to spawn ${binary}: ${err.message}`,
        exitCode: 1,
        signal: null,
        timedOut: false,
        aborted: false,
        truncated: false,
      });
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();

      let output = Buffer.concat(chunks).toString("utf8");
      if (truncated) {
        output += `\n... [capture capped at ${MAX_CAPTURE_BYTES} bytes]`;
      }

      resolvePromise({
        output,
        exitCode: code,
        signal,
        timedOut,
        aborted,
        truncated,
      });
    });
  });
}

/**
 * Direct local process execution with detached process-group cleanup on timeout/abort.
 */
export class LocalExecutor implements CommandExecutor {
  readonly name = "local";

  exec(req: ExecRequest): Promise<ExecResponse> {
    return runSpawnedCommand("bash", ["-c", req.command], req);
  }
}

/**
 * macOS native Seatbelt sandbox executor (`sandbox-exec`) that physically confines
 * shell writes to the current workspace (`cwd`) and `/tmp`.
 */
export class SeatbeltExecutor implements CommandExecutor {
  readonly name = "seatbelt";
  private readonly options: SeatbeltExecutorOptions;

  constructor(options: SeatbeltExecutorOptions = {}) {
    this.options = options;
  }

  exec(req: ExecRequest): Promise<ExecResponse> {
    const profile = buildSeatbeltProfile(req.cwd, this.options);
    return runSpawnedCommand(
      SANDBOX_EXEC_PATH,
      ["-p", profile, "/bin/bash", "-c", req.command],
      req,
      { TAU_IN_SEATBELT: "1" }
    );
  }
}

export interface SeatbeltProbeResult {
  readonly available: boolean;
  readonly reason?: string;
}

/**
 * Probes whether macOS `sandbox-exec` can be applied in the current runtime
 * (returns false on non-macOS or inside already-sandboxed nested environments).
 */
export function probeSeatbeltAvailable(): SeatbeltProbeResult {
  if (process.env["TAU_IN_SEATBELT"] === "1") {
    return {
      available: false,
      reason: "Already running inside tau Seatbelt sandbox (TAU_IN_SEATBELT=1; nested sandbox-exec is not permitted on macOS)",
    };
  }
  if (process.platform !== "darwin") {
    return { available: false, reason: `Seatbelt is only supported on macOS (current: ${process.platform})` };
  }
  if (!existsSync(SANDBOX_EXEC_PATH)) {
    return { available: false, reason: `${SANDBOX_EXEC_PATH} not found` };
  }

  const probe = spawnSync(
    SANDBOX_EXEC_PATH,
    ["-p", "(version 1) (allow default)", "/usr/bin/true"],
    { encoding: "utf8", timeout: 2000 }
  );

  if (probe.status === 0) {
    return { available: true };
  }

  const stderr = (probe.stderr ?? "").trim();
  return {
    available: false,
    reason: stderr || `sandbox-exec exited with status ${String(probe.status)}`,
  };
}

function parseSandboxMode(raw: string | undefined): SandboxMode {
  const normalized = (raw ?? "auto").trim().toLowerCase();
  if (normalized === "seatbelt" || normalized === "none" || normalized === "auto") {
    return normalized;
  }
  return "auto";
}

/**
 * Creates the appropriate CommandExecutor based on `TAU_SANDBOX` (`auto` | `seatbelt` | `none`).
 * - `seatbelt`: strictly requires macOS Seatbelt (never downgrades silently).
 * - `none`: explicitly opts out to LocalExecutor.
 * - `auto` (default): enables SeatbeltExecutor on macOS when available; if unavailable
 *   (e.g. non-macOS or nested sandbox), emits an explicit warning and falls back to LocalExecutor.
 */
export function createDefaultCommandExecutor(
  options: ExecutorFactoryOptions = {}
): CommandExecutor {
  const mode = options.mode ?? parseSandboxMode(process.env["TAU_SANDBOX"]);
  const allowNetwork =
    options.allowNetwork ?? process.env["TAU_SANDBOX_ALLOW_NETWORK"] === "1";

  if (mode === "none") {
    return new LocalExecutor();
  }

  if (mode === "seatbelt") {
    return new SeatbeltExecutor({ allowNetwork });
  }

  const probe = probeSeatbeltAvailable();
  if (probe.available) {
    return new SeatbeltExecutor({ allowNetwork });
  }

  options.onFallbackWarning?.(
    `[tau:security] Seatbelt sandbox unavailable (${probe.reason ?? "unknown"}); falling back to LocalExecutor. Application-layer PolicyEngine remains active.`
  );
  return new LocalExecutor();
}
