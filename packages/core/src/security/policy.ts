import { existsSync, realpathSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import {
  analyzeBashAst,
  type BashAstParserAdapter,
  type BashForbiddenCategory,
  type BashForbiddenViolation,
  type ParsedBashCommand,
} from "./bash-ast.js";
import { buildEditDiffPreview, buildWriteDiffPreview } from "./diff-preview.js";
import {
  resolveDefaultPathAccess,
  resolveSafePath,
  type PathAccessPolicy,
} from "./path-guard.js";
import { validatePublicHttpUrl } from "./url-guard.js";
import type {
  ExecutionMode,
  PolicyDecision,
  PolicyEvaluationContext,
  SecurityPolicy,
} from "./types.js";

export type SecurityEnvironmentProfile = "host" | "container";

export interface ForbiddenCommandRule {
  readonly pattern: RegExp;
  readonly reason: string;
  readonly category?: BashForbiddenCategory;
  /**
   * When true, this regex acts as a Fail-Closed fallback (used when Bash AST parsing is
   * unavailable or encounters syntax errors, or via `matchForbiddenBashCommand()`), while
   * clean AST parses rely on semantic command/operand checks to avoid string-argument false positives.
   */
  readonly astFallbackOnly?: boolean;
}

/**
 * L3 Absolute Red-Line rules for bash commands.
 * Matches are ALWAYS hard-denied without offering an approval bypass in default `host` mode.
 */
export const FORBIDDEN_BASH_RULES: readonly ForbiddenCommandRule[] = [
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|builtin|env|nohup|time)\s+)*(?:\/[\w./-]*\/)?rm(?=\s|$)/i,
    reason: "Physical file deletion (rm) is permanently forbidden by tau safety policy; ask the user to delete files manually",
    category: "physical_delete",
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|builtin|env)\s+)*(?:\/[\w./-]*\/)?(?:unlink|rmdir|shred|srm|wipe)(?=\s|$)/i,
    reason: "Physical file/directory deletion (unlink/rmdir/shred) is permanently forbidden by tau safety policy",
    category: "physical_delete",
  },
  {
    pattern: /\bxargs\b[^\n]*\b(?:rm|unlink|rmdir|shred)\b/i,
    reason: "Piped deletion via xargs is permanently forbidden by tau safety policy",
    category: "physical_delete",
  },
  {
    pattern: /\bfind\b[^\n]*(?:-delete\b|-exec(?:dir)?\s+(?:\/[\w./-]*\/)?(?:rm|unlink|rmdir)\b)/i,
    reason: "Deletion via find (-delete / -exec rm) is permanently forbidden by tau safety policy",
    category: "physical_delete",
  },
  {
    pattern: /\b(?:os\.remove|os\.unlink|shutil\.rmtree|fs\.rm(?:Sync)?|fs\.unlink(?:Sync)?|fs\.rmdir(?:Sync)?|rmSync|unlinkSync|rmdirSync)\s*\(/,
    reason: "Scripted file deletion (Python/Node) is permanently forbidden by tau safety policy",
    category: "physical_delete",
  },
  {
    pattern: /\.\s*unlink\s*\(/,
    reason: "Scripted Path.unlink() deletion is permanently forbidden by tau safety policy",
    category: "physical_delete",
  },
  {
    pattern: /\bgit\s+clean\b/i,
    reason: "Destructive git clean (deletes untracked files) is permanently forbidden",
    category: "destructive_git",
  },
  {
    pattern: /\bgit\s+rm\b/i,
    reason: "Destructive git rm (deletes tracked files) is permanently forbidden",
    category: "destructive_git",
  },
  {
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: "Destructive git reset --hard discards uncommitted work and is permanently forbidden",
    category: "destructive_git",
  },
  {
    pattern: /\bgit\s+checkout\s+(?:--(?:\s|$)|\.(?:\s|$))/i,
    reason: "Destructive git checkout discards uncommitted changes and is permanently forbidden",
    category: "destructive_git",
  },
  {
    pattern: /\bgit\s+restore\b/i,
    reason: "Destructive git restore may discard uncommitted changes and is permanently forbidden",
    category: "destructive_git",
  },
  {
    pattern: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f)\b/i,
    reason: "Force push to remote is permanently forbidden",
    category: "destructive_git",
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|env)\s+)*(?:\/[\w./-]*\/)?truncate(?=\s|$)/i,
    reason: "Destructive file truncation (truncate) is permanently forbidden",
    category: "physical_delete",
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|builtin|env|nohup|time|nice|exec|sudo|doas)\s+)*(?:\/[\w./-]*\/)?(?:mkfs(?:\.\w+)?|shutdown|reboot|halt|poweroff|diskutil\s+erase)(?=\s|$)/i,
    reason: "High-risk system/disk command is permanently forbidden",
    category: "system_disk",
    astFallbackOnly: true,
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|builtin|env|nohup|time|nice|exec|sudo|doas)\s+)*(?:\/[\w./-]*\/)?dd\b[^\n]*(?:\bof=\/(?:dev\/(?!null\b|stdout\b|stderr\b)|proc\/|sys\/|boot\/)|\bif=\/dev\/(?:sd|hd|vd|xvd|nvme|disk|rdisk|mmcblk|loop|md\d|dm-|mapper\/|mem\b|kmem\b|port\b))/i,
    reason: "High-risk system/disk command is permanently forbidden",
    category: "system_disk",
    astFallbackOnly: true,
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else)\s+)*(?:sudo|doas|su)(?=\s|$)/i,
    reason: "Elevated privilege execution (sudo/doas/su) is permanently forbidden",
    category: "privilege_escalation",
  },
  {
    pattern: /\bchmod\s+-R\s+777\b/i,
    reason: "Recursive world-writable chmod 777 is permanently forbidden",
    category: "system_disk",
  },
  {
    pattern: /\b(curl|wget)\b[^\n]*\|\s*(sh|bash|zsh)\b/i,
    reason: "Piping remote script directly into shell is permanently forbidden",
    category: "remote_pipe_exec",
  },
  {
    pattern: /(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.(?:ssh|aws|gnupg)\b/i,
    reason: "Accessing user credential directories (~/.ssh, ~/.aws, ~/.gnupg) is permanently forbidden",
    category: "credential_dir",
  },
  {
    pattern: /\.tau\/backups\b/,
    reason: "Touching tau safety backup directory (.tau/backups) from shell is permanently forbidden",
    category: "internal_protected_path",
  },
  {
    pattern: /\.git\/(?:objects|refs|HEAD|config)\b/,
    reason: "Accessing git internal objects/refs from shell is permanently forbidden",
    category: "internal_protected_path",
  },
  {
    pattern: /(?:^|[\s"'=/:])\.env(?:\.(?!example\b|sample\b|template\b)[\w.-]+)?(?=$|[\s"'`;&|)])/i,
    reason: "Accessing secret .env files from shell is permanently forbidden",
    category: "secret_file",
  },
];

function canonicalizeDir(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

const SAFE_NO_ARG_PATH_COMMANDS = new Set([
  "pwd",
  "whoami",
  "uname",
  "date",
  "which",
  "sw_vers",
  "echo",
  "printf",
]);

const SAFE_WORKSPACE_READ_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "rg",
  "grep",
  "uniq",
  "cut",
  "tr",
]);

const SAFE_GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "describe",
]);

const SAFE_GIT_BRANCH_READ_FLAGS = new Set([
  "--show-current",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-l",
  "--list",
  "-v",
  "-vv",
]);

const SAFE_VERSION_BINARIES = new Set(["node", "pnpm", "npm"]);

const FORBIDDEN_FIND_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const FORBIDDEN_TSC_EMIT_FLAGS = new Set([
  "--outDir",
  "--outFile",
  "--declarationDir",
  "--tsBuildInfoFile",
  "--emitDeclarationOnly",
  "--incremental",
  "--build",
  "-b",
  "--watch",
  "-w",
]);

const SUBCOMMAND_RUNNERS = new Set([
  "pnpm",
  "npm",
  "npx",
  "yarn",
  "git",
  "cargo",
  "go",
  "docker",
]);

/**
 * High-freedom network, shell-wrapper, and scripting binaries that must NEVER
 * receive a reusable session-level `[s]` grant (always require per-call `[y/N]`).
 */
const NON_GRANTABLE_SESSION_BINARIES = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "telnet",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "env",
  "eval",
  "exec",
  "xargs",
  "dd",
  "sudo",
  "su",
  "doas",
  "osascript",
  "python",
  "python3",
  "perl",
  "ruby",
  "php",
  "lua",
]);

const INLINE_EVAL_RUNNERS = new Set(["node", "tsx", "bun", "deno"]);
const INLINE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import"]);

export function matchForbiddenBashCommand(
  command: string,
  rules: readonly ForbiddenCommandRule[] = FORBIDDEN_BASH_RULES
): ForbiddenCommandRule | undefined {
  return rules.find((rule) => rule.pattern.test(command));
}

function hasWorkspaceEscapeArg(args: readonly string[]): boolean {
  return args.some((arg) => {
    if (arg.startsWith("-")) return false;
    return arg.includes("..") || arg.startsWith("/") || arg.startsWith("~");
  });
}

function isSafeSortCommand(args: readonly string[]): boolean {
  if (hasWorkspaceEscapeArg(args)) return false;
  for (const arg of args) {
    if (arg === "-o" || arg === "--output" || arg.startsWith("--output=")) {
      return false;
    }
    // Reject combined short flags containing `o` (e.g. `-uo`, `-oout.txt`)
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("o")) {
      return false;
    }
  }
  return true;
}

function isSafeFindCommand(args: readonly string[]): boolean {
  if (hasWorkspaceEscapeArg(args)) return false;
  for (const arg of args) {
    if (FORBIDDEN_FIND_FLAGS.has(arg)) {
      return false;
    }
  }
  return true;
}

function isSafeTscCommand(args: readonly string[]): boolean {
  if (args.length === 1 && (args[0] === "-v" || args[0] === "--version")) {
    return true;
  }
  if (!args.includes("--noEmit")) {
    return false;
  }
  if (hasWorkspaceEscapeArg(args)) {
    return false;
  }
  for (const arg of args) {
    if (FORBIDDEN_TSC_EMIT_FLAGS.has(arg)) {
      return false;
    }
    if (arg.startsWith("--outDir=") || arg.startsWith("--outFile=") || arg.startsWith("--declarationDir=")) {
      return false;
    }
  }
  return true;
}

function isStrictReadOnlyTokens(bin: string, args: readonly string[]): boolean {
  if (SAFE_NO_ARG_PATH_COMMANDS.has(bin)) {
    return true;
  }

  if (SAFE_WORKSPACE_READ_COMMANDS.has(bin)) {
    return !hasWorkspaceEscapeArg(args);
  }

  if (bin === "sort") {
    return isSafeSortCommand(args);
  }

  if (bin === "find") {
    return isSafeFindCommand(args);
  }

  if (bin === "tsc" || bin === "./node_modules/.bin/tsc") {
    return isSafeTscCommand(args);
  }

  if (SAFE_VERSION_BINARIES.has(bin)) {
    return args.length === 1 && (args[0] === "-v" || args[0] === "--version");
  }

  if (bin === "git") {
    const sub = args[0];
    if (!sub) return false;
    if (SAFE_GIT_READ_SUBCOMMANDS.has(sub)) {
      return !hasWorkspaceEscapeArg(args.slice(1));
    }
    if (sub === "branch") {
      return args.slice(1).every((flag) => SAFE_GIT_BRANCH_READ_FLAGS.has(flag));
    }
    if (sub === "tag") {
      return args.slice(1).every((flag) => flag === "-l" || flag === "--list");
    }
    return false;
  }

  return false;
}

function isStrictReadOnlyParsedCommand(cmd: ParsedBashCommand): boolean {
  if (cmd.hasDynamicName || cmd.hasDynamicArgs || cmd.hasVariableAssignments || !cmd.name) {
    return false;
  }
  const staticArgs: string[] = [];
  for (const arg of cmd.args) {
    if (arg === null) return false;
    staticArgs.push(arg);
  }
  return isStrictReadOnlyTokens(cmd.name, staticArgs);
}

function isSameCwdNoOpParsedCd(cmd: ParsedBashCommand, cwd: string | undefined): boolean {
  if (!cwd || cmd.hasDynamicName || cmd.hasDynamicArgs || cmd.hasVariableAssignments) {
    return false;
  }
  if (cmd.name !== "cd" || cmd.args.length !== 1) {
    return false;
  }
  const target = cmd.args[0];
  if (!target) return false;
  return canonicalizeDir(resolve(cwd, target)) === canonicalizeDir(cwd);
}

function deriveGrantKeyFromParsedCommand(cmd: ParsedBashCommand): string | undefined {
  if (cmd.hasDynamicName || cmd.hasDynamicArgs || cmd.hasVariableAssignments || !cmd.name) {
    return undefined;
  }
  const bin = cmd.name;
  const baseBin = basename(bin).toLowerCase();
  if (NON_GRANTABLE_SESSION_BINARIES.has(baseBin)) {
    return undefined;
  }
  const staticArgs: string[] = [];
  for (const arg of cmd.args) {
    if (arg === null) return undefined;
    staticArgs.push(arg);
  }
  if (
    INLINE_EVAL_RUNNERS.has(baseBin) &&
    staticArgs.some((arg) => INLINE_EVAL_FLAGS.has(arg) || arg.startsWith("--eval="))
  ) {
    return undefined;
  }
  const second = staticArgs[0];
  if (SUBCOMMAND_RUNNERS.has(bin) && second && !second.startsWith("-")) {
    return `bash:${bin} ${second}`;
  }
  return `bash:${bin}`;
}

function previewText(text: string, maxChars: number = 240): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}\n... (+${normalized.length - maxChars} chars)`;
}

const CONTAINER_DEMOTED_CATEGORIES = new Set<BashForbiddenCategory>([
  "physical_delete",
  "destructive_git",
  "privilege_escalation",
]);

export interface DefaultSecurityPolicyOptions {
  readonly forbiddenBashRules?: readonly ForbiddenCommandRule[];
  /** Optional custom Bash AST parser adapter (mainly for deterministic fault-injection tests). */
  readonly bashAstParser?: BashAstParserAdapter;
  /**
   * Execution environment profile (default: `"host"`).
   * - `"host"`: strict L3 hard-deny on all red-line rules.
   * - `"container"`: intended ONLY for ephemeral sandboxed containers (e.g. Harbor/Terminal-Bench);
   *   demotes `physical_delete`, `destructive_git`, and `privilege_escalation` to non-grantable L2 `ask`.
   */
  readonly environmentProfile?: SecurityEnvironmentProfile;
  /** Path confinement policy for file tools (default: `"workspace"`). */
  readonly pathAccess?: PathAccessPolicy;
}

function applyPlanModeGuard(
  mode: ExecutionMode | undefined,
  toolName: string,
  decision: PolicyDecision
): PolicyDecision {
  if (mode !== "plan" || decision.action !== "ask") {
    return decision;
  }
  return {
    action: "deny",
    reason: `Plan Mode is active (read-only). Tool "${toolName}" is blocked; inspect the codebase with read-only tools, present a clear implementation plan, and wait for the user to switch to /code mode.`,
  };
}

/**
 * Default Fail-Closed 4-level security policy engine:
 * - L0 (read): read tool (safe workspace paths) & AST-verified strict read-only bash / read-only pipelines
 * - L1 (write): write / edit inside workspace (requires approval or `workspace:write` session grant + auto-backup)
 * - L2 (exec): non-readonly bash & non-readonly custom tools (requires approval or scoped session grant)
 * - L3 (forbidden): physical deletion, destructive git, path escape, sensitive secrets (permanent hard deny)
 * - Plan Mode: blocks all L1/L2 actions while preserving L0 read-only exploration and L3 red lines
 */
export class DefaultSecurityPolicy implements SecurityPolicy {
  private readonly forbiddenBashRules: readonly ForbiddenCommandRule[];
  private readonly bashAstParser?: BashAstParserAdapter;
  private readonly environmentProfile: SecurityEnvironmentProfile;
  private readonly pathAccess: PathAccessPolicy;

  constructor(options?: DefaultSecurityPolicyOptions) {
    this.forbiddenBashRules = options?.forbiddenBashRules ?? FORBIDDEN_BASH_RULES;
    this.environmentProfile = options?.environmentProfile ?? "host";
    this.pathAccess = options?.pathAccess ?? resolveDefaultPathAccess();
    if (options?.bashAstParser) {
      this.bashAstParser = options.bashAstParser;
    }
  }

  private isDemotedInContainer(category: BashForbiddenCategory | undefined): boolean {
    if (this.environmentProfile !== "container" || !category) {
      return false;
    }
    if (CONTAINER_DEMOTED_CATEGORIES.has(category)) {
      return true;
    }
    return category === "secret_file" && this.pathAccess === "unrestricted";
  }

  async evaluate(ctx: PolicyEvaluationContext): Promise<PolicyDecision> {
    const decision = await this.evaluateBase(ctx);
    return applyPlanModeGuard(ctx.mode, ctx.toolName, decision);
  }

  private async evaluateBase(ctx: PolicyEvaluationContext): Promise<PolicyDecision> {
    const { toolName, input, cwd, toolReadOnly } = ctx;

    if (toolName === "read" || toolName === "glob" || toolName === "grep") {
      const targetPath = typeof input["path"] === "string" ? input["path"] : "";
      if (targetPath) {
        try {
          resolveSafePath(cwd, targetPath, { mode: "read", access: this.pathAccess });
        } catch (err) {
          return {
            action: "deny",
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return { action: "allow", riskLevel: "read" };
    }

    if (toolName === "write") {
      const targetPath = typeof input["path"] === "string" ? input["path"] : "";
      const content = typeof input["content"] === "string" ? input["content"] : "";

      let resolvedPath: string;
      try {
        resolvedPath = resolveSafePath(cwd, targetPath || ".", {
          mode: "write",
          access: this.pathAccess,
        });
      } catch (err) {
        return {
          action: "deny",
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      const relPath = relative(resolve(cwd), resolvedPath) || targetPath;
      const displayPath = targetPath || relPath;
      const overwriting = existsSync(resolvedPath);
      const bytes = Buffer.byteLength(content, "utf8");
      const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      const modeLabel = overwriting ? "overwrite (auto-backup enabled)" : "create";
      const diff =
        ctx.skipDiffPreview === true
          ? undefined
          : buildWriteDiffPreview(resolvedPath, displayPath, content, overwriting);

      return {
        action: "ask",
        request: {
          toolName: "write",
          riskLevel: "write",
          summary: `write (${modeLabel}) ${displayPath}`,
          reason: overwriting
            ? "Overwriting an existing workspace file requires explicit user approval"
            : "Creating a new workspace file requires explicit user approval",
          details: `Bytes: ${bytes}, Lines: ${lines}\nPreview:\n${previewText(content)}`,
          grantKey: "workspace:write",
          targetPath: displayPath,
          ...(diff ? { diff } : {}),
        },
      };
    }

    if (toolName === "edit") {
      const targetPath = typeof input["path"] === "string" ? input["path"] : "";
      const oldText = typeof input["oldText"] === "string" ? input["oldText"] : "";
      const newText = typeof input["newText"] === "string" ? input["newText"] : "";

      let resolvedPath: string;
      try {
        resolvedPath = resolveSafePath(cwd, targetPath || ".", {
          mode: "write",
          access: this.pathAccess,
        });
      } catch (err) {
        return {
          action: "deny",
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      const relPath = relative(resolve(cwd), resolvedPath) || targetPath;
      const displayPath = targetPath || relPath;
      const diff =
        ctx.skipDiffPreview === true
          ? undefined
          : buildEditDiffPreview(resolvedPath, displayPath, oldText, newText);

      return {
        action: "ask",
        request: {
          toolName: "edit",
          riskLevel: "write",
          summary: `edit (auto-backup enabled) ${displayPath}`,
          reason: "Modifying a workspace file requires explicit user approval",
          details: `- old:\n${previewText(oldText, 160)}\n+ new:\n${previewText(newText, 160)}`,
          grantKey: "workspace:write",
          targetPath: displayPath,
          ...(diff ? { diff } : {}),
        },
      };
    }

    if (toolName === "bash") {
      const command = typeof input["command"] === "string" ? input["command"] : "";

      const ast = await analyzeBashAst(command, this.bashAstParser);

      // Defense in depth: evaluate all AST semantic violations + regex baseline rules.
      // When AST parsed cleanly without syntax errors, `astFallbackOnly` rules defer to
      // semantic AST inspection to prevent quoted-argument / identifier false positives.
      const astClean = ast.available && !ast.hasSyntaxError;
      const violations: Array<
        BashForbiddenViolation | { readonly category?: BashForbiddenCategory; readonly reason: string }
      > = [...ast.forbiddenViolations];
      for (const rule of this.forbiddenBashRules) {
        if (rule.astFallbackOnly && astClean) {
          continue;
        }
        if (rule.pattern.test(command)) {
          violations.push({
            reason: rule.reason,
            ...(rule.category ? { category: rule.category } : {}),
          });
        }
      }

      if (violations.length > 0) {
        const hardDeny = violations.find((v) => !this.isDemotedInContainer(v.category));
        if (hardDeny) {
          return {
            action: "deny",
            reason: hardDeny.reason,
          };
        }
        // Container mode: demoted categories remain Fail-Closed single-use L2 approvals (no grantKey).
        return {
          action: "ask",
          request: {
            toolName: "bash",
            riskLevel: "exec",
            summary: `bash (container): ${command.replace(/\s+/g, " ").slice(0, 80)}`,
            reason: `Container-profile approval required: ${violations[0]!.reason}`,
            details: command,
            command,
          },
        };
      }

      // Fail-Closed when WASM AST parser is unavailable or command has syntax errors
      if (!ast.available) {
        return {
          action: "ask",
          request: {
            toolName: "bash",
            riskLevel: "exec",
            summary: `bash: ${command.replace(/\s+/g, " ").slice(0, 80)}`,
            reason: `Bash AST parser unavailable (${ast.unavailableReason ?? "unknown error"}); Fail-Closed single-use approval required`,
            details: command,
            command,
          },
        };
      }

      if (ast.hasSyntaxError) {
        return {
          action: "ask",
          request: {
            toolName: "bash",
            riskLevel: "exec",
            summary: `bash: ${command.replace(/\s+/g, " ").slice(0, 80)}`,
            reason: "Shell command contains syntax errors or unparseable fragments; Fail-Closed single-use approval required",
            details: command,
            command,
          },
        };
      }

      if (
        ast.readOnlySafeStructure &&
        ast.readOnlyStatements.length > 0 &&
        ast.readOnlyStatements.every((pipeline) => {
          if (pipeline.length === 1 && pipeline[0] && isSameCwdNoOpParsedCd(pipeline[0], cwd)) {
            return true;
          }
          return pipeline.every((cmd) => isStrictReadOnlyParsedCommand(cmd));
        })
      ) {
        return { action: "allow", riskLevel: "read" };
      }

      let grantKey: string | undefined;
      if (
        !ast.hasUnsupportedConstruct &&
        !ast.hasUnsafeRedirect &&
        ast.singleSimpleCommand
      ) {
        const { leadingCdTarget, command: simpleCmd } = ast.singleSimpleCommand;
        const cdOk =
          leadingCdTarget === undefined ||
          (cwd !== undefined &&
            canonicalizeDir(resolve(cwd, leadingCdTarget)) === canonicalizeDir(cwd));
        if (cdOk) {
          grantKey = deriveGrantKeyFromParsedCommand(simpleCmd);
        }
      }

      return {
        action: "ask",
        request: {
          toolName: "bash",
          riskLevel: "exec",
          summary: `bash: ${command.replace(/\s+/g, " ").slice(0, 80)}`,
          reason: "Executing a non-readonly shell command requires explicit user approval",
          details: command,
          ...(grantKey ? { grantKey } : {}),
          command,
        },
      };
    }

    if (toolName === "web_search") {
      const query = typeof input["query"] === "string" ? input["query"].trim() : "";
      const count = typeof input["count"] === "number" ? input["count"] : undefined;
      return {
        action: "ask",
        request: {
          toolName: "web_search",
          riskLevel: "exec",
          summary: `web_search: ${query.replace(/\s+/g, " ").slice(0, 80) || "(empty query)"}`,
          reason: "Outbound web search requires explicit user approval (L2)",
          details: `Query: ${query || "(empty)"}${count !== undefined ? `\nMax results: ${count}` : ""}`,
          grantKey: "tool:web_search",
        },
      };
    }

    if (toolName === "web_fetch") {
      const url = typeof input["url"] === "string" ? input["url"].trim() : "";
      if (url) {
        try {
          validatePublicHttpUrl(url);
        } catch (err) {
          return {
            action: "deny",
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return {
        action: "ask",
        request: {
          toolName: "web_fetch",
          riskLevel: "exec",
          summary: `web_fetch: ${url.slice(0, 80) || "(empty url)"}`,
          reason: "Fetching an external web page requires explicit user approval (L2)",
          details: `URL: ${url || "(empty)"}`,
          grantKey: "tool:web_fetch",
        },
      };
    }

    if (toolReadOnly === true) {
      return { action: "allow", riskLevel: "read" };
    }

    return {
      action: "ask",
      request: {
        toolName,
        riskLevel: "exec",
        summary: `tool:${toolName}`,
        reason: `Executing non-readonly tool "${toolName}" requires explicit user approval`,
        details: previewText(JSON.stringify(input)),
        grantKey: `tool:${toolName}`,
      },
    };
  }
}
