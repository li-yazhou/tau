import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node as SyntaxNode } from "web-tree-sitter";

const MAX_NESTED_SHELL_DEPTH = 3;

export type BashForbiddenCategory =
  | "physical_delete"
  | "destructive_git"
  | "privilege_escalation"
  | "system_disk"
  | "remote_pipe_exec"
  | "credential_dir"
  | "secret_file"
  | "internal_protected_path";

export interface BashForbiddenViolation {
  readonly category: BashForbiddenCategory;
  readonly reason: string;
}

export interface ParsedBashCommand {
  /** Statically unquoted command name when resolvable (e.g. `r"m"` -> `"rm"`). */
  readonly name: string | null;
  /** Lowercased basename of `name` when resolvable (e.g. `/bin/rm` -> `"rm"`). */
  readonly baseName: string | null;
  /** Statically unquoted argument values (null entries indicate dynamic/unresolvable args). */
  readonly args: readonly (string | null)[];
  readonly hasDynamicName: boolean;
  readonly hasDynamicArgs: boolean;
  readonly hasVariableAssignments: boolean;
  readonly rawText: string;
}

export interface BashAstAnalysis {
  /** False when the WASM parser failed to initialize (callers must Fail-Closed). */
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly hasSyntaxError: boolean;
  /** True when the tree contains control flow, subshells, substitutions, expansions, backgrounding, or `||`. */
  readonly hasUnsupportedConstruct: boolean;
  /** True when any redirection is not one of the zero-side-effect stderr forms (`2>/dev/null`, `2>&1`, `1>&2`). */
  readonly hasUnsafeRedirect: boolean;
  /** All commands found anywhere in the AST (including subshells, substitutions, and `sh -c`). */
  readonly commands: readonly ParsedBashCommand[];
  /** Categorized red-line violations detected semantically across the entire AST. */
  readonly forbiddenViolations: readonly BashForbiddenViolation[];
  /** Immediate L3 red-line violation detected semantically from the AST (first violation). */
  readonly forbiddenReason?: string;
  /** True only when the entire tree is a pure sequence/pipeline of simple static commands with harmless redirects. */
  readonly readOnlySafeStructure: boolean;
  /**
   * Top-level statement list (each statement is a pipeline of simple commands) when
   * `readOnlySafeStructure` is true.
   */
  readonly readOnlyStatements: readonly (readonly ParsedBashCommand[])[];
  /**
   * Present only when the entire AST is a single simple command (optionally preceded by a
   * single `cd <dir> &&` statement, with harmless stderr redirects and no expansions/pipes).
   */
  readonly singleSimpleCommand?: {
    readonly leadingCdTarget?: string;
    readonly command: ParsedBashCommand;
  };
}

export interface BashAstParserAdapter {
  parse(command: string): {
    readonly rootNode: SyntaxNode;
    delete(): void;
  } | null;
}

let sharedParserPromise: Promise<BashAstParserAdapter> | null = null;

function resolveWasmAsset(specifier: string, fallbackFileName: string): string {
  const candidates: Array<() => string> = [
    () => createRequire(import.meta.url).resolve(specifier),
  ];

  try {
    const selfPath = fileURLToPath(import.meta.url);
    const realSelfPath = existsSync(selfPath) ? realpathSync(selfPath) : selfPath;
    let dir = dirname(realSelfPath);
    const siblingWasm = join(dir, fallbackFileName);
    if (existsSync(siblingWasm)) {
      candidates.push(() => siblingWasm);
    }
    for (let depth = 0; depth < 7; depth++) {
      const corePkg = join(dir, "packages", "core", "package.json");
      if (existsSync(corePkg)) {
        candidates.push(() => createRequire(corePkg).resolve(specifier));
        break;
      }
      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Ignore path walk errors; primary resolver error will surface below
  }

  let lastError: unknown;
  for (const resolver of candidates) {
    try {
      return resolver();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to resolve WASM asset "${specifier}"`);
}

async function loadSharedBashParser(): Promise<BashAstParserAdapter> {
  const coreWasmPath = resolveWasmAsset(
    "web-tree-sitter/web-tree-sitter.wasm",
    "web-tree-sitter.wasm"
  );
  const bashWasmPath = resolveWasmAsset(
    "tree-sitter-bash/tree-sitter-bash.wasm",
    "tree-sitter-bash.wasm"
  );

  await Parser.init({
    locateFile: (scriptName: string) =>
      scriptName === "web-tree-sitter.wasm" ? coreWasmPath : scriptName,
  });

  const bashLanguage = await Language.load(bashWasmPath);
  const parser = new Parser();
  parser.setLanguage(bashLanguage);

  return {
    parse(command: string) {
      return parser.parse(command);
    },
  };
}

async function getSharedBashParser(): Promise<BashAstParserAdapter> {
  if (!sharedParserPromise) {
    sharedParserPromise = loadSharedBashParser().catch((err) => {
      // Allow a future call to retry if transient failure occurred, while surfacing error now.
      sharedParserPromise = null;
      throw err;
    });
  }
  return sharedParserPromise;
}

/**
 * Optional startup warmup to load the Bash WASM grammar ahead of the first bash tool call.
 * Safe to call multiple times (single-flight cached).
 */
export async function warmupBashAstParser(): Promise<void> {
  await getSharedBashParser();
}

interface StaticLiteralResult {
  readonly value: string | null;
  readonly isDynamic: boolean;
}

/**
 * Attempts to statically unquote a Bash argument/name AST node.
 * Handles `word`, `number`, `raw_string`, static double-quoted `string`, `ansi_c_string`,
 * and `concatenation` (defeating obfuscations such as `r"m"`, `''rm`, `r\m`).
 * Any variable/command/arithmetic expansion marks `isDynamic = true` and returns `value = null`.
 */
function extractStaticLiteral(node: SyntaxNode): StaticLiteralResult {
  switch (node.type) {
    case "word":
      return { value: unescapeBareWord(node.text), isDynamic: false };
    case "number":
      return { value: node.text, isDynamic: false };
    case "raw_string":
      // Single-quoted literal `'...'`
      return {
        value: node.text.length >= 2 ? node.text.slice(1, -1) : "",
        isDynamic: false,
      };
    case "ansi_c_string": {
      // `$'...'`
      const inner = node.text.startsWith("$'") && node.text.endsWith("'")
        ? node.text.slice(2, -1)
        : node.text;
      return { value: unescapeAnsiC(inner), isDynamic: false };
    }
    case "string": {
      let out = "";
      for (const child of node.children) {
        if (child.type === '"' || child.type === "'") {
          continue;
        }
        if (child.type === "string_content") {
          out += unescapeDoubleQuoted(child.text);
        } else {
          // command_substitution, simple_expansion, expansion, arithmetic_expansion, etc.
          return { value: null, isDynamic: true };
        }
      }
      return { value: out, isDynamic: false };
    }
    case "concatenation": {
      let out = "";
      for (const child of node.namedChildren) {
        const part = extractStaticLiteral(child);
        if (part.isDynamic || part.value === null) {
          return { value: null, isDynamic: true };
        }
        out += part.value;
      }
      return { value: out, isDynamic: false };
    }
    case "command_name": {
      const first = node.namedChildren[0];
      if (!first) return { value: null, isDynamic: true };
      return extractStaticLiteral(first);
    }
    default:
      return { value: null, isDynamic: true };
  }
}

function unescapeBareWord(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      out += raw[++i] ?? "";
    } else if (ch !== undefined) {
      out += ch;
    }
  }
  return out;
}

function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (ch === "\\" && next !== undefined && (next === '"' || next === "\\" || next === "$" || next === "`")) {
      out += next;
      i++;
    } else if (ch !== undefined) {
      out += ch;
    }
  }
  return out;
}

function unescapeAnsiC(raw: string): string {
  return raw.replace(/\\(?:x([0-9a-fA-F]{2})|([0-7]{1,3})|([nrt'"\\]))/g, (_m, hex, oct, esc) => {
    if (typeof hex === "string") {
      return String.fromCharCode(parseInt(hex, 16));
    }
    if (typeof oct === "string") {
      return String.fromCharCode(parseInt(oct, 8));
    }
    switch (esc) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return String(esc ?? "");
    }
  });
}

function isHarmlessFileRedirect(node: SyntaxNode): boolean {
  if (node.type !== "file_redirect") {
    return false;
  }
  const descriptor = node.childForFieldName("descriptor")?.text ?? "";
  const destinationNode = node.childForFieldName("destination");
  if (!destinationNode) {
    return false;
  }
  const dest = extractStaticLiteral(destinationNode);
  if (dest.isDynamic || dest.value === null) {
    return false;
  }

  // Locate the redirect operator token among anonymous children
  const op = node.children.find((c) => !c.isNamed)?.text ?? "";

  if (descriptor === "2" && op === ">" && dest.value === "/dev/null") {
    return true;
  }
  if (descriptor === "2" && op === ">&" && dest.value === "1") {
    return true;
  }
  if (descriptor === "1" && op === ">&" && dest.value === "2") {
    return true;
  }
  return false;
}

function parseCommandNodeWithRawArgs(node: SyntaxNode): {
  readonly parsed: ParsedBashCommand;
  readonly rawArgs: readonly string[];
} {
  const nameNode = node.childForFieldName("name");
  const nameRes = nameNode ? extractStaticLiteral(nameNode) : { value: null, isDynamic: true };
  const name = nameRes.value;
  const baseName = name ? basename(name).toLowerCase() : null;

  const args: (string | null)[] = [];
  const rawArgs: string[] = [];
  let hasDynamicArgs = false;
  let hasVariableAssignments = false;

  for (const child of node.namedChildren) {
    if (child.id === nameNode?.id) {
      continue;
    }
    if (child.type === "variable_assignment") {
      hasVariableAssignments = true;
      continue;
    }
    if (child.type === "file_redirect" || child.type === "heredoc_redirect" || child.type === "herestring_redirect") {
      continue;
    }
    const argRes = extractStaticLiteral(child);
    args.push(argRes.value);
    rawArgs.push(child.text);
    if (argRes.isDynamic) {
      hasDynamicArgs = true;
    }
  }

  return {
    parsed: {
      name,
      baseName,
      args,
      hasDynamicName: nameRes.isDynamic,
      hasDynamicArgs,
      hasVariableAssignments,
      rawText: node.text,
    },
    rawArgs,
  };
}

function parseCommandNode(node: SyntaxNode): ParsedBashCommand {
  return parseCommandNodeWithRawArgs(node).parsed;
}

const WRAPPER_BINARIES = new Set([
  "command",
  "builtin",
  "nohup",
  "time",
  "nice",
  "exec",
]);

const HARD_FORBIDDEN_DELETE_BINS = new Set([
  "rm",
  "unlink",
  "rmdir",
  "shred",
  "srm",
  "wipe",
]);

const HARD_FORBIDDEN_SYSTEM_BINS = new Set([
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
]);

const SAFE_DD_OUTPUT_DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

const DANGEROUS_DD_INPUT_DEVICE_PATTERN =
  /^\/dev\/(?:sd|hd|vd|xvd|nvme|disk|rdisk|mmcblk|loop|md\d|dm-|mapper\/|mem$|kmem$|port$)/i;

const DANGEROUS_DD_RAW_DEV_PATTERN =
  /\/dev\/(?:sd|hd|vd|xvd|nvme|disk|rdisk|mmcblk|loop|md\d|dm-|mapper\/|mem\b|kmem\b|port\b)/i;

const SAFE_DD_DYNAMIC_READ_ARG_PATTERN = /^(?:if|bs|ibs|skip|iseek|count|status|iflag)=/i;

function isDangerousDdOutputTarget(target: string): boolean {
  const normalized = target.trim();
  if (!normalized) return true;
  if (SAFE_DD_OUTPUT_DEVICES.has(normalized)) return false;
  return (
    normalized.startsWith("/dev/") ||
    normalized.startsWith("/proc/") ||
    normalized.startsWith("/sys/") ||
    normalized.startsWith("/boot/")
  );
}

function isDangerousDdArgs(
  args: readonly (string | null)[],
  rawArgs: readonly string[]
): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const rawArg = rawArgs[i] ?? "";
    if (arg === null || arg === undefined) {
      // Fail-Closed on dynamic operands unless unambiguously a safe read-only operand key
      if (!SAFE_DD_DYNAMIC_READ_ARG_PATTERN.test(rawArg) || DANGEROUS_DD_RAW_DEV_PATTERN.test(rawArg)) {
        return true;
      }
      continue;
    }
    const lower = arg.toLowerCase();
    if (lower.startsWith("of=")) {
      if (isDangerousDdOutputTarget(arg.slice(3))) {
        return true;
      }
    } else if (lower.startsWith("if=")) {
      if (DANGEROUS_DD_INPUT_DEVICE_PATTERN.test(arg.slice(3))) {
        return true;
      }
    }
  }
  return false;
}

const HARD_FORBIDDEN_PRIVILEGE_BINS = new Set(["sudo", "doas", "su"]);

const SHELL_INTERPRETER_BINS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);

const SCRIPT_INTERPRETER_BINS = new Set(["python", "python3", "node", "tsx", "bun", "deno"]);

const SCRIPT_DELETE_PATTERN =
  /\b(?:os\.remove|os\.unlink|shutil\.rmtree|fs\.rm(?:Sync)?|fs\.unlink(?:Sync)?|fs\.rmdir(?:Sync)?|rmSync|unlinkSync|rmdirSync)\s*\(|\.\s*unlink\s*\(/;

const SENSITIVE_CREDENTIAL_DIR_PATTERN =
  /(?:^|[\s"'=/:])(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.(?:ssh|aws|gnupg)(?:$|\/)/i;

const SENSITIVE_ENV_PATH_PATTERN =
  /(?:^|[/\\=:])\.env(?:\.(?!example\b|sample\b|template\b)[\w.-]+)?$/i;

const SENSITIVE_GIT_INTERNAL_PATTERN = /(?:^|[/\\])\.git\/(?:objects|refs|HEAD|config)(?:$|\/)/;
const SENSITIVE_BACKUP_PATH_PATTERN = /(?:^|[/\\])\.tau\/backups(?:$|\/)/;

function checkSensitivePathToken(token: string): BashForbiddenViolation | undefined {
  if (SENSITIVE_CREDENTIAL_DIR_PATTERN.test(token)) {
    return {
      category: "credential_dir",
      reason: "Accessing user credential directories (~/.ssh, ~/.aws, ~/.gnupg) is permanently forbidden",
    };
  }
  if (SENSITIVE_BACKUP_PATH_PATTERN.test(token)) {
    return {
      category: "internal_protected_path",
      reason: "Touching tau safety backup directory (.tau/backups) from shell is permanently forbidden",
    };
  }
  if (SENSITIVE_GIT_INTERNAL_PATTERN.test(token)) {
    return {
      category: "internal_protected_path",
      reason: "Accessing git internal objects/refs from shell is permanently forbidden",
    };
  }
  if (SENSITIVE_ENV_PATH_PATTERN.test(token)) {
    return {
      category: "secret_file",
      reason: "Accessing secret .env files from shell is permanently forbidden",
    };
  }
  return undefined;
}

/**
 * Unwraps transparent command prefixes (`env FOO=1`, `command`, `builtin`, `nohup`, `time`, `nice`, `exec`)
 * to expose the real executable and its arguments for semantic L3 inspection.
 */
function unwrapCommand(
  cmd: ParsedBashCommand,
  rawArgsInput: readonly string[] = []
): {
  baseName: string | null;
  args: readonly (string | null)[];
  rawArgs: readonly string[];
} {
  let baseName = cmd.baseName;
  let args = cmd.args;
  let rawArgs = rawArgsInput;

  for (let guard = 0; guard < 8 && baseName; guard++) {
    if (baseName === "env") {
      let idx = 0;
      while (idx < args.length) {
        const a = args[idx];
        if (a === null || a === undefined) break;
        if (a === "--") {
          idx++;
          break;
        }
        if (a === "-u" || a === "-C" || a === "-S") {
          idx += 2;
          continue;
        }
        if (a.startsWith("-") || a.includes("=")) {
          idx++;
          continue;
        }
        break;
      }
      const nextBin = args[idx];
      if (!nextBin) break;
      baseName = basename(nextBin).toLowerCase();
      args = args.slice(idx + 1);
      rawArgs = rawArgs.slice(idx + 1);
      continue;
    }

    if (WRAPPER_BINARIES.has(baseName)) {
      let idx = 0;
      while (idx < args.length) {
        const a = args[idx];
        if (a === null || a === undefined) break;
        if (a === "--") {
          idx++;
          break;
        }
        if (baseName === "nice" && a === "-n") {
          idx += 2;
          continue;
        }
        if (a.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      const nextBin = args[idx];
      if (!nextBin) break;
      baseName = basename(nextBin).toLowerCase();
      args = args.slice(idx + 1);
      rawArgs = rawArgs.slice(idx + 1);
      continue;
    }

    break;
  }

  return { baseName, args, rawArgs };
}

function extractGitSubcommand(args: readonly (string | null)[]): {
  subcommand: string | null;
  subArgs: readonly (string | null)[];
} {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx];
    if (a === null || a === undefined) return { subcommand: null, subArgs: [] };
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
      idx += 2;
      continue;
    }
    if (a.startsWith("-")) {
      idx++;
      continue;
    }
    return { subcommand: a.toLowerCase(), subArgs: args.slice(idx + 1) };
  }
  return { subcommand: null, subArgs: [] };
}

function inspectShellRedirectScripts(
  containerNode: SyntaxNode,
  parser: BashAstParserAdapter,
  depth: number
): BashForbiddenViolation[] {
  if (depth >= MAX_NESTED_SHELL_DEPTH) {
    return [];
  }
  const violations: BashForbiddenViolation[] = [];
  for (const child of containerNode.namedChildren) {
    if (child.type === "heredoc_redirect") {
      const bodyNode = child.namedChildren.find((c) => c.type === "heredoc_body");
      if (bodyNode?.text) {
        const nested = analyzeBashAstWithParser(bodyNode.text, parser, depth + 1);
        violations.push(...nested.forbiddenViolations);
      }
    } else if (child.type === "herestring_redirect") {
      const target = child.namedChildren[0];
      if (target) {
        const literal = extractStaticLiteral(target);
        const script = literal.value ?? target.text;
        if (script) {
          const nested = analyzeBashAstWithParser(script, parser, depth + 1);
          violations.push(...nested.forbiddenViolations);
        }
      }
    }
  }
  return violations;
}

function inspectCommandForbidden(
  cmd: ParsedBashCommand,
  rawArgsInput: readonly string[],
  commandNode: SyntaxNode,
  parser: BashAstParserAdapter,
  depth: number
): BashForbiddenViolation[] {
  const violations: BashForbiddenViolation[] = [];

  // Check all static argument tokens for sensitive paths
  for (const arg of cmd.args) {
    if (arg !== null) {
      const pathViolation = checkSensitivePathToken(arg);
      if (pathViolation) violations.push(pathViolation);
    }
  }

  const { baseName, args, rawArgs } = unwrapCommand(cmd, rawArgsInput);
  if (!baseName) {
    return violations;
  }

  if (baseName === "rm") {
    violations.push({
      category: "physical_delete",
      reason:
        "Physical file deletion (rm) is permanently forbidden by tau safety policy; ask the user to delete files manually",
    });
  } else if (HARD_FORBIDDEN_DELETE_BINS.has(baseName)) {
    violations.push({
      category: "physical_delete",
      reason:
        "Physical file/directory deletion (unlink/rmdir/shred) is permanently forbidden by tau safety policy",
    });
  } else if (baseName === "truncate") {
    violations.push({
      category: "physical_delete",
      reason: "Destructive file truncation (truncate) is permanently forbidden",
    });
  } else if (HARD_FORBIDDEN_PRIVILEGE_BINS.has(baseName)) {
    violations.push({
      category: "privilege_escalation",
      reason: "Elevated privilege execution (sudo/doas/su) is permanently forbidden",
    });
  } else if (
    HARD_FORBIDDEN_SYSTEM_BINS.has(baseName) ||
    baseName === "mkfs" ||
    baseName.startsWith("mkfs.")
  ) {
    violations.push({
      category: "system_disk",
      reason: "High-risk system/disk command is permanently forbidden",
    });
  } else if (baseName === "dd" && isDangerousDdArgs(args, rawArgs)) {
    violations.push({
      category: "system_disk",
      reason: "High-risk system/disk command is permanently forbidden",
    });
  } else if (baseName === "diskutil" && args[0]?.toLowerCase().startsWith("erase")) {
    violations.push({
      category: "system_disk",
      reason: "High-risk system/disk command is permanently forbidden",
    });
  }

  if (baseName === "xargs") {
    for (const a of args) {
      if (a === null) continue;
      const b = basename(a).toLowerCase();
      if (HARD_FORBIDDEN_DELETE_BINS.has(b)) {
        violations.push({
          category: "physical_delete",
          reason: "Piped deletion via xargs is permanently forbidden by tau safety policy",
        });
        break;
      }
      if (HARD_FORBIDDEN_SYSTEM_BINS.has(b) || b === "mkfs" || b.startsWith("mkfs.")) {
        violations.push({
          category: "system_disk",
          reason: "High-risk system/disk command is permanently forbidden",
        });
        break;
      }
    }
  }

  if (baseName === "find") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-delete") {
        violations.push({
          category: "physical_delete",
          reason: "Deletion via find (-delete / -exec rm) is permanently forbidden by tau safety policy",
        });
        break;
      }
      if (a === "-exec" || a === "-execdir") {
        const execTarget = args[i + 1];
        if (execTarget && HARD_FORBIDDEN_DELETE_BINS.has(basename(execTarget).toLowerCase())) {
          violations.push({
            category: "physical_delete",
            reason:
              "Deletion via find (-delete / -exec rm) is permanently forbidden by tau safety policy",
          });
          break;
        }
      }
    }
  }

  if (baseName === "chmod") {
    const hasRecursive = args.some((a) => a === "-R" || a === "--recursive");
    const has777 = args.some((a) => a === "777" || a === "0777");
    if (hasRecursive && has777) {
      violations.push({
        category: "system_disk",
        reason: "Recursive world-writable chmod 777 is permanently forbidden",
      });
    }
  }

  if (baseName === "git") {
    const { subcommand, subArgs } = extractGitSubcommand(args);
    if (subcommand === "clean") {
      violations.push({
        category: "destructive_git",
        reason: "Destructive git clean (deletes untracked files) is permanently forbidden",
      });
    } else if (subcommand === "rm") {
      violations.push({
        category: "destructive_git",
        reason: "Destructive git rm (deletes tracked files) is permanently forbidden",
      });
    } else if (subcommand === "reset" && subArgs.includes("--hard")) {
      violations.push({
        category: "destructive_git",
        reason: "Destructive git reset --hard discards uncommitted work and is permanently forbidden",
      });
    } else if (subcommand === "checkout" && subArgs.some((a) => a === "--" || a === ".")) {
      violations.push({
        category: "destructive_git",
        reason: "Destructive git checkout discards uncommitted changes and is permanently forbidden",
      });
    } else if (subcommand === "restore") {
      violations.push({
        category: "destructive_git",
        reason: "Destructive git restore may discard uncommitted changes and is permanently forbidden",
      });
    } else if (
      subcommand === "push" &&
      subArgs.some((a) => a === "-f" || a === "--force" || (a !== null && a.startsWith("--force-with-lease")))
    ) {
      violations.push({
        category: "destructive_git",
        reason: "Force push to remote is permanently forbidden",
      });
    }
  }

  if (SCRIPT_INTERPRETER_BINS.has(baseName)) {
    for (const a of args) {
      if (a !== null && SCRIPT_DELETE_PATTERN.test(a)) {
        violations.push({
          category: "physical_delete",
          reason: "Scripted file deletion (Python/Node) is permanently forbidden by tau safety policy",
        });
        break;
      }
    }
  }

  // Recursively inspect nested shell invocations like `bash -c "rm -rf /"`, `sh <<EOF`, or `eval "..."`
  if (SHELL_INTERPRETER_BINS.has(baseName) && depth < MAX_NESTED_SHELL_DEPTH) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === null || a === undefined) continue;
      if (a === "-c" || (a.startsWith("-") && !a.startsWith("--") && a.includes("c"))) {
        const script = args[i + 1];
        if (script) {
          const nested = analyzeBashAstWithParser(script, parser, depth + 1);
          violations.push(...nested.forbiddenViolations);
        }
        break;
      }
    }
    violations.push(...inspectShellRedirectScripts(commandNode, parser, depth));
  }

  if (baseName === "eval" && depth < MAX_NESTED_SHELL_DEPTH) {
    const staticParts = args.filter((a): a is string => a !== null);
    if (staticParts.length > 0) {
      const nested = analyzeBashAstWithParser(staticParts.join(" "), parser, depth + 1);
      violations.push(...nested.forbiddenViolations);
    }
  }

  return violations;
}

function inspectPipelineForbidden(pipelineNode: SyntaxNode): BashForbiddenViolation | undefined {
  const cmds: ParsedBashCommand[] = [];
  for (const child of pipelineNode.namedChildren) {
    if (child.type === "command") {
      cmds.push(parseCommandNode(child));
    } else if (child.type === "redirected_statement") {
      const body = child.childForFieldName("body");
      if (body?.type === "command") {
        cmds.push(parseCommandNode(body));
      }
    }
  }

  const hasRemoteFetch = cmds.some((c) => {
    const b = unwrapCommand(c).baseName;
    return b === "curl" || b === "wget";
  });
  const hasShellSink = cmds.some((c) => {
    const b = unwrapCommand(c).baseName;
    return b !== null && SHELL_INTERPRETER_BINS.has(b);
  });

  if (hasRemoteFetch && hasShellSink) {
    return {
      category: "remote_pipe_exec",
      reason: "Piping remote script directly into shell is permanently forbidden",
    };
  }
  return undefined;
}

/**
 * Unwraps nested harmless `redirected_statement` wrappers (allowing only harmless
 * stderr redirects). Returns `null` if any redirect is unsafe or body is missing.
 */
function unwrapHarmlessRedirects(node: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode = node;
  while (current.type === "redirected_statement") {
    const body = current.childForFieldName("body");
    if (!body) return null;
    for (const child of current.namedChildren) {
      if (child.id === body.id) continue;
      if (!isHarmlessFileRedirect(child)) return null;
    }
    current = body;
  }
  return current;
}

function parseStaticSimpleCommandNode(node: SyntaxNode): ParsedBashCommand | null {
  if (node.type !== "command") {
    return null;
  }
  const parsed = parseCommandNode(node);
  if (parsed.hasDynamicName || parsed.hasDynamicArgs || parsed.hasVariableAssignments) {
    return null;
  }
  for (const child of node.namedChildren) {
    if (child.type === "file_redirect" && !isHarmlessFileRedirect(child)) return null;
    if (child.type === "heredoc_redirect" || child.type === "herestring_redirect") return null;
  }
  return parsed;
}

/**
 * Extracts all simple static commands from a read-only-eligible AST (composed strictly of
 * `program`, `list` with `&&`/`;`, `pipeline` with `|`, `redirected_statement` with harmless
 * stderr redirects, and static `command` nodes).
 * Preserves pipeline boundaries so `cat a | grep b` yields `[[cat, grep]]`, while
 * `cd /ws && cmd 2>/dev/null | head` yields `[[cd /ws], [cmd, head]]`.
 * Returns `null` if any unsupported construct or unsafe operator is encountered.
 */
function extractReadOnlyStatements(
  root: SyntaxNode
): readonly (readonly ParsedBashCommand[])[] | null {
  if (root.type !== "program" || root.hasError) {
    return null;
  }

  const statements: ParsedBashCommand[][] = [];

  const isSafeListOperators = (listNode: SyntaxNode): boolean => {
    for (const child of listNode.children) {
      if (!child.isNamed && child.text !== "&&" && child.text !== ";") {
        return false;
      }
    }
    return true;
  };

  const isSafePipelineOperators = (pipelineNode: SyntaxNode): boolean => {
    for (const child of pipelineNode.children) {
      if (!child.isNamed && child.text !== "|") {
        return false;
      }
    }
    return pipelineNode.namedChildren.length > 0;
  };

  const collectPipelineInto = (node: SyntaxNode, targetPipeline: ParsedBashCommand[]): boolean => {
    const unwrapped = unwrapHarmlessRedirects(node);
    if (!unwrapped) return false;

    if (unwrapped.type === "command") {
      const parsed = parseStaticSimpleCommandNode(unwrapped);
      if (!parsed) return false;
      targetPipeline.push(parsed);
      return true;
    }

    if (unwrapped.type === "pipeline") {
      if (!isSafePipelineOperators(unwrapped)) return false;
      for (const child of unwrapped.namedChildren) {
        if (!collectPipelineInto(child, targetPipeline)) return false;
      }
      return true;
    }

    // tree-sitter-bash parses `cd ... && cmd 2>/dev/null | head` with `list` under `redirected_statement`
    // inside `pipeline`: emit earlier statements separately and pipe the final item into `targetPipeline`.
    if (unwrapped.type === "list") {
      if (!isSafeListOperators(unwrapped) || unwrapped.namedChildren.length === 0) return false;
      const children = unwrapped.namedChildren;
      for (let i = 0; i < children.length - 1; i++) {
        const child = children[i];
        if (!child || !collectNode(child)) return false;
      }
      const last = children[children.length - 1];
      return last ? collectPipelineInto(last, targetPipeline) : false;
    }

    return false;
  };

  const collectNode = (node: SyntaxNode): boolean => {
    const unwrapped = unwrapHarmlessRedirects(node);
    if (!unwrapped) return false;

    if (unwrapped.type === "command") {
      const parsed = parseStaticSimpleCommandNode(unwrapped);
      if (!parsed) return false;
      statements.push([parsed]);
      return true;
    }

    if (unwrapped.type === "pipeline") {
      if (!isSafePipelineOperators(unwrapped)) return false;
      const pipelineCmds: ParsedBashCommand[] = [];
      for (const child of unwrapped.namedChildren) {
        if (!collectPipelineInto(child, pipelineCmds)) return false;
      }
      if (pipelineCmds.length === 0) return false;
      statements.push(pipelineCmds);
      return true;
    }

    if (unwrapped.type === "list") {
      if (!isSafeListOperators(unwrapped)) return false;
      for (const child of unwrapped.namedChildren) {
        if (!collectNode(child)) return false;
      }
      return true;
    }

    return false;
  };

  // Check anonymous separators directly under `program` (reject `&` backgrounding and newlines)
  for (const child of root.children) {
    if (!child.isNamed) {
      if (child.text === ";") {
        continue;
      }
      return null;
    }
    if (!collectNode(child)) {
      return null;
    }
  }

  return statements.length > 0 ? statements : null;
}

/**
 * Unwraps harmless `redirected_statement` wrappers to return a single static `command` node,
 * or `null` if the node is compound/piped/dynamic/unsafe-redirected.
 */
function unwrapSimpleStaticCommand(node: SyntaxNode): ParsedBashCommand | null {
  const unwrapped = unwrapHarmlessRedirects(node);
  return unwrapped ? parseStaticSimpleCommandNode(unwrapped) : null;
}

/**
 * Extracts a single session-grant-eligible command from `root`:
 * - Strictly NO pipes (`|`), NO `;` chaining, NO `||`, NO `&`, NO unsafe redirects.
 * - Allows either a single simple command (with optional harmless stderr redirects)
 *   or `cd <dir> && <single-simple-command>`.
 */
function extractSingleSimpleCommand(
  root: SyntaxNode
): BashAstAnalysis["singleSimpleCommand"] {
  if (root.type !== "program" || root.hasError) {
    return undefined;
  }
  // Reject any anonymous separators under program (no `;`, `&`, newlines)
  if (root.children.some((c) => !c.isNamed) || root.namedChildren.length !== 1) {
    return undefined;
  }

  const first = root.namedChildren[0];
  if (!first) return undefined;
  const top = unwrapHarmlessRedirects(first);
  if (!top) return undefined;

  const single = parseStaticSimpleCommandNode(top);
  if (single) {
    return { command: single };
  }

  if (top.type === "list") {
    const ops = top.children.filter((c) => !c.isNamed).map((c) => c.text);
    if (ops.length !== 1 || ops[0] !== "&&" || top.namedChildren.length !== 2) {
      return undefined;
    }
    const left = top.namedChildren[0] ? unwrapSimpleStaticCommand(top.namedChildren[0]) : null;
    const right = top.namedChildren[1] ? unwrapSimpleStaticCommand(top.namedChildren[1]) : null;
    if (
      left &&
      right &&
      left.name === "cd" &&
      left.args.length === 1 &&
      typeof left.args[0] === "string"
    ) {
      return {
        leadingCdTarget: left.args[0],
        command: right,
      };
    }
  }

  return undefined;
}

const UNSAFE_CONSTRUCT_TYPES = new Set([
  "subshell",
  "compound_statement",
  "command_substitution",
  "process_substitution",
  "arithmetic_expansion",
  "expansion",
  "simple_expansion",
  "heredoc_redirect",
  "herestring_redirect",
  "for_statement",
  "c_style_for_statement",
  "while_statement",
  "if_statement",
  "case_statement",
  "function_definition",
  "variable_assignment",
  "negated_command",
  "test_command",
]);

export function analyzeBashAstWithParser(
  command: string,
  parser: BashAstParserAdapter,
  depth: number = 0
): BashAstAnalysis {
  const trimmed = command.trim();
  if (!trimmed) {
    return {
      available: true,
      hasSyntaxError: false,
      hasUnsupportedConstruct: false,
      hasUnsafeRedirect: false,
      commands: [],
      forbiddenViolations: [],
      readOnlySafeStructure: false,
      readOnlyStatements: [],
    };
  }

  const tree = parser.parse(trimmed);
  if (!tree) {
    return {
      available: false,
      unavailableReason: "Bash AST parser returned null tree",
      hasSyntaxError: true,
      hasUnsupportedConstruct: true,
      hasUnsafeRedirect: false,
      commands: [],
      forbiddenViolations: [],
      readOnlySafeStructure: false,
      readOnlyStatements: [],
    };
  }

  try {
    const root = tree.rootNode;
    let hasSyntaxError = root.hasError;
    let hasUnsupportedConstruct = false;
    let hasUnsafeRedirect = false;
    const forbiddenViolations: BashForbiddenViolation[] = [];
    const commands: ParsedBashCommand[] = [];

    const walk = (node: SyntaxNode): void => {
      if (node.type === "ERROR" || node.isMissing) {
        hasSyntaxError = true;
      }

      if (UNSAFE_CONSTRUCT_TYPES.has(node.type)) {
        hasUnsupportedConstruct = true;
      }

      if (node.type === "file_redirect") {
        const destNode = node.childForFieldName("destination");
        if (destNode) {
          const dest = extractStaticLiteral(destNode);
          if (dest.value !== null) {
            const pathViolation = checkSensitivePathToken(dest.value);
            if (pathViolation) {
              forbiddenViolations.push(pathViolation);
            }
          }
        }
        if (!isHarmlessFileRedirect(node)) {
          hasUnsafeRedirect = true;
        }
      }

      if (node.type === "pipeline") {
        const pipeViolation = inspectPipelineForbidden(node);
        if (pipeViolation) {
          forbiddenViolations.push(pipeViolation);
        }
      }

      if (node.type === "list") {
        for (const c of node.children) {
          if (!c.isNamed && (c.text === "||" || c.text === "&")) {
            hasUnsupportedConstruct = true;
          }
        }
      }

      if (node.type === "program") {
        for (const c of node.children) {
          if (!c.isNamed && c.text === "&") {
            hasUnsupportedConstruct = true;
          }
        }
      }

      if (node.type === "redirected_statement") {
        const body = node.childForFieldName("body");
        if (body?.type === "command") {
          const bodyBase = unwrapCommand(parseCommandNode(body)).baseName;
          if (bodyBase && SHELL_INTERPRETER_BINS.has(bodyBase)) {
            forbiddenViolations.push(...inspectShellRedirectScripts(node, parser, depth));
          }
        }
      }

      if (node.type === "command") {
        const { parsed, rawArgs } = parseCommandNodeWithRawArgs(node);
        commands.push(parsed);
        forbiddenViolations.push(...inspectCommandForbidden(parsed, rawArgs, node, parser, depth));
      }

      for (const child of node.children) {
        walk(child);
      }
    };

    walk(root);

    const readOnlyStatements =
      !hasSyntaxError && !hasUnsupportedConstruct && !hasUnsafeRedirect && !/[\n\r]/.test(trimmed)
        ? extractReadOnlyStatements(root)
        : null;

    const singleSimpleCommand =
      !hasSyntaxError && !hasUnsupportedConstruct && !hasUnsafeRedirect && !/[\n\r]/.test(trimmed)
        ? extractSingleSimpleCommand(root)
        : undefined;

    const firstViolation = forbiddenViolations[0]?.reason;
    return {
      available: true,
      hasSyntaxError,
      hasUnsupportedConstruct,
      hasUnsafeRedirect,
      commands,
      forbiddenViolations,
      ...(firstViolation ? { forbiddenReason: firstViolation } : {}),
      readOnlySafeStructure: readOnlyStatements !== null,
      readOnlyStatements: readOnlyStatements ?? [],
      ...(singleSimpleCommand ? { singleSimpleCommand } : {}),
    };
  } finally {
    tree.delete();
  }
}

/**
 * Parses and semantically analyzes a Bash command using the lazily-initialized
 * `web-tree-sitter` + `tree-sitter-bash` WASM parser.
 * Never throws on parser initialization failure — returns `{ available: false }` so callers Fail-Closed.
 */
export async function analyzeBashAst(
  command: string,
  parserOverride?: BashAstParserAdapter
): Promise<BashAstAnalysis> {
  let parser: BashAstParserAdapter;
  try {
    parser = parserOverride ?? (await getSharedBashParser());
  } catch (err) {
    return {
      available: false,
      unavailableReason: err instanceof Error ? err.message : String(err),
      hasSyntaxError: false,
      hasUnsupportedConstruct: true,
      hasUnsafeRedirect: false,
      commands: [],
      forbiddenViolations: [],
      readOnlySafeStructure: false,
      readOnlyStatements: [],
    };
  }

  return analyzeBashAstWithParser(command, parser, 0);
}
