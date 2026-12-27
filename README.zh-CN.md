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
  <img alt="测试与评测" src="https://img.shields.io/badge/tests-vitest_%2B_trajectory_evals-18181b?style=flat-square" />
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-18181b?style=flat-square" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# Tau

一个极简透明、严格类型、高度可定制的个人 **Agent Harness** —— 面向深入掌握 Agent 底层工程原理、开展 Agent 实验与日常实战协作。只引入聚焦的轻量依赖，不使用 Agent 编排框架。

> **当前状态**：`v0.4.0` 已发布（见 [变更日志](./CHANGELOG.md) 与 [路线图](./docs/roadmap.md)）。

> **「我不能创造的东西，我就没有真正理解。」** —— 理查德·费曼
>
> 理解一个事物最好的方式，就是亲手创造它。不依赖重型 Agent 框架，不做黑盒抽象——从 OpenAI-compatible SSE 流式解析、Fail-Closed 安全护栏，到 stdio/Remote MCP、树状会话持久化与 Trajectory Evals，每一层都精炼到可以通读并随手改造。

<p align="center">
  <img alt="Tau WebUI — 三栏布局：会话侧栏、工具过程流、悬浮输入区与上下文预算检视面板" src="./assets/tau-webui-preview.png" width="900" />
</p>

```text
   TAU  v0.4.0 · the full loop · sandbox: seatbelt

  model   deepseek-v4.1-flash:1214 [main] (https://ollama.com/v1)
  tools   read, glob, grep, write, edit, bash, delegate_explore, web_search, web_fetch, load_skill, todo_write, ask_user
  loaded  1 instruction · 0 skills · 0 extensions · 0 mcp · 0 msgs (.tau/session.jsonl)
  help    /model /context /stats /tools /skills /plan /code /backups /undo /grants /tree /compact /exit · @img · Ctrl+C abort
```

---

## 核心能力一览（六层 Agent Harness）

| 层级 | 核心机制 |
| :--- | :--- |
| **L1 · 模型协议与韧性** | **协议适配**：OpenAI-compatible SSE（兼容 `reasoning` / `reasoning_content`）、可选多厂商 `PiAiProvider`（`pi-ai`）<br>**多模态与韧性**：图片输入、`reasoning_effort` 透传、`RetryingProvider` 指数退避重试（jitter + `AbortSignal` 感知） |
| **L2 · 核心循环与并发** | **主循环与队列**：多轮 `TauAgent` 循环、在途 `steer` / `followUp` / `abort` 队列（合成 `tool_result` 保持协议自洽）<br>**并发与熔断**：相邻只读工具并发批次 + 写屏障保序、`DoomLoopDetector` 熔断即时止派（剩余写入/审批为零）、逐轮 `onDecision` 机制记录、全链路结构化 `TauError` |
| **L3 · Fail-Closed 安全底线** | **策略与审查**：`L0–L3` 分级策略、WASM tree-sitter Bash AST 语义审查、**物理删除永久硬禁**（`rm`/`unlink`/`git clean`）、`realpath` 符号链接与 `.env` 保护<br>**审批与恢复**：Unified Diff 预览、`.tau/backups/` 写前快照与 `/undo`、`code` / `plan` 模式、`[y/s/N]` 会话授权<br>**沙箱隔离**：macOS `SeatbeltExecutor`、跨平台 `DockerExecutor` 与显式容器模式（`tau -p --container`，状态经 `TAU_STATE_DIR` 外置） |
| **L4 · 工具、上下文与生态** | **内置工具**：`glob`（`tinyglobby` + 嵌套 `.gitignore`）、`grep`、`todo_write`、`ask_user`、`delegate_explore` 只读子 Agent、`web_search` 与本地 Readability `web_fetch`（SSRF 加固）<br>**上下文与会话**：>32KB 输出外部化、Prompt-Cache 友好且高水位滞后重武装的 `ToolResultPruner`、按上下文窗口动态缩放的压缩阈值、`/context` 预算透视、树状 JSONL 会话（`/checkout`、`/compact`）、分层 `.tau/config.json` 多模型 Profile（`/model`）与纯 `TAU_*` 环境变量直配<br>**记忆与扩展**：`AGENTS.md` / `.tau/memory.md`、渐进式 `SKILL.md`、`jiti` `.ts` 扩展（`registerCommand` / `registerContextProvider`）、stdio 与 Streamable HTTP/SSE Remote MCP |
| **L5 · 多端交互控制面** | **命令行与管道**：全局 `tau` CLI（交互 TTY + `-p` 非交互管道模式）、`--trace-out` ATIF-ready 逐轮轨迹、`--max-turns`、`--container`<br>**开放协议接入**：标准 **ACP v1** stdio 服务（`session/load`、`set_mode`、`set_model`、图片透传）与 Paseo Provider 插件<br>**Web 控制面**：多会话 Hono HTTP/SSE 控制面（Snapshot-First）+ 三栏 React 19 WebUI（可折叠侧栏、悬浮输入区、审批 Takeover、右侧检视面板） |
| **L6 · 可观测性与评测** | **追踪与回放**：`SessionTracer`（TTFT、Token、Prompt Cache 命中率 → `.tau/traces.jsonl`，`/stats`）、JSONL 时间线导出与离线确定性 `ReplayProvider`<br>**评测基准**：五维分拆 Trajectory Evals（outcome / coverage / effect / safety / budget），10 场景 `core` + 7 场景 `reliability` 套件（`--mock`、`--live` 与 `--profiles` 多模型矩阵对比报表）<br>**Harbor 与法医**：薄 Harbor 适配器、12 题 Oracle 门禁、原生 ATIF v2.0 导出与零依赖 `@tau/forensics` 离线 KV Cache / 配对 A/B 分析 |

完整架构图、演进路线与 Non-Goals 见 [docs/architecture.md](./docs/architecture.md) 与 [docs/roadmap.md](./docs/roadmap.md)。

---

## 快速开始

环境要求：**Node.js 22+**（推荐 `24+`）与 **pnpm 11+**。

```bash
pnpm install
cp .env.example .env
```

编辑本地 `.env` 配置你的模型接口（`.env` 已被 `.gitignore` 忽略）：

```dotenv
# 方式 1：Ollama Cloud（.env.example 默认配置）
TAU_PROVIDER=ollama-cloud
TAU_MODEL=deepseek-v4.1-flash:1214
OLLAMA_API_KEY=your-key

# 方式 2：任意 OpenAI / OpenAI-compatible 接口（OpenAI、DeepSeek、OpenRouter、本地 Ollama 等）
# TAU_PROVIDER=openai
# TAU_MODEL=gpt-4o-mini
# OPENAI_API_KEY=your-key
# OPENAI_BASE_URL=https://api.deepseek.com/v1
```

如需多模型 Profile 与角色路由，可使用 `.tau/config.json`（运行时通过 `/model <profile>` 切换）。

运行校验、构建并启动任意入口：

```bash
pnpm typecheck                        # 全包构建与严格类型检查（tsc -b + tsconfig.check.json）
pnpm test                             # 单元测试与集成测试（vitest）
pnpm eval                             # 离线确定性 Trajectory Evals 回归（core 套件，--mock）
pnpm exec tsx packages/evals/src/runner.ts --mock --suite reliability  # 7 场景强制触发与反例套件
pnpm eval:live -- -v                  # 使用真实模型运行 Trajectory Evals 并输出轨迹明细
pnpm eval:matrix -- --profiles a,b    # 多模型矩阵对比评测报表

pnpm dev                              # 启动交互式终端 CLI
pnpm build:cli                        # 打包单文件 `tau` CLI（支持 `tau -p` 管道模式）
git diff | node packages/cli/dist-bin/tau.mjs -p "review this diff" --output-format json

pnpm web:build && pnpm serve          # 构建并启动多会话控制面 + WebUI（http://127.0.0.1:3030）
pnpm web:dev                          # WebUI 前端热更新调试（Vite HMR，代理至 :3030）
pnpm acp                              # 启动标准 ACP v1 stdio 服务（供 Paseo / IDE 接入）
```

---

## 15 分钟源码导读

如果你同样在研究 Agent Harness 底层实现，或想基于 Tau 做自己的定制实验，按以下 5 步顺序阅读即可串起完整闭环：

1. **核心循环、并发写屏障与协议不变量** → [`packages/core/src/core/agent-loop.ts`](./packages/core/src/core/agent-loop.ts)
2. **Fail-Closed 安全策略、Bash AST 语义审查与会话授权** → [`packages/core/src/security/policy.ts`](./packages/core/src/security/policy.ts)、[`packages/core/src/security/bash-ast.ts`](./packages/core/src/security/bash-ast.ts)
3. **OS 沙箱包装与 Prompt-Cache 友好上下文剪枝** → [`packages/agent/src/tools/executor.ts`](./packages/agent/src/tools/executor.ts)、[`packages/core/src/session/pruner.ts`](./packages/core/src/session/pruner.ts)
4. **Stdio / Remote MCP 客户端与 Skills 渐进式披露** → [`packages/agent/src/mcp/stdio-client.ts`](./packages/agent/src/mcp/stdio-client.ts)、[`packages/agent/src/mcp/remote-client.ts`](./packages/agent/src/mcp/remote-client.ts)、[`packages/agent/src/skills/loader.ts`](./packages/agent/src/skills/loader.ts)
5. **指标追踪、离线确定性回放与 Trajectory Evals** → [`packages/core/src/observability/tracer.ts`](./packages/core/src/observability/tracer.ts)、[`packages/evals/src/runner.ts`](./packages/evals/src/runner.ts)

---

## Why Tau?（命名含义）

在数学中，**τ = 2π ≈ 6.283185…**（见 *The Tau Manifesto*），代表圆的**完整一圈（one full turn）**。本项目从学习 Pi 架构的 `nano-pi` 起步，正式更名为 **Tau**，承载四重含义：

1. **致敬起点，走向完整**：从复刻 Pi（π，半圈）起步，进化为覆盖 **“底层学习沉淀 + 实战干活”** 两倍边界（τ = 2π）的个人专属 Agent。
2. **呼应 Agent 完整闭环（The Full Loop）**：每一次 `turn_start → 推理 → 安全审批 → 工具执行 → 持久化 → 观测评测 → turn_end` 正构成 **the full loop**。
3. **响应时间常数**：在控制论与系统工程中，τ 代表系统的响应时间常数（Time Constant），寓意低延迟、高收敛的控制面。
4. **极简工程手感**：3 个字母短小干净，落地到配置与目录极其利落——`tau`、`.tau/`、`TAU.md`、`TAU_MODEL`、`TAU_SANDBOX`。

---

## 目录结构

```plaintext
tau/
├── .github/workflows/ci.yml       # CI：typecheck、CLI & WebUI 构建、单测与离线 Trajectory Evals
├── AGENTS.md                      # 项目级 Agent 协作规范、架构硬约束与防回归指南
├── CHANGELOG.md                   # 版本与里程碑变更记录
├── CONTRIBUTING.md                # 设计原则、Non-Goals 红线与开发规范
├── SECURITY.md                    # 纵深安全模型、适用边界与漏洞上报说明
├── LICENSE                        # MIT 开源协议
├── assets/                        # 品牌视觉 SVG 套件（主标、鹦鹉螺、Favicon、Hero）与 WebUI 预览图
├── docs/
│   ├── architecture.md            # 六层拓扑、时序与树状会话架构图
│   ├── roadmap.md                 # 按特性组织的开发路线图总索引（含 Non-Goals）
│   ├── releasing.md               # 版本号单源管控与发版指南
│   └── experiments/               # 公开可复现的多模型与 Harness 实证实验报告
├── integrations/
│   ├── harbor-agent-tau/          # 薄 Python Harbor 适配器（单文件 tau.mjs + 原生 ATIF v2.0）
│   └── paseo-provider-tau/        # Paseo ACP Provider 插件
├── scripts/release.mjs            # 零依赖版本锁步、锁文件校验与发版脚本
└── packages/                      # pi 风格 pnpm Workspace Monorepo（严格单向依赖）
    ├── ai/                        # @tau/ai        — 厂商无关模型协议、SSE 适配、pi-ai 与 RetryingProvider
    ├── core/                      # @tau/core      — 核心循环、安全策略、树状会话、扩展总线与可观测
    ├── agent/                     # @tau/agent     — 工具、沙箱、Skills、MCP、SessionManager 与审批协调器
    ├── cli/                       # @tau/cli       — 全局 `tau` CLI、`-p` 管道、ACP v1 stdio 与 HTTP/SSE 控制面
    ├── web/                       # @tau/web       — 三栏 WebUI（Vite + React 19 + Tailwind CSS v4）
    ├── evals/                     # @tau/evals     — Trajectory Evals 执行器（--mock / --live / --profiles）与用例
    └── forensics/                 # @tau/forensics — 零依赖离线 ATIF v2.0 KV Cache 与配对 A/B 法医引擎
```

---

## 文档导航与交流

- **架构与路线图**：[docs/architecture.md](./docs/architecture.md) · [docs/roadmap.md](./docs/roadmap.md)
- **生态集成**：[Harbor 适配器（ATIF v2.0）](./integrations/harbor-agent-tau/README.md) · [Paseo ACP Provider](./integrations/paseo-provider-tau/README.md)
- **实证实验报告**：
  - [九家开源 Agent Harness 135 场同场实证与 Verifier 假阳性取证](./docs/experiments/261227-nine-harness-135trial-forensics.md)
  - [五家开源 Coding Harness 75 场源码横评与边际收益实证](./docs/experiments/261226-five-harness-75trial-forensics.md)
  - [Phase 2 KV Cache 稳定化与 3.00× 提速配对 A/B 实证](./docs/experiments/261225-tau-phase2-kv-cache-ab.md)
  - [Harbor 44 场轨迹法医：DeepSeek Harness vs Tau 基线对决](./docs/experiments/261224-harbor-dsh-vs-tau-forensics.md)
  - [多模型五维行为锯齿体检报告](./docs/experiments/261219-multidim-eval-jagged-profile.md)
- **开发与安全说明**：[CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [docs/releasing.md](./docs/releasing.md)

本项目作为个人 Agent 工程实验台长期维护演进。如果你也对 Agent Harness 底层设计、安全护栏、Eval 评测或定制个人 Agent 感兴趣，欢迎通过 Issue / Discussion 一起交流探讨。

## 致谢

Tau 的诞生与演进离不开优秀的开源项目与社区：

- **[pi](https://github.com/earendil-works/pi)** — Tau 的分层 Monorepo 架构、树状会话与极简 Harness 设计理念深受 `pi` 启发，同时 `@tau/ai` 直接引用了 `@earendil-works/pi-ai` 提供可选的多厂商模型适配。
- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** — `@tau/web` 的三栏布局、视觉层级、悬浮输入区与过程折叠流设计参考了 DeepSeek Harness 的 WebUI 交互范式。
- **[Paseo](https://paseo.sh) 与 ACP / MCP 协议生态** — 开放的 Agent 通信与工具协议让 Tau 能够轻松接入外部宿主与生态工具。
- **基础开源库** — 感谢 `web-tree-sitter` & `tree-sitter-bash`、`diff`、`zod`、`@modelcontextprotocol/sdk`、`tinyglobby`、`jiti`、`@mozilla/readability`、`turndown`、`Hono`、`commander`、`tsup`、`React`、`Vite`、`Tailwind CSS`、`streamdown`、`lucide-react` 等项目与维护者，让 Tau 能在不引入重型框架的前提下保持精炼可控。

## License

[MIT](./LICENSE) © 2026 liyazhou
