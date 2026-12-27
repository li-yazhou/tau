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

# Tau

A minimal, strictly-typed, hackable **agent harness** for understanding agent internals, running real experiments, and daily coding work. Focused, lightweight dependencies — no agent frameworks.

> **Status**: `v0.4.0` released (see [CHANGELOG](./CHANGELOG.md) & [roadmap](./docs/roadmap.md)).

> *"What I cannot create, I do not understand."* — Richard Feynman
>
> The best way to truly understand an agent harness is to build one from first principles. No heavyweight agent frameworks, no black-box orchestration SDKs — every layer, from OpenAI-compatible SSE parsing and Fail-Closed safety guardrails to stdio/remote MCP, tree-structured sessions, and trajectory evals, is small enough to read end-to-end and hack directly.

<p align="center">
  <img alt="Tau WebUI — three-column layout with session sidebar, tool disclosure flow, floating composer, and context budget inspector" src="./assets/tau-webui-preview.png" width="900" />
</p>

```text
   TAU  v0.4.0 · the full loop · sandbox: seatbelt

  model   deepseek-v4.1-flash:1214 [main] (https://ollama.com/v1)
  tools   read, glob, grep, write, edit, bash, delegate_explore, web_search, web_fetch, load_skill, todo_write, ask_user
  loaded  1 instruction · 0 skills · 0 extensions · 0 mcp · 0 msgs (.tau/session.jsonl)
  help    /model /context /stats /tools /skills /plan /code /backups /undo /grants /tree /compact /exit · @img · Ctrl+C abort
```

---

## Core Capabilities (6-Layer Harness)

| Layer | Core Capabilities |
| :--- | :--- |
| **L1 · Model & Protocol** | **Protocol**: OpenAI-compatible SSE (`reasoning` / `reasoning_content`), optional multi-vendor `PiAiProvider` (`pi-ai`)<br>**Multimodal & Resilience**: image attachments, `reasoning_effort`, `RetryingProvider` (exponential backoff + jitter, `AbortSignal`-aware) |
| **L2 · Core Loop & Concurrency** | **Execution Loop**: multi-turn `TauAgent` loop with in-flight `steer` / `followUp` / `abort` queue & synthetic `tool_result` invariants<br>**Concurrency & Guardrails**: read-only parallel tool batching with write barriers, immediate doom-loop dispatch halt (zero pending writes/approvals), per-turn `onDecision` records, structured `TauError` |
| **L3 · Fail-Closed Safety** | **Policy & AST**: `L0–L3` Fail-Closed policy, WASM tree-sitter Bash AST analysis, permanent hard-deny on physical deletion (`rm`/`unlink`/`git clean`), `realpath` symlink & `.env` guards<br>**Review & Recovery**: unified-diff approval previews, pre-write `.tau/backups/` snapshots with `/undo`, `code` / `plan` modes, `[y/s/N]` session grants<br>**OS Isolation**: macOS `SeatbeltExecutor`, cross-platform `DockerExecutor`, and explicit container profile (`tau -p --container`, state isolated via `TAU_STATE_DIR`) |
| **L4 · Tools, Context & Ecosystem** | **Tools & Web**: `glob` (`tinyglobby` + nested `.gitignore`), `grep`, `todo_write`, `ask_user`, `delegate_explore` read-only subagent, `web_search` & local Readability `web_fetch` (SSRF-guarded)<br>**Context & Sessions**: >32KB output externalization, cache-stable `ToolResultPruner` with high-water re-arming, context-window-scaled compaction thresholds, `/context` budget inspector, tree JSONL sessions (`/checkout`, `/compact`), layered `.tau/config.json` profiles (`/model`), env-only `TAU_*` configuration<br>**Memory & Extensibility**: `AGENTS.md` / `.tau/memory.md`, progressive `SKILL.md`, `jiti` `.ts` extensions (`registerCommand` / `registerContextProvider`), stdio & Streamable HTTP/SSE Remote MCP |
| **L5 · Surfaces & Control Plane** | **CLI & Pipe**: global `tau` CLI (`commander` + `tsup`) with interactive TTY & `-p` non-interactive pipe mode, `--trace-out` ATIF-ready per-turn artifacts, `--max-turns`, `--container`<br>**Protocol Surface**: **ACP v1** stdio server (`session/load`, `set_mode`, `set_model`, image passthrough) + Paseo provider plugin<br>**Web Control Plane**: multi-session Hono HTTP/SSE server (snapshot-first) + 3-column React 19 WebUI (collapsible sidebar, floating composer, approval takeover, Inspector panel) |
| **L6 · Observability & Evals** | **Tracing & Replay**: `SessionTracer` (TTFT, tokens, prompt cache hit rate → `.tau/traces.jsonl`, `/stats`), JSONL timeline export & deterministic offline `ReplayProvider`<br>**Benchmarking**: 5-dimension Trajectory Evals (outcome / coverage / effect / safety / budget) with 10-case `core` + 7-case `reliability` suites, `--mock` / `--live` and `--profiles` matrix reports<br>**Harbor & ATIF**: thin Harbor adapter, 12-task Oracle manifest, native ATIF v2.0 export, and zero-dependency `@tau/forensics` offline KV-cache / paired A/B analysis |

See [docs/architecture.md](./docs/architecture.md) and [docs/roadmap.md](./docs/roadmap.md) for architecture diagrams, roadmap, and explicit Non-Goals.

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
TAU_MODEL=deepseek-v4.1-flash:1214
OLLAMA_API_KEY=your-key

# Option 2: Any OpenAI / OpenAI-compatible API (OpenAI, DeepSeek, OpenRouter, local Ollama, etc.)
# TAU_PROVIDER=openai
# TAU_MODEL=gpt-4o-mini
# OPENAI_API_KEY=your-key
# OPENAI_BASE_URL=https://api.deepseek.com/v1
```

For multiple model profiles and role routing, see `.tau/config.json` (`/model <profile>` switches at runtime).

Verify, build, and launch any surface:

```bash
pnpm typecheck                        # tsc -b + strict test/eval check
pnpm test                             # unit & integration tests (vitest)
pnpm eval                             # deterministic offline Trajectory Evals (core suite, --mock)
pnpm exec tsx packages/evals/src/runner.ts --mock --suite reliability  # 7-case forced-trigger & counterexample suite
pnpm eval:live -- -v                  # run Trajectory Evals against your live LLM
pnpm eval:matrix -- --profiles a,b    # multi-model matrix comparison report

pnpm dev                              # interactive terminal CLI
pnpm build:cli                        # bundle standalone `tau` CLI (supports `tau -p`)
git diff | node packages/cli/dist-bin/tau.mjs -p "review this diff" --output-format json

pnpm web:build && pnpm serve          # multi-session Control Plane + WebUI (http://127.0.0.1:3030)
pnpm web:dev                          # WebUI dev server with Vite HMR (proxies to :3030)
pnpm acp                              # standard ACP v1 stdio server (for Paseo / IDEs)
```

---

## Guided Code Tour (15-Minute Read)

If you are exploring Agent Harness internals or want to fork Tau for your own experiments, reading these 5 areas in order covers the full loop:

1. **Agent loop, concurrency & protocol invariants** → [`packages/core/src/core/agent-loop.ts`](./packages/core/src/core/agent-loop.ts)
2. **Fail-Closed policy, Bash AST analysis & session grants** → [`packages/core/src/security/policy.ts`](./packages/core/src/security/policy.ts), [`packages/core/src/security/bash-ast.ts`](./packages/core/src/security/bash-ast.ts)
3. **OS sandboxes & prompt-cache-friendly context pruning** → [`packages/agent/src/tools/executor.ts`](./packages/agent/src/tools/executor.ts), [`packages/core/src/session/pruner.ts`](./packages/core/src/session/pruner.ts)
4. **Stdio / Remote MCP clients & progressive Skills** → [`packages/agent/src/mcp/stdio-client.ts`](./packages/agent/src/mcp/stdio-client.ts), [`packages/agent/src/mcp/remote-client.ts`](./packages/agent/src/mcp/remote-client.ts), [`packages/agent/src/skills/loader.ts`](./packages/agent/src/skills/loader.ts)
5. **Observability tracing, offline replay & Trajectory Evals** → [`packages/core/src/observability/tracer.ts`](./packages/core/src/observability/tracer.ts), [`packages/evals/src/runner.ts`](./packages/evals/src/runner.ts)

---

## Why "Tau"?

In mathematics, **τ = 2π ≈ 6.283185…** (*The Tau Manifesto*) represents **one full turn** of a circle. Evolved from a Pi-inspired learning prototype (`nano-pi`), **Tau** carries four ideas:

1. **Double the scope**: evolving from a minimal learning prototype (π) into a full-loop personal harness for both **hands-on learning and real shipping** (2π).
2. **The full loop**: every runtime cycle — `turn_start → reasoning → safety approval → tool execution → persistence → observability → turn_end` — completes one full turn.
3. **Time constant**: in control theory, τ denotes system responsiveness and convergence.
4. **Clean ergonomics**: 3 short letters that stay crisp across config and CLI (`tau`, `.tau/`, `TAU.md`, `TAU_MODEL`, `TAU_SANDBOX`).

---

## Project Structure

```plaintext
tau/
├── .github/workflows/ci.yml       # CI: typecheck, CLI & WebUI builds, tests & offline evals
├── AGENTS.md                      # Agent collaboration rules, invariants & regression notes
├── CHANGELOG.md                   # Release & milestone changelog
├── CONTRIBUTING.md                # Design principles, explicit Non-Goals & dev workflow
├── SECURITY.md                    # Defense-in-depth safety model, boundaries & vulnerability reporting
├── LICENSE                        # MIT License
├── assets/                        # Brand SVG kit (mark, nautilus icon, favicon, hero) & WebUI preview
├── docs/
│   ├── architecture.md            # 6-layer topology, sequences & session tree diagrams
│   ├── roadmap.md                 # Feature roadmap & explicit Non-Goals
│   ├── releasing.md               # Versioning policy & release script guide
│   └── experiments/               # Reproducible multi-model & harness empirical reports
├── integrations/
│   ├── harbor-agent-tau/          # Thin Python Harbor adapter (single-file tau.mjs + native ATIF v2.0)
│   └── paseo-provider-tau/        # Paseo ACP Provider plugin
├── scripts/release.mjs            # Zero-dependency version sync, lockfile check & release script
└── packages/                      # pi-style pnpm workspace monorepo (strict unidirectional deps)
    ├── ai/                        # @tau/ai        — LLM protocol, OpenAI-compatible SSE, pi-ai & RetryingProvider
    ├── core/                      # @tau/core      — TauAgent loop, security, session tree, extensions & observability
    ├── agent/                     # @tau/agent     — Tools, sandboxes, skills, MCP, SessionManager & ApprovalCoordinator
    ├── cli/                       # @tau/cli       — Global `tau` CLI, `-p` pipe, ACP v1 stdio & HTTP/SSE Control Plane
    ├── web/                       # @tau/web       — 3-column WebUI (Vite + React 19 + Tailwind CSS v4)
    ├── evals/                     # @tau/evals     — Trajectory Evals runner (--mock / --live / --profiles) & cases
    └── forensics/                 # @tau/forensics — Zero-dep offline ATIF v2.0 KV Cache & paired A/B forensics engine
```

---

## Documentation & Community

- **Architecture & Roadmap**: [docs/architecture.md](./docs/architecture.md) · [docs/roadmap.md](./docs/roadmap.md)
- **Integrations**: [Harbor Adapter (ATIF v2.0)](./integrations/harbor-agent-tau/README.md) · [Paseo ACP Provider](./integrations/paseo-provider-tau/README.md)
- **Empirical Experiments**:
  - [9 Open-Source Agent Harnesses (135 Trials) & Verifier Forensics](./docs/experiments/261227-nine-harness-135trial-forensics.md)
  - [5 Coding Harnesses (75 Trials) & Prompt/Tool Marginal Returns](./docs/experiments/261226-five-harness-75trial-forensics.md)
  - [Phase 2 KV Cache Stabilization: 3.00× Speedup Paired A/B](./docs/experiments/261225-tau-phase2-kv-cache-ab.md)
  - [Harbor 44-Trial Forensics: DeepSeek Harness vs Tau](./docs/experiments/261224-harbor-dsh-vs-tau-forensics.md)
  - [Multi-Model 5D Behavior Jagged-Profile Report](./docs/experiments/261219-multidim-eval-jagged-profile.md)
- **Contributing & Security**: [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [docs/releasing.md](./docs/releasing.md)

This project continues to evolve as a personal lab for agent engineering. If you're building your own harness, running eval experiments, or curious about any design trade-off here, feel free to open an Issue or Discussion to exchange ideas.

## Acknowledgements

Tau stands on the shoulders of great open-source projects and communities:

- **[pi](https://github.com/earendil-works/pi)** — Tau's layered monorepo architecture, tree-structured sessions, and minimal harness philosophy are deeply inspired by `pi`, and `@tau/ai` directly uses `@earendil-works/pi-ai` for optional multi-vendor model support.
- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** — `@tau/web`'s three-column layout, visual hierarchy, floating composer, and disclosure flow draw inspiration from DeepSeek Harness's WebUI design.
- **[Paseo](https://paseo.sh) & ACP / MCP Ecosystems** — for open agent protocols that keep Tau interoperable across hosts and tools.
- **Foundational Open-Source Libraries** — grateful to the maintainers of `web-tree-sitter` & `tree-sitter-bash`, `diff`, `zod`, `@modelcontextprotocol/sdk`, `tinyglobby`, `jiti`, `@mozilla/readability`, `turndown`, `Hono`, `commander`, `tsup`, `React`, `Vite`, `Tailwind CSS`, `streamdown`, and `lucide-react` for keeping each layer small and hackable.

## License

[MIT](./LICENSE) © 2026 liyazhou
