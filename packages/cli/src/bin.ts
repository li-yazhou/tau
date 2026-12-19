import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import { TAU_VERSION, type ExecutionMode } from "@tau/core";
import { resolveTauRepoRoot } from "./runtime-paths.js";
import { runAcpStdioServer } from "./surfaces/acp.js";
import { runInteractiveCli, type InteractiveCliOptions } from "./surfaces/cli.js";
import {
  runPipePrompt,
  type PipeOutputFormat,
  type PipeRunOptions,
  type PipeRunResult,
} from "./surfaces/pipe.js";
import { startTauHttpServer, type StartTauHttpServerOptions } from "./surfaces/server.js";

export interface EvalCommandOptions {
  readonly mode: "mock" | "live";
  readonly suite?: "core" | "reliability" | "all";
  readonly filter?: string;
  readonly profiles?: string;
  readonly outputMd?: string;
  readonly outputJson?: string;
  readonly verbose?: boolean;
}

export interface CliCommandHandlers {
  readonly interactive?: (options: InteractiveCliOptions) => Promise<void> | void;
  readonly pipe?: (options: PipeRunOptions) => Promise<PipeRunResult>;
  readonly serve?: (options: StartTauHttpServerOptions) => Promise<unknown> | unknown;
  readonly acp?: () => Promise<unknown> | unknown;
  readonly eval?: (options: EvalCommandOptions) => Promise<number> | number;
}

function parseModeOption(value: string): ExecutionMode {
  const normalized = value.trim().toLowerCase();
  if (normalized === "code" || normalized === "plan") {
    return normalized;
  }
  throw new InvalidArgumentError(`Expected "code" or "plan", received "${value}".`);
}

function parseOutputFormatOption(value: string): PipeOutputFormat {
  const normalized = value.trim().toLowerCase();
  if (normalized === "text" || normalized === "json") {
    return normalized;
  }
  throw new InvalidArgumentError(`Expected "text" or "json", received "${value}".`);
}

function parsePortOption(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new InvalidArgumentError(`Expected a valid TCP port (1-65535), received "${value}".`);
  }
  return parsed;
}

function parsePositiveIntOption(label: string): (value: string) => number {
  return (value: string): number => {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new InvalidArgumentError(`Expected a positive integer for ${label}, received "${value}".`);
    }
    return parsed;
  };
}

function parseEvalSuiteOption(value: string): "core" | "reliability" | "all" {
  const normalized = value.trim().toLowerCase();
  if (normalized === "core" || normalized === "reliability" || normalized === "all") {
    return normalized;
  }
  throw new InvalidArgumentError(
    `Expected "core", "reliability", or "all", received "${value}".`
  );
}

async function runEvalSubcommand(options: EvalCommandOptions): Promise<number> {
  const repoRoot = resolveTauRepoRoot();
  if (!repoRoot) {
    console.error("[tau:eval] Cannot locate Tau repository root (`packages/evals/src/runner.ts`).");
    return 1;
  }
  const runnerPath = join(repoRoot, "packages", "evals", "src", "runner.ts");
  if (!existsSync(runnerPath)) {
    console.error(`[tau:eval] Eval runner not found at "${runnerPath}".`);
    return 1;
  }
  const localTsx = join(repoRoot, "node_modules", ".bin", "tsx");
  const cmd = existsSync(localTsx) ? localTsx : "tsx";
  const args = [runnerPath, options.mode === "live" ? "--live" : "--mock"];
  if (options.suite) {
    args.push(`--suite=${options.suite}`);
  }
  if (options.filter) {
    args.push(`--filter=${options.filter}`);
  }
  if (options.profiles) {
    args.push(`--profiles=${options.profiles}`);
  }
  if (options.outputMd) {
    args.push(`--output-md=${options.outputMd}`);
  }
  if (options.outputJson) {
    args.push(`--output-json=${options.outputJson}`);
  }
  if (options.verbose) {
    args.push("--verbose");
  }

  return await new Promise<number>((resolveExit) => {
    const child = spawn(cmd, args, {
      cwd: repoRoot,
      stdio: "inherit",
    });
    child.on("error", (err) => {
      console.error(`[tau:eval] Failed to launch eval runner: ${err.message}`);
      resolveExit(1);
    });
    child.on("close", (code) => {
      resolveExit(code ?? 1);
    });
  });
}

export function createCliProgram(handlers: CliCommandHandlers = {}): Command {
  const onInteractive = handlers.interactive ?? runInteractiveCli;
  const onPipe = handlers.pipe ?? runPipePrompt;
  const onServe = handlers.serve ?? startTauHttpServer;
  const onAcp = handlers.acp ?? (() => runAcpStdioServer());
  const onEval = handlers.eval ?? runEvalSubcommand;

  const program = new Command();
  program
    .name("tau")
    .description("Tau (τ = 2π) — personal TypeScript Agent Harness")
    .version(TAU_VERSION, "-V, --version", "Print the Tau version")
    .option(
      "-p, --prompt [prompt]",
      "Run a single non-interactive prompt (supports piped stdin, e.g. `git diff | tau -p \"review\"`)"
    )
    .option(
      "--output-format <format>",
      "Output format for `-p` mode: text or json",
      parseOutputFormatOption,
      "text"
    )
    .option("--mode <mode>", "Execution mode: code or plan", parseModeOption, "code")
    .option("--model <profileOrModel>", "Model profile name from .tau/config.json or direct model ID")
    .option(
      "--max-turns <n>",
      "Maximum agent turns in `-p` mode (default: TAU_MAX_TURNS or 20)",
      parsePositiveIntOption("--max-turns")
    )
    .option(
      "--trace-out <file>",
      "Write complete structured trajectory JSON (turns, thinking, full tool outputs, decisions) for `-p` mode"
    )
    .option(
      "--container",
      "Opt into ephemeral container harness policy in `-p` mode (demotes rm/destructive git to L2 --yes, enables unrestricted paths, disables workspace backups)",
      false
    )
    .option(
      "--yes",
      "Auto-approve L2 actions in `-p` mode (L3 physical deletion and sandboxes remain enforced on host)",
      false
    )
    .option("--plain", "Use plain readline interactive mode", false)
    .option("--cwd <dir>", "Working directory override")
    .option("--session <file>", "Session JSONL file path override (interactive mode)")
    .action(async (opts: {
      prompt?: string | boolean;
      outputFormat: PipeOutputFormat;
      mode: ExecutionMode;
      model?: string;
      maxTurns?: number;
      traceOut?: string;
      container: boolean;
      yes: boolean;
      plain: boolean;
      cwd?: string;
      session?: string;
    }) => {
      if (opts.prompt !== undefined) {
        const promptText = typeof opts.prompt === "string" ? opts.prompt : undefined;
        const result = await onPipe({
          ...(promptText !== undefined ? { prompt: promptText } : {}),
          outputFormat: opts.outputFormat,
          mode: opts.mode,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
          ...(opts.traceOut ? { traceOut: opts.traceOut } : {}),
          ...(opts.container ? { container: true } : {}),
          yes: opts.yes,
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
        });
        if (!handlers.pipe && result.exitCode !== 0) {
          process.exitCode = result.exitCode;
        }
        return;
      }

      await onInteractive({
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        mode: opts.mode,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.session ? { sessionFile: opts.session } : {}),
        plain: opts.plain,
      });
    });

  program
    .command("serve")
    .description("Start Tau Hono HTTP/SSE control plane and lightweight WebUI")
    .option("--port <number>", "Port to bind (default: TAU_PORT or 3030)", parsePortOption)
    .option("--host <host>", "Host address to bind", "127.0.0.1")
    .option("--cwd <dir>", "Working directory override")
    .option("--web-dist <dir>", "Custom built WebUI dist directory")
    .action(
      async (
        opts: { port?: number; host: string; cwd?: string; webDist?: string },
        cmd: Command
      ) => {
        const resolvedCwd = opts.cwd ?? cmd.optsWithGlobals<{ cwd?: string }>().cwd;
        await onServe({
          ...(opts.port !== undefined ? { port: opts.port } : {}),
          host: opts.host,
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          ...(opts.webDist ? { webDistDir: opts.webDist } : {}),
        });
      }
    );

  program
    .command("acp")
    .description("Start standard ACP v1 stdio server (for Paseo, Orca, Zed, etc.)")
    .action(async () => {
      await onAcp();
    });

  program
    .command("eval")
    .description("Run Tau trajectory evaluation suite or multi-model profile matrix")
    .option("--mock", "Run deterministic offline replay evaluations (default)", false)
    .option("--live", "Run live LLM evaluations using configured provider", false)
    .option(
      "--suite <name>",
      "Eval suite to run: core (default), reliability, or all",
      parseEvalSuiteOption
    )
    .option("--filter <substring>", "Filter eval cases by case id substring")
    .option("--profiles <list>", "Comma-separated model profiles for multi-model matrix comparison")
    .option("--output-md <path>", "Write Markdown evaluation report to file")
    .option("--output-json <path>", "Write JSON evaluation report to file")
    .option("-v, --verbose", "Print detailed tool call traces", false)
    .action(
      async (opts: {
        mock: boolean;
        live: boolean;
        suite?: "core" | "reliability" | "all";
        filter?: string;
        profiles?: string;
        outputMd?: string;
        outputJson?: string;
        verbose: boolean;
      }) => {
        const mode: "mock" | "live" = opts.live ? "live" : "mock";
        const exitCode = await onEval({
          mode,
          ...(opts.suite ? { suite: opts.suite } : {}),
          ...(opts.filter ? { filter: opts.filter } : {}),
          ...(opts.profiles ? { profiles: opts.profiles } : {}),
          ...(opts.outputMd ? { outputMd: opts.outputMd } : {}),
          ...(opts.outputJson ? { outputJson: opts.outputJson } : {}),
          ...(opts.verbose ? { verbose: true } : {}),
        });
        if (!handlers.eval && exitCode !== 0) {
          process.exitCode = exitCode;
        }
      }
    );

  return program;
}

function isExecutedAsCliEntry(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const resolvedArgv = realpathSync(resolve(argv1));
    const resolvedSelf = realpathSync(fileURLToPath(import.meta.url));
    return resolvedArgv === resolvedSelf;
  } catch {
    return resolve(argv1) === fileURLToPath(import.meta.url);
  }
}

if (isExecutedAsCliEntry()) {
  const program = createCliProgram();
  void program.parseAsync(process.argv);
}
