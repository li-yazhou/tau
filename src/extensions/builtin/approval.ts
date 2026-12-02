import type { NanoPiExtension } from "../types.js";

export interface DangerousPattern {
  pattern: RegExp;
  reason: string;
}

export const DEFAULT_DANGEROUS_BASH_PATTERNS: readonly DangerousPattern[] = [
  { pattern: /\brm\s+-[^\n]*r[^\n]*f|\brm\s+-[^\n]*f[^\n]*r/i, reason: "Recursive forced deletion (rm -rf)" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "Destructive git reset --hard" },
  { pattern: /\bgit\s+push\s+[^\n]*(--force|-f)\b/i, reason: "Force push to remote" },
  { pattern: /\bsudo\b/i, reason: "Elevated privilege command (sudo)" },
  { pattern: /\bchmod\s+-R\s+777\b/i, reason: "Recursive world-writable chmod 777" },
  { pattern: /\b(mkfs|dd\s+if=|shutdown|reboot)\b/i, reason: "High-risk system/disk command" },
  { pattern: /\b(curl|wget)\b[^\n]*\|\s*(sh|bash|zsh)\b/i, reason: "Piping remote script directly into shell" },
];

export interface ApprovalExtensionOptions {
  /** Async callback to request human approval; return true to allow, false to block */
  confirm: (command: string, reason: string) => Promise<boolean> | boolean;
  patterns?: readonly DangerousPattern[];
}

export function matchDangerousCommand(
  command: string,
  patterns: readonly DangerousPattern[] = DEFAULT_DANGEROUS_BASH_PATTERNS
): DangerousPattern | undefined {
  return patterns.find((rule) => rule.pattern.test(command));
}

/**
 * Built-in safety extension: intercepts dangerous bash commands via before_tool_call
 * and asks for explicit approval before execution.
 */
export function createApprovalExtension(options: ApprovalExtensionOptions): NanoPiExtension {
  const patterns = options.patterns ?? DEFAULT_DANGEROUS_BASH_PATTERNS;

  return (api) => {
    api.on("before_tool_call", async ({ toolName, input }) => {
      if (toolName !== "bash") {
        return { action: "allow" };
      }

      const command = typeof input["command"] === "string" ? input["command"] : "";
      const matched = matchDangerousCommand(command, patterns);
      if (!matched) {
        return { action: "allow" };
      }

      const approved = await options.confirm(command, matched.reason);
      if (approved) {
        return { action: "allow" };
      }

      return {
        action: "block",
        reason: `Blocked dangerous bash command (${matched.reason}): user denied approval.`,
      };
    });
  };
}
