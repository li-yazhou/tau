import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { resolveSafePath } from "./path-guard.js";
import type {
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

const SHELL_METACHARS = /[\n\r;&|><`$()]|\$\{/;

const SAFE_NO_ARG_PATH_COMMANDS = new Set([
  "pwd",
  "whoami",
  "uname",
  "date",
  "which",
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

const SAFE_VERSION_BINARIES = new Set(["node", "pnpm", "npm", "tsc"]);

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

function hasWorkspaceEscapeArg(args: readonly string[]): boolean {
  return args.some((arg) => {
    if (arg.startsWith("-")) return false;
    return arg.includes("..") || arg.startsWith("/") || arg.startsWith("~");
  });
}

/**
 * Strictly checks whether a bash command is guaranteed read-only (L0).
 * Errs on the side of caution: any shell chaining, pipes, redirections,
 * subshells, or unrecognized commands return false and require approval (L2).
 */
export function isStrictReadOnlyBashCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_METACHARS.test(trimmed)) {
    return false;
  }

  const tokens = tokenizeSimpleCommand(trimmed);
  if (!tokens || tokens.length === 0) {
    return false;
  }

  const bin = tokens[0];
  if (!bin) return false;
  const args = tokens.slice(1);

  if (SAFE_NO_ARG_PATH_COMMANDS.has(bin)) {
    return true;
  }

  if (SAFE_WORKSPACE_READ_COMMANDS.has(bin)) {
    return !hasWorkspaceEscapeArg(args);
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

function previewText(text: string, maxChars: number = 240): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}\n... (+${normalized.length - maxChars} chars)`;
}

/**
 * Default Fail-Closed 4-level security policy engine:
 * - L0 (read): read tool (safe workspace paths) & strict read-only bash allowlist
 * - L1 (write): write / edit inside workspace (always requires approval + backup)
 * - L2 (exec): non-readonly bash & non-readonly custom tools (always requires approval)
 * - L3 (forbidden): physical deletion, destructive git, path escape, sensitive secrets (hard deny)
 */
export class DefaultSecurityPolicy implements SecurityPolicy {
  private readonly forbiddenBashRules: readonly ForbiddenCommandRule[];

  constructor(options?: { forbiddenBashRules?: readonly ForbiddenCommandRule[] }) {
    this.forbiddenBashRules = options?.forbiddenBashRules ?? FORBIDDEN_BASH_RULES;
  }

  evaluate(ctx: PolicyEvaluationContext): PolicyDecision {
    const { toolName, input, cwd, toolReadOnly } = ctx;

    if (toolName === "read") {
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
      const overwriting = existsSync(resolvedPath);
      const bytes = Buffer.byteLength(content, "utf8");
      const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      const modeLabel = overwriting ? "overwrite (auto-backup enabled)" : "create";

      return {
        action: "ask",
        request: {
          toolName: "write",
          riskLevel: "write",
          summary: `write (${modeLabel}) ${targetPath || relPath}`,
          reason: overwriting
            ? "Overwriting an existing workspace file requires explicit user approval"
            : "Creating a new workspace file requires explicit user approval",
          details: `Bytes: ${bytes}, Lines: ${lines}\nPreview:\n${previewText(content)}`,
          targetPath: targetPath || relPath,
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
      return {
        action: "ask",
        request: {
          toolName: "edit",
          riskLevel: "write",
          summary: `edit (auto-backup enabled) ${targetPath || relPath}`,
          reason: "Modifying a workspace file requires explicit user approval",
          details: `- old:\n${previewText(oldText, 160)}\n+ new:\n${previewText(newText, 160)}`,
          targetPath: targetPath || relPath,
        },
      };
    }

    if (toolName === "bash") {
      const command = typeof input["command"] === "string" ? input["command"] : "";

      const forbidden = matchForbiddenBashCommand(command, this.forbiddenBashRules);
      if (forbidden) {
        return {
          action: "deny",
          reason: forbidden.reason,
        };
      }

      if (isStrictReadOnlyBashCommand(command)) {
        return { action: "allow", riskLevel: "read" };
      }

      return {
        action: "ask",
        request: {
          toolName: "bash",
          riskLevel: "exec",
          summary: `bash: ${command.replace(/\s+/g, " ").slice(0, 80)}`,
          reason: "Executing a non-readonly shell command requires explicit user approval",
          details: command,
          command,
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
      },
    };
  }
}
