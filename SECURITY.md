# Security Policy

Tau treats agent execution safety as a **P0 architectural invariant**. This document clarifies Tau's defense-in-depth model, its explicit boundaries, and how to report vulnerabilities.

## Defense-in-Depth Model

1. **Fail-Closed Policy Engine (`src/security/policy.ts`)**:
   - All mutating file operations and non-read-only shell commands require an explicit `ApprovalHandler`; if none is injected, execution is denied by default.
   - Physical file deletion (`rm`, `unlink`, `rmdir`, `git clean`, etc.) is permanently hard-denied (L3) regardless of approval decisions.
   - High-freedom network, shell, and inline-eval binaries (`curl`, `wget`, `ssh`, `bash`, `python3`, `node -e`, etc.) are excluded from reusable session-level grants and always require per-call confirmation.
2. **Workspace Path & Pre-Write Guards (`src/security/path-guard.ts`, `src/security/backup.ts`)**:
   - `realpath`-based boundary checks prevent symlink and traversal escapes outside the workspace root.
   - Sensitive credential paths (`.env`, private keys, etc.) are protected from read/retrieval tools (`read`, `glob`, `grep`).
   - Mutating file tools create automatic pre-write snapshots under `.tau/backups/`.
3. **OS-Level Sandbox Wrappers (`src/tools/executor.ts`)**:
   - **macOS (`SeatbeltExecutor`)**: Enabled by default (`TAU_SANDBOX=auto`); confines writes to workspace + `/tmp` and disables outbound network unless `TAU_SANDBOX_ALLOW_NETWORK=1`.
   - **Cross-platform (`DockerExecutor`)**: Opt-in via `TAU_SANDBOX=docker` (`--rm --init --cap-drop=ALL --security-opt=no-new-privileges --network=none` with CPU/memory/PID limits).

## Scope & Limitations

Tau is designed as a **single-user local personal agent harness**, not a multi-tenant untrusted code execution service:
- Local LLM prompts, workspace files, and third-party MCP servers / `.tau/extensions/` run under your local user account; only install extensions and MCP servers you trust.
- If `TAU_SANDBOX=none` is set or Seatbelt is unavailable (e.g., nested sandbox), OS-level filesystem isolation falls back to `LocalExecutor` while application-layer `PolicyEngine` remains active.

## Reporting a Vulnerability

If you discover a security bypass (e.g., L3 physical deletion bypass, path-guard/symlink escape, SSRF filter bypass, or session-grant escalation):
- Please **do not** open a public issue with exploit details before a fix is ready.
- Use **GitHub Private Vulnerability Reporting** (Security tab → *Report a vulnerability*) once published, or contact the maintainer privately with reproduction steps and affected versions.
