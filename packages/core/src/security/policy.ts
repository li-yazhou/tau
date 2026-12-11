import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
import {
  analyzeBashAst,
  type BashAstParserAdapter,
  type ParsedBashCommand,
} from "./bash-ast.js";
import { resolveSafePath } from "./path-guard.js";
import { validatePublicHttpUrl } from "./url-guard.js";
import type {
  ExecutionMode,
  PolicyDecision,
  PolicyEvaluationContext,
  SecurityPolicy,
} from "./types.js";

export interface ForbiddenCommandRule {
  readonly pattern: RegExp;
  readonly reason: string;
}

/**
 * L3 Absolute Red-Line rules for bash commands.
 * Matches are ALWAYS hard-denied without offering an approval bypass.
 */
export const FORBIDDEN_BASH_RULES: readonly ForbiddenCommandRule[] = [
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|builtin|env|nohup|time)\s+)*(?:\/[\w./-]*\/)?rm(?=\s|$)/i,
    reason: "Physical file deletion (rm) is permanently forbidden by tau safety policy; ask the user to delete files manually",
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|builtin|env)\s+)*(?:\/[\w./-]*\/)?(?:unlink|rmdir|shred|srm|wipe)(?=\s|$)/i,
    reason: "Physical file/directory deletion (unlink/rmdir/shred) is permanently forbidden by tau safety policy",
  },
  {
    pattern: /\bxargs\b[^\n]*\b(?:rm|unlink|rmdir|shred)\b/i,
    reason: "Piped deletion via xargs is permanently forbidden by tau safety policy",
  },
  {
    pattern: /\bfind\b[^\n]*(?:-delete\b|-exec(?:dir)?\s+(?:\/[\w./-]*\/)?(?:rm|unlink|rmdir)\b)/i,
    reason: "Deletion via find (-delete / -exec rm) is permanently forbidden by tau safety policy",
  },
  {
    pattern: /\b(?:os\.remove|os\.unlink|shutil\.rmtree|fs\.rm(?:Sync)?|fs\.unlink(?:Sync)?|fs\.rmdir(?:Sync)?|rmSync|unlinkSync|rmdirSync)\s*\(/,
    reason: "Scripted file deletion (Python/Node) is permanently forbidden by tau safety policy",
  },
  {
    pattern: /\.\s*unlink\s*\(/,
    reason: "Scripted Path.unlink() deletion is permanently forbidden by tau safety policy",
  },
  {
    pattern: /\bgit\s+clean\b/i,
    reason: "Destructive git clean (deletes untracked files) is permanently forbidden",
  },
  {
    pattern: /\bgit\s+rm\b/i,
    reason: "Destructive git rm (deletes tracked files) is permanently forbidden",
  },
  {
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: "Destructive git reset --hard discards uncommitted work and is permanently forbidden",
  },
  {
    pattern: /\bgit\s+checkout\s+(?:--(?:\s|$)|\.(?:\s|$))/i,
    reason: "Destructive git checkout discards uncommitted changes and is permanently forbidden",
  },
  {
    pattern: /\bgit\s+restore\b/i,
    reason: "Destructive git restore may discard uncommitted changes and is permanently forbidden",
  },
  {
    pattern: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f)\b/i,
    reason: "Force push to remote is permanently forbidden",
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else|command|env)\s+)*(?:\/[\w./-]*\/)?truncate(?=\s|$)/i,
    reason: "Destructive file truncation (truncate) is permanently forbidden",
  },
  {
    pattern: /\b(mkfs(?:\.\w+)?|dd\s+if=|shutdown|reboot|halt|poweroff|diskutil\s+erase)\b/i,
    reason: "High-risk system/disk command is permanently forbidden",
  },
  {
    pattern: /(?:^|[;&|(\n`"'])\s*(?:(?:then|do|else)\s+)*(?:sudo|doas|su)(?=\s|$)/i,
    reason: "Elevated privilege execution (sudo/doas/su) is permanently forbidden",
  },
  {
    pattern: /\bchmod\s+-R\s+777\b/i,
    reason: "Recursive world-writable chmod 777 is permanently forbidden",
  },
  {
    pattern: /\b(curl|wget)\b[^\n]*\|\s*(sh|bash|zsh)\b/i,
    reason: "Piping remote script directly into shell is permanently forbidden",
  },
  {
    pattern: /(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.(?:ssh|aws|gnupg)\b/i,
    reason: "Accessing user credential directories (~/.ssh, ~/.aws, ~/.gnupg) is permanently forbidden",
  },
  {
    pattern: /\.tau\/backups\b/,
    reason: "Touching tau safety backup directory (.tau/backups) from shell is permanently forbidden",
  },
  {
    pattern: /\.git\/(?:objects|refs|HEAD|config)\b/,
    reason: "Accessing git internal objects/refs from shell is permanently forbidden",
  },
  {
    pattern: /(?:^|[\s"'=/:])\.env(?:\.(?!example\b|sample\b|template\b)[\w.-]+)?(?=$|[\s"'`;&|)])/i,
    reason: "Accessing secret .env files from shell is permanently forbidden",
  },
];

/**
 * Quote-aware removal of strictly zero-side-effect stderr/fd redirections:
 * `2>/dev/null`, `2> /dev/null`, `2>&1`, `1>&2`.
 * Never strips real file redirections (`> file`, `>> file`, `2> file`) or anything inside quotes.
 */
function stripHarmlessFdRedirections(command: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;

    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      out += ch;
      if (ch === "\\" && i + 1 < command.length) {
        out += command[++i] ?? "";
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (ch === "\\" && i + 1 < command.length) {
      out += ch + (command[++i] ?? "");
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }

    const prev = i === 0 ? " " : (command[i - 1] ?? " ");
    const atBoundary = /[\s;&|]/.test(prev);
    if (atBoundary) {
      const rest = command.slice(i);
      const match = /^(?:2>\s*\/dev\/null|2>&1|1>&2)(?=$|[\s;&|])/.exec(rest);
      if (match) {
        out += " ";
        i += match[0].length - 1;
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/**
 * Quote-aware check for shell control/expansion syntax that disqualifies
 * L0 read-only execution or reusable session-prefix granting.
 * - Newlines are always rejected.
 * - Single-quoted strings are fully literal in bash.
 * - Double-quoted strings still expand backticks, `$(...)`, and `${...}`, so those are rejected.
 * - Unquoted `>`, `<`, `(`, `)`, backticks, `$(`, `${`, single `&`, and `||` are always rejected.
 * - Unquoted `;`, `&&`, and single `|` are rejected unless `allowReadOnlyComposition` is true.
 */
function hasUnsafeShellControl(command: string, allowReadOnlyComposition: boolean): boolean {
  if (/[\n\r]/.test(command)) {
    return true;
  }

  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (ch === undefined) continue;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`" || (ch === "$" && (next === "(" || next === "{"))) {
        return true;
      }
      continue;
    }

    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">" || ch === "<" || ch === "`" || ch === "(" || ch === ")") {
      return true;
    }
    if (ch === "$" && (next === "(" || next === "{")) {
      return true;
    }
    if (ch === ";") {
      if (!allowReadOnlyComposition) {
        return true;
      }
      continue;
    }
    if (ch === "&") {
      // Single `&` (backgrounding) is ALWAYS rejected; `&&` is allowed only in read-only composition mode
      if (allowReadOnlyComposition && next === "&" && command[i + 2] !== "&") {
        i++;
        continue;
      }
      return true;
    }
    if (ch === "|") {
      if (!allowReadOnlyComposition || next === "|") {
        return true;
      }
    }
  }

  return quote !== null;
}

/**
 * Splits a shell command on unquoted `;` and `&&` into individual statements.
 * Rejects unclosed quotes or empty statements (except benign trailing `;`).
 */
function splitReadOnlyStatements(command: string): string[] | null {
  const statements: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;

    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i] ?? "";
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === "\\" && i + 1 < command.length) {
      current += ch + (command[++i] ?? "");
    } else if (ch === ";") {
      const trimmed = current.trim();
      if (!trimmed) return null;
      statements.push(trimmed);
      current = "";
    } else if (ch === "&" && command[i + 1] === "&") {
      const trimmed = current.trim();
      if (!trimmed) return null;
      statements.push(trimmed);
      current = "";
      i++;
    } else {
      current += ch;
    }
  }

  if (quote !== null) {
    return null;
  }
  const tail = current.trim();
  if (tail) {
    statements.push(tail);
  }
  return statements.length > 0 ? statements : null;
}

function canonicalizeDir(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameCwdNoOpCd(segment: string, cwd: string | undefined): boolean {
  if (!cwd) return false;
  const tokens = tokenizeSimpleCommand(segment);
  if (!tokens || tokens.length !== 2 || tokens[0] !== "cd") {
    return false;
  }
  const target = tokens[1];
  if (!target) return false;
  return canonicalizeDir(resolve(cwd, target)) === canonicalizeDir(cwd);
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

function tokenizeSimpleCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i] ?? "";
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[++i] ?? "";
    } else {
      current += ch;
    }
  }

  if (quote !== null) {
    return null;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Splits a shell command on unquoted single pipes `|`.
 * Rejects `||` (logical OR), unclosed quotes, or empty segments.
 */
function splitReadOnlyPipeline(command: string): string[] | null {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === undefined) continue;

    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i] ?? "";
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === "\\" && i + 1 < command.length) {
      current += ch + (command[++i] ?? "");
    } else if (ch === "|") {
      if (command[i + 1] === "|") {
        // Logical OR `||` is not a read-only pipeline
        return null;
      }
      const trimmed = current.trim();
      if (!trimmed) return null;
      segments.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }

  if (quote !== null) {
    return null;
  }
  const tail = current.trim();
  if (!tail) return null;
  segments.push(tail);
  return segments;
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

function isStrictReadOnlySingleSegment(segment: string): boolean {
  const tokens = tokenizeSimpleCommand(segment);
  if (!tokens || tokens.length === 0) {
    return false;
  }

  const bin = tokens[0];
  if (!bin) return false;
  return isStrictReadOnlyTokens(bin, tokens.slice(1));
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

/**
 * Strictly checks whether a bash command (including pure read-only pipelines,
 * `;`/`&&`-chained read-only statements, harmless `2>/dev/null`/`2>&1`, and no-op `cd <cwd>`)
 * is guaranteed read-only (L0).
 * Errs on the side of caution: any real file redirection, backgrounding `&`, `||`,
 * command substitution, forbidden L3 pattern, `cd` outside `cwd`, or non-readonly segment returns false.
 */
export function isStrictReadOnlyBashCommand(command: string, cwd?: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || matchForbiddenBashCommand(trimmed)) {
    return false;
  }

  const normalized = stripHarmlessFdRedirections(trimmed).trim();
  if (!normalized || hasUnsafeShellControl(normalized, true)) {
    return false;
  }

  const statements = splitReadOnlyStatements(normalized);
  if (!statements || statements.length === 0) {
    return false;
  }

  return statements.every((stmt) => {
    if (isSameCwdNoOpCd(stmt, cwd)) {
      return true;
    }
    const segments = splitReadOnlyPipeline(stmt);
    if (!segments || segments.length === 0) {
      return false;
    }
    return segments.every((segment) => isStrictReadOnlySingleSegment(segment));
  });
}

/**
 * Derives a safe session-level grant key for a simple bash command (e.g. `bash:pnpm test`).
 * Strips harmless `2>/dev/null` / `2>&1` and an optional leading no-op `cd <same-cwd> &&`.
 * Returns undefined for compound, piped, redirected, or substituted commands so they
 * can only be approved once (`allow_once`) and never piggyback on a session prefix grant.
 */
export function deriveBashGrantKey(command: string, cwd?: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) {
    return undefined;
  }

  let normalized = stripHarmlessFdRedirections(trimmed).trim();

  // Allow stripping a single leading no-op `cd <same-cwd> && <simple-command>`
  if (cwd) {
    const stmts = splitReadOnlyStatements(normalized);
    if (stmts && stmts.length === 2 && stmts[0] && stmts[1] && isSameCwdNoOpCd(stmts[0], cwd)) {
      // Verify the separator between stmts[0] and stmts[1] wasn't hidden behind unsafe control in stmts[1]
      normalized = stmts[1];
    }
  }

  if (!normalized || hasUnsafeShellControl(normalized, false)) {
    return undefined;
  }

  const tokens = tokenizeSimpleCommand(normalized);
  if (!tokens || tokens.length === 0) {
    return undefined;
  }

  const bin = tokens[0];
  if (!bin) return undefined;

  const baseBin = basename(bin).toLowerCase();
  if (NON_GRANTABLE_SESSION_BINARIES.has(baseBin)) {
    return undefined;
  }
  if (
    INLINE_EVAL_RUNNERS.has(baseBin) &&
    tokens.slice(1).some((arg) => INLINE_EVAL_FLAGS.has(arg) || arg.startsWith("--eval="))
  ) {
    return undefined;
  }

  const second = tokens[1];
  if (SUBCOMMAND_RUNNERS.has(bin) && second && !second.startsWith("-")) {
    return `bash:${bin} ${second}`;
  }

  return `bash:${bin}`;
}

const MAX_DIFF_INPUT_BYTES = 64 * 1024;
const MAX_DIFF_LINES = 120;
const MAX_DIFF_CHARS = 6_000;

function truncateUnifiedDiff(patch: string): string {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  // Drop trailing empty split element if present
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  // Drop leading `===...` index banner produced by jsdiff for cleaner rendering
  const cleaned = lines[0]?.startsWith("===") ? lines.slice(1) : lines;

  let truncated = cleaned;
  let omittedLines = 0;
  if (cleaned.length > MAX_DIFF_LINES) {
    truncated = cleaned.slice(0, MAX_DIFF_LINES);
    omittedLines = cleaned.length - MAX_DIFF_LINES;
  }

  let joined = truncated.join("\n");
  if (joined.length > MAX_DIFF_CHARS) {
    joined = `${joined.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)`;
  } else if (omittedLines > 0) {
    joined = `${joined}\n... (+${omittedLines} more lines)`;
  }
  return joined;
}

function buildUnifiedDiff(
  displayPath: string,
  oldText: string,
  newText: string,
  options?: { isNewFile?: boolean }
): string | undefined {
  if (
    Buffer.byteLength(oldText, "utf8") > MAX_DIFF_INPUT_BYTES ||
    Buffer.byteLength(newText, "utf8") > MAX_DIFF_INPUT_BYTES
  ) {
    return undefined;
  }
  const oldName = options?.isNewFile ? "/dev/null" : `a/${displayPath}`;
  const newName = `b/${displayPath}`;
  const patch = createTwoFilesPatch(oldName, newName, oldText, newText, "", "", {
    context: 3,
  });
  return truncateUnifiedDiff(patch);
}

function readExistingTextForDiff(resolvedPath: string): string | null {
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size > MAX_DIFF_INPUT_BYTES) {
      return null;
    }
    return readFileSync(resolvedPath, "utf8");
  } catch {
    return null;
  }
}

function previewText(text: string, maxChars: number = 240): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}\n... (+${normalized.length - maxChars} chars)`;
}

export interface DefaultSecurityPolicyOptions {
  readonly forbiddenBashRules?: readonly ForbiddenCommandRule[];
  /** Optional custom Bash AST parser adapter (mainly for deterministic fault-injection tests). */
  readonly bashAstParser?: BashAstParserAdapter;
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

  constructor(options?: DefaultSecurityPolicyOptions) {
    this.forbiddenBashRules = options?.forbiddenBashRules ?? FORBIDDEN_BASH_RULES;
    if (options?.bashAstParser) {
      this.bashAstParser = options.bashAstParser;
    }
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
          resolveSafePath(cwd, targetPath, { mode: "read" });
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
        resolvedPath = resolveSafePath(cwd, targetPath || ".", { mode: "write" });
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
      const existingContent = overwriting ? readExistingTextForDiff(resolvedPath) : "";
      const diff =
        existingContent !== null
          ? buildUnifiedDiff(displayPath, existingContent, content, { isNewFile: !overwriting })
          : undefined;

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
        resolvedPath = resolveSafePath(cwd, targetPath || ".", { mode: "write" });
      } catch (err) {
        return {
          action: "deny",
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      const relPath = relative(resolve(cwd), resolvedPath) || targetPath;
      const displayPath = targetPath || relPath;
      let diff: string | undefined;
      const existingContent = existsSync(resolvedPath)
        ? readExistingTextForDiff(resolvedPath)
        : null;
      if (existingContent !== null && oldText.length > 0 && existingContent.includes(oldText)) {
        const patchedContent = existingContent.replace(oldText, newText);
        diff = buildUnifiedDiff(displayPath, existingContent, patchedContent);
      } else {
        diff = buildUnifiedDiff(displayPath, oldText, newText);
      }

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

      // Defense in depth: L3 hard-deny via both AST semantics and regex baseline
      if (ast.forbiddenReason) {
        return {
          action: "deny",
          reason: ast.forbiddenReason,
        };
      }
      const forbidden = matchForbiddenBashCommand(command, this.forbiddenBashRules);
      if (forbidden) {
        return {
          action: "deny",
          reason: forbidden.reason,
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
