import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
const SIGTERM_GRACE_MS = 250;

let cachedShellBinary: string | null = null;

function resolveShellBinary(): string {
  if (cachedShellBinary !== null) {
    return cachedShellBinary;
  }
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "bash"]) {
    const probe = spawnSync(candidate, ["-c", "exit 0"], {
      stdio: "ignore",
      timeout: 2_000,
    });
    if (!probe.error && probe.status === 0) {
      cachedShellBinary = candidate;
      return candidate;
    }
  }
  cachedShellBinary = "/bin/sh";
  return cachedShellBinary;
}

function safeUtf8Slice(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  // Backtrack past UTF-8 continuation bytes (10xxxxxx) so we don't bisect a multi-byte character
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    const lead = buf[end - 1]!;
    const expectedLen =
      (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 1;
    if (end - 1 + expectedLen > maxBytes) {
      end -= 1;
    }
  }
  return buf.subarray(0, end);
}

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

export interface DockerExecutorOptions {
  /** Docker image to run commands in (default: process.env.TAU_DOCKER_IMAGE || "node:24-slim") */
  readonly image?: string;
  /** Container memory limit (default: "512m") */
  readonly memory?: string;
  /** Container CPU limit (default: "1") */
  readonly cpus?: string;
  /** Maximum PIDs inside container to mitigate fork bombs (default: 128) */
  readonly pidsLimit?: number;
  /** Allow outbound network inside container (default: false -> --network=none) */
  readonly allowNetwork?: boolean;
  /** Path to docker CLI executable (default: "docker") */
  readonly dockerBinary?: string;
}

export type SandboxMode = "auto" | "seatbelt" | "docker" | "none";

export interface ExecutorFactoryOptions {
  readonly mode?: SandboxMode;
  readonly allowNetwork?: boolean;
  readonly docker?: DockerExecutorOptions;
  readonly onFallbackWarning?: (message: string) => void;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (pid === undefined) return;
  try {
    // Negative PID kills the entire process group created by detached: true (Unix/macOS)
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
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
  extraEnv?: Record<string, string>,
  onTerminate?: () => void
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
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killEscalationTimer: NodeJS.Timeout | null = null;

    const appendChunk = (buf: Buffer, decoder: StringDecoder): void => {
      const text = decoder.write(buf);
      if (text) {
        req.onProgress?.(text);
      }

      if (truncated) {
        return;
      }

      if (totalBytes + buf.length > MAX_CAPTURE_BYTES) {
        const remaining = MAX_CAPTURE_BYTES - totalBytes;
        if (remaining > 0) {
          const safe = safeUtf8Slice(buf, remaining);
          if (safe.length > 0) {
            chunks.push(safe);
            totalBytes += safe.length;
          }
        }
        truncated = true;
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
      }
    };

    child.stdout.on("data", (data: Buffer) => appendChunk(data, stdoutDecoder));
    child.stderr.on("data", (data: Buffer) => appendChunk(data, stderrDecoder));

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, "SIGTERM");
      killEscalationTimer = setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL");
      }, SIGTERM_GRACE_MS);
      killEscalationTimer.unref?.();
      onTerminate?.();
    }, req.timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      killProcessGroup(child.pid, "SIGKILL");
      onTerminate?.();
    };
    req.signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = (): void => {
      clearTimeout(timer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      const tailStdout = stdoutDecoder.end();
      if (tailStdout) req.onProgress?.(tailStdout);
      const tailStderr = stderrDecoder.end();
      if (tailStderr) req.onProgress?.(tailStderr);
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
    return runSpawnedCommand(resolveShellBinary(), ["-c", req.command], req);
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

/**
 * Builds deterministic `docker run` arguments for confined workspace execution.
 * Mounts only `cwd` at `/workspace`, drops all Linux capabilities, enforces memory/CPU/PID
 * limits, and disables networking unless `allowNetwork: true`.
 */
export function buildDockerRunArgs(
  params: {
    readonly command: string;
    readonly cwd: string;
    readonly containerName: string;
  },
  options: DockerExecutorOptions = {}
): string[] {
  const image = options.image?.trim() || process.env["TAU_DOCKER_IMAGE"]?.trim() || "node:24-slim";
  const memory = options.memory?.trim() || "512m";
  const cpus = options.cpus?.trim() || "1";
  const pidsLimit = options.pidsLimit ?? 128;
  const allowNetwork = options.allowNetwork ?? false;
  const hostWorkspace = canonicalizePath(params.cwd);

  const args: string[] = [
    "run",
    "--rm",
    "--init",
    "--name",
    params.containerName,
    "--memory",
    memory,
    "--cpus",
    cpus,
    "--pids-limit",
    String(pidsLimit),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
  ];

  if (!allowNetwork) {
    args.push("--network=none");
  }

  args.push(
    "-v",
    `${hostWorkspace}:/workspace`,
    "-w",
    "/workspace",
    image,
    "bash",
    "-c",
    params.command
  );

  return args;
}

/**
 * Lightweight cross-platform Docker sandbox executor.
 * Runs each shell command inside an ephemeral container with workspace-only volume mount,
 * no outbound network by default, and automatic `docker rm -f` cleanup on timeout or abort.
 */
export class DockerExecutor implements CommandExecutor {
  readonly name = "docker";
  private readonly options: DockerExecutorOptions;
  private readonly dockerBinary: string;

  constructor(options: DockerExecutorOptions = {}) {
    this.options = options;
    this.dockerBinary = options.dockerBinary?.trim() || "docker";
  }

  exec(req: ExecRequest): Promise<ExecResponse> {
    const containerName = `tau-exec-${randomBytes(4).toString("hex")}`;
    const args = buildDockerRunArgs(
      { command: req.command, cwd: req.cwd, containerName },
      this.options
    );
    const forceRemoveContainer = (): void => {
      try {
        const killer = spawn(this.dockerBinary, ["rm", "-f", containerName], {
          stdio: "ignore",
          detached: true,
        });
        killer.unref();
      } catch {
        // Ignore cleanup errors if docker binary is unavailable
      }
    };

    return runSpawnedCommand(this.dockerBinary, args, req, undefined, forceRemoveContainer);
  }
}

export interface SeatbeltProbeResult {
  readonly available: boolean;
  readonly reason?: string;
}

/**
 * Probes whether a local Docker daemon is reachable for `DockerExecutor`.
 */
export function probeDockerAvailable(dockerBinary = "docker"): SeatbeltProbeResult {
  try {
    const probe = spawnSync(dockerBinary, ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      timeout: 2000,
    });
    if (probe.status === 0) {
      return { available: true };
    }
    const stderr = (probe.stderr ?? "").trim();
    return {
      available: false,
      reason: stderr || `docker info exited with status ${String(probe.status)}`,
    };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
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
  if (
    normalized === "seatbelt" ||
    normalized === "docker" ||
    normalized === "none" ||
    normalized === "auto"
  ) {
    return normalized;
  }
  return "auto";
}

/**
 * Creates the appropriate CommandExecutor based on `TAU_SANDBOX` (`auto` | `seatbelt` | `docker` | `none`).
 * - `seatbelt`: strictly requires macOS Seatbelt (never downgrades silently).
 * - `docker`: strictly uses DockerExecutor (never downgrades silently).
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

  if (mode === "docker") {
    return new DockerExecutor({
      allowNetwork,
      ...options.docker,
    });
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
