<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/tau-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/tau-hero-light.svg" />
    <img alt="Tau — Minimal agent harness. Ship real." src="./assets/tau-hero-light.svg" width="577" />
  </picture>
</p>

<p align="center">
  <a href="https://github.com/li-yazhou/tau/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/li-yazhou/tau/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="Node.js 22+" src="https://img.shields.io/badge/node-%3E%3D22_(24%2B_recommended)-18181b?style=flat-square" />
  <img alt="TypeScript Strict" src="https://img.shields.io/badge/TypeScript-strict_%2B_ESM-18181b?style=flat-square" />
  <img alt="Tests & Evals" src="https://img.shields.io/badge/tests-vitest_%2B_trajectory_evals-18181b?style=flat-square" />
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-18181b?style=flat-square" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

# Tau (τ = 2π)

A minimal, strictly-typed, hackable **agent harness** for understanding agent internals, running real experiments, and daily coding work. Focused, lightweight dependencies — no agent frameworks.

> **Status**: `v0.2.1` released; `v0.3.0` in progress (see [roadmap](./docs/roadmap.md)).

> *"What I cannot create, I do not understand."* — Richard Feynman
>
> The best way to truly understand an agent harness is to build one from first principles. No heavyweight agent frameworks, no black-box orchestration SDKs — every layer, from OpenAI-compatible SSE parsing and Fail-Closed safety guardrails to stdio MCP, tree-structured sessions, and trajectory evals, is small enough to read end-to-end and hack directly.

```text
   TAU  v0.2.1 · τ = 2π · the full loop · sandbox: seatbelt

  model   deepseek-v4.1-flash:1017 (https://ollama.com/v1)
  tools   read, glob, grep, write, edit, bash, delegate_explore, web_search, web_fetch, load_skill, todo_write, ask_user
  loaded  1 instruction · 0 skills · 0 extensions · 0 mcp · 0 msgs (.tau/session.jsonl)
  help    /model /stats /tools /skills /plan /code /backups /undo /grants /tree /compact /exit · @img · Ctrl+C abort
```

---

## Core Capabilities (6-Layer Harness)

| Layer | Capabilities | Key Modules |
| :--- | :--- | :--- |
| **L1 · Model & Protocol** | Vendor-agnostic OpenAI-compatible SSE streaming (incl. `reasoning`/`reasoning_content`), optional multi-vendor `PiAiProvider` (`pi-ai`), image input & `reasoning_effort`, `RetryingProvider` exponential backoff + jitter (429/5xx, `AbortSignal`-aware, no duplicate output on mid-stream failure) | [`packages/ai/`](./packages/ai/) |
| **L2 · Core Loop & Concurrency** | Multi-turn `TauAgent` loop, in-flight `steer`/`followUp`/`abort` queue with synthetic `tool_result` invariants, concurrent read-only tool batching with write barriers, `DoomLoopDetector` circuit breaker | [`packages/core/src/core/`](./packages/core/src/core/) |
| **L3 · Fail-Closed Safety** | 4-tier policy (`L0–L3`), WASM tree-sitter Bash AST analysis (de-obfuscation, subshells, `sh -c`, redirects), permanent hard-deny on physical file deletion (`rm`/`unlink`/`git clean`), `realpath` symlink escape guard, `.env`/secret protection, unified-diff approval previews, pre-write snapshots (`.tau/backups/`) with `/undo`, Plan Mode (read-only), `[y/s/N]` session grants (network/shell/inline-exec commands always require per-call approval), macOS `SeatbeltExecutor` & `DockerExecutor` | [`packages/core/src/security/`](./packages/core/src/security/), [`packages/agent/src/tools/executor.ts`](./packages/agent/src/tools/executor.ts) |
| **L4 · Tools, Memory & Ecosystem** | Read-only `glob`/`grep` (`rg` + pure-Node fallback, `.tau/` runtime artifacts excluded by default), >32KB output externalization (`.tau/outputs/`), `todo_write` & `ask_user`, layered config (`.tau/config.json`) with model profiles & `/model` switching, content-addressed image attachments, isolated read-only subagent (`delegate_explore`), DeepSeek/Ollama `web_search` & `web_fetch` (SSRF-guarded), tree-structured JSONL sessions (`/checkout`, `/compact`), `AGENTS.md`/`.tau/memory.md`, progressive-disclosure `SKILL.md`, hot-reloadable `.tau/extensions/`, zero-dep stdio JSON-RPC 2.0 MCP client | [`packages/agent/`](./packages/agent/), [`packages/core/src/session/`](./packages/core/src/session/), [`packages/core/src/extensions/`](./packages/core/src/extensions/) |
| **L5 · Surfaces & Control Plane** | Interactive TTY CLI (raw-mode `Ctrl+C` safe), standard JSON-RPC 2.0 **ACP v1** stdio surface (with Paseo provider plugin), multi-session Hono HTTP/SSE Control Plane (snapshot-first, refresh-safe) with a lightweight React WebUI (diff approvals, steering, trace drawer) | [`packages/cli/`](./packages/cli/), [`packages/web/`](./packages/web/), [`integrations/paseo-provider-tau/`](./integrations/paseo-provider-tau/) |
| **L6 · Observability & Evals** | `SessionTracer` (TTFT, latency, token & prompt cache hit rate → `.tau/traces.jsonl`, CLI `/stats`), JSONL timeline export & deterministic offline `ReplayProvider`, Trajectory Evals framework (`--mock` & `--live --verbose`) | [`packages/core/src/observability/`](./packages/core/src/observability/), [`packages/evals/`](./packages/evals/) |

---

## Quick Start

Requirements: **Node.js 22+** (`24+` recommended) and **pnpm 11+**.

```bash
pnpm install
cp .env.example .env
```

Edit `.env` for your model provider (`.env` is gitignored):

```dotenv
# Option 1: Ollama Cloud (default in .env.example)
TAU_PROVIDER=ollama-cloud
TAU_MODEL=deepseek-v4.1-flash:1017
OLLAMA_API_KEY=your-key

# Option 2: Any OpenAI / OpenAI-compatible API (OpenAI, DeepSeek, OpenRouter, local Ollama, etc.)
# TAU_PROVIDER=openai
# TAU_MODEL=gpt-4o-mini
# OPENAI_API_KEY=your-key
# OPENAI_BASE_URL=https://api.deepseek.com/v1
```

For multiple model profiles and role routing, see `.tau/config.json` (`/model <profile>` switches at runtime).

Run verification & launch any surface:

```bash
pnpm typecheck          # tsc -b + strict test/eval check (strict + noUncheckedIndexedAccess)
pnpm test               # unit & integration tests (vitest)
pnpm eval               # deterministic offline Trajectory Evals (--mock)
pnpm eval:live -- -v    # run Trajectory Evals against your live LLM

pnpm dev                # interactive terminal CLI
pnpm web:build          # build the WebUI (served by `pnpm serve`)
pnpm serve              # multi-session Control Plane + WebUI (http://127.0.0.1:3030)
pnpm web:dev            # WebUI dev server with Vite HMR (proxies to :3030)
pnpm acp                # standard ACP v1 stdio server (for Paseo / IDEs)
```

---

## Guided Code Tour (15-Minute Read)

If you are exploring Agent Harness internals or want to fork Tau for your own experiments, reading these 5 files in order covers the entire loop:

1. **Agent loop, concurrency & protocol invariants** → [`packages/core/src/core/agent-loop.ts`](./packages/core/src/core/agent-loop.ts)
2. **Fail-Closed policy, Bash AST analysis & session grants** → [`packages/core/src/security/policy.ts`](./packages/core/src/security/policy.ts), [`packages/core/src/security/bash-ast.ts`](./packages/core/src/security/bash-ast.ts)
3. **Lightweight OS sandboxes (Seatbelt & Docker)** → [`packages/agent/src/tools/executor.ts`](./packages/agent/src/tools/executor.ts)
4. **Zero-dependency stdio MCP client & progressive Skills** → [`packages/agent/src/mcp/stdio-client.ts`](./packages/agent/src/mcp/stdio-client.ts), [`packages/agent/src/skills/loader.ts`](./packages/agent/src/skills/loader.ts)
5. **Observability tracing, offline replay & Trajectory Evals** → [`packages/core/src/observability/tracer.ts`](./packages/core/src/observability/tracer.ts), [`packages/evals/src/runner.ts`](./packages/evals/src/runner.ts)

---

## Why "Tau"?

In mathematics, **τ = 2π ≈ 6.283185…** (*The Tau Manifesto*) represents **one full turn** of a circle. Evolved from a Pi-inspired learning prototype (`nano-pi`), **Tau** carries four ideas:

1. **Double the scope**: evolving from a minimal learning prototype (π) into a full-loop personal harness for both **deep learning and real shipping** (2π).
2. **The full loop**: every runtime cycle — `turn_start → reasoning → safety approval → tool execution → persistence → observability → turn_end` — completes one full turn.
3. **Time constant**: in control theory, τ denotes system responsiveness and convergence.
4. **Clean ergonomics**: 3 short letters that stay crisp across config and CLI (`tau`, `.tau/`, `TAU.md`, `TAU_MODEL`, `TAU_SANDBOX`).

---

## Project Structure

```plaintext
tau/
├── .github/workflows/ci.yml       # CI: typecheck, unit tests & offline trajectory evals
├── AGENTS.md                      # Agent collaboration rules, invariants & regression notes
├── CHANGELOG.md                   # Release & milestone changelog
├── CONTRIBUTING.md                # Design principles, explicit Non-Goals & dev workflow
├── SECURITY.md                    # Defense-in-depth safety model, boundaries & vulnerability reporting
├── LICENSE                        # MIT License
├── assets/                        # Brand SVG kit (R2 mark, N1 nautilus mascot, dark/light hero)
├── docs/
│   ├── architecture.md            # 6-layer topology, sequences & session tree diagrams
│   ├── roadmap.md                 # Feature roadmap & explicit Non-Goals
│   ├── releasing.md               # Versioning policy & release script guide
│   ├── features/                  # Per-feature design docs (YYMMDD-<slug>.md)
│   ├── notes/                     # Deep dives (harness guide, approval chain) & v0.2.0 live verification report
│   ├── rfp/                       # Direction evaluations & deferred decisions
│   └── archive/                   # Historical design baselines
├── integrations/
│   └── paseo-provider-tau/        # Paseo ACP Provider plugin
├── scripts/release.mjs            # Zero-dependency release & version sync script
└── packages/                      # pi-style pnpm workspace monorepo (strict unidirectional deps)
    ├── ai/                        # @tau/ai    — LLM protocol, OpenAI-compatible SSE & RetryingProvider
    ├── core/                      # @tau/core  — TauAgent loop, security, session tree, extensions & observability
    ├── agent/                     # @tau/agent — Tools, sandboxes, skills, MCP, SessionManager & ApprovalCoordinator
    ├── cli/                       # @tau/cli   — Interactive CLI, ACP v1 stdio & multi-session HTTP/SSE Control Plane
    ├── web/                       # @tau/web   — Lightweight WebUI (Vite + React 19 + Tailwind CSS v4)
    └── evals/                     # @tau/evals — Trajectory Evals runner (--mock / --live) & benchmark cases
```

---

## Documentation & Community

- **Architecture & Roadmap**: [docs/architecture.md](./docs/architecture.md) · [docs/roadmap.md](./docs/roadmap.md)
- **ACP / Paseo Integration**: [integrations/paseo-provider-tau/README.md](./integrations/paseo-provider-tau/README.md) · [docs/features/261204-paseo-acp-integration.md](./docs/features/261204-paseo-acp-integration.md)
- **Live Verification Report (v0.2.0)**: [docs/notes/261205-v0.2.0-feature-verification.md](./docs/notes/261205-v0.2.0-feature-verification.md) (real API benchmarks, real-model failure findings & fixes)
- **Contributing & Non-Goals**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **Security Policy**: [SECURITY.md](./SECURITY.md) · **Releasing**: [docs/releasing.md](./docs/releasing.md)

This project is actively evolved as a personal lab for agent engineering. If you're building your own harness, running eval experiments, or are curious about any design trade-off here, feel free to open an Issue or Discussion to exchange ideas.

## License

[MIT](./LICENSE) © 2026 liyazhou
