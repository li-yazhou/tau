# Contributing to Tau

Thanks for your interest in **Tau ($\tau = 2\pi$, the full loop)**!

Tau is intentionally maintained as a **minimal, readable, hackable agent harness** designed for deep engineering learning, real-world personal workflows, and reproducible trajectory evaluation.

## Design Principles & Non-Goals

Before opening a large PR, please review [docs/architecture.md](docs/architecture.md) and keep these guardrails in mind:

- **Strict one-way layering**: packages depend in one direction only — `@tau/ai` → `@tau/core` → `@tau/agent` → `@tau/cli` (plus private `@tau/evals`); `@tau/web` talks to the control plane over HTTP/SSE only. Boundaries are enforced at build time via TypeScript Project References (`tsc -b`).
- **Self-owned core, focused dependencies**: `@tau/core` depends only on abstract interfaces — never couple it to concrete LLM vendors, storage backends, sandboxes, or UI surfaces. Outer layers (protocol adapters, control plane, WebUI, CLI) may use mature, focused libraries; heavyweight agent frameworks or orchestration SDKs are not accepted.
- **Fail-Closed safety is non-negotiable**: Never weaken default approval gating, pre-write `.tau/backups/` snapshots, path-escape guards, Bash AST review, or the L3 physical deletion hard-deny red line.
- **Explicit Non-Goals** (better suited for forks):
  1. Heavyweight VM / microVM / container orchestration sandboxes.
  2. Full LSP client integration.
  3. Built-in vector databases / embedding RAG pipelines.
  4. Heavy full-screen terminal TUI frameworks (e.g. React Ink / OpenTUI); the interactive terminal only adopts the lightweight inline `pi-tui` renderer with a `readline` fallback.

## Local Development & Verification

Requirements: **Node.js 22+** (recommended 24+) and **pnpm 11+**.

```bash
pnpm install
pnpm typecheck   # tsc -b + tsc --noEmit -p tsconfig.check.json (strict, noUncheckedIndexedAccess, NodeNext ESM)
pnpm test        # vitest run
pnpm eval        # deterministic offline Trajectory Evals (--mock)
pnpm web:build   # required when touching packages/web or control-plane APIs
```

Optional live verification (requires local `.env`, never commit `.env`):

```bash
pnpm eval:live -- --verbose
```

## Pull Request & Commit Conventions

- Follow **Conventional Commits** (`feat(scope): ...`, `fix(scope): ...`, `docs: ...`, `test: ...`).
- All relative TypeScript imports must include explicit `.js` extensions (`module: NodeNext`).
- Place new code and tests in the lowest package that fits the dependency direction (`packages/<pkg>/src/` and `packages/<pkg>/tests/`).
- Include unit tests or Trajectory Eval cases for behavioral changes, and update `CHANGELOG.md` (`[Unreleased]`) for notable fixes or features.
- For major architectural changes, open an Issue first to align on design trade-offs.
