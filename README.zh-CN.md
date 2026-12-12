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

# Tau (τ = 2π)

一个极简透明、严格类型、高度可定制的个人 **Agent Harness** —— 面向深入掌握 Agent 底层工程原理、开展 Agent 实验与日常实战协作。只引入聚焦的轻量依赖，不使用 Agent 编排框架。

> **当前状态**：`v0.2.1` 已发布，`v0.3.0` 推进中（见 [路线图](./docs/roadmap.md)）。

> **「我不能创造的东西，我就没有真正理解。」** —— 理查德·费曼
>
> 理解一个事物最好的方式，就是亲手创造它。不依赖重型 Agent 框架，不做黑盒抽象——从 OpenAI-compatible SSE 流式解析、Fail-Closed 安全护栏，到 stdio MCP、树状会话持久化与 Trajectory Evals，每一层都精炼到可以通读并随手改造。

```text
   TAU  v0.2.1 · τ = 2π · the full loop · sandbox: seatbelt

  model   deepseek-v4.1-flash:1017 (https://ollama.com/v1)
  tools   read, glob, grep, write, edit, bash, delegate_explore, web_search, web_fetch, load_skill, todo_write, ask_user
  loaded  1 instruction · 0 skills · 0 extensions · 0 mcp · 0 msgs (.tau/session.jsonl)
  help    /model /stats /tools /skills /plan /code /backups /undo /grants /tree /compact /exit · @img · Ctrl+C abort
```

---

## 核心能力一览（六层 Agent Harness）

| 层级 | 核心机制 | 关键源码 |
| :--- | :--- | :--- |
| **L1 · 模型协议与韧性** | 厂商无关 OpenAI-compatible SSE 适配（兼容 `reasoning` / `reasoning_content` 思考链）、可选多厂商 `PiAiProvider`（基于 `pi-ai`）、图片输入与 `reasoning_effort` 透传、`RetryingProvider` 429/5xx 指数退避重试（带 jitter、感知 `AbortSignal`、拒绝 mid-stream 重复输出） | [`packages/ai/`](./packages/ai/) |
| **L2 · 核心循环与并发** | 多轮 `TauAgent` 循环、在途 `steer` / `followUp` / `abort` 控制队列（中断自动补齐合成 `tool_result` 保持协议自洽）、相邻只读工具并发批次 + 写屏障保序、`DoomLoopDetector` 重复失败熔断 | [`packages/core/src/core/`](./packages/core/src/core/) |
| **L3 · Fail-Closed 安全底线** | L0–L3 四级策略引擎、纯 WASM tree-sitter Bash AST 语义审查（混淆还原、子 shell、`sh -c`、重定向）、**物理删除永久硬禁**（`rm`/`unlink`/`git clean`）、`realpath` 防符号链接逃逸、`.env`/私钥保护、Unified Diff 审批预览、写前自动快照（`.tau/backups/`）与 `/undo` 恢复、Plan Mode 只读规划模式、`[y/s/N]` 会话级授权（高自由度网络/Shell/内联执行命令强制单次审批）、macOS `SeatbeltExecutor` 与跨平台 `DockerExecutor` | [`packages/core/src/security/`](./packages/core/src/security/), [`packages/agent/src/tools/executor.ts`](./packages/agent/src/tools/executor.ts) |
| **L4 · 工具、记忆与生态** | 纯只读 `glob` / `grep`（优先 `rg`，无 `rg` 自动降级纯 Node，默认隔离 `.tau/` 运行时产物）、>32KB 输出外部化落盘（`.tau/outputs/`）、`todo_write` 与 `ask_user` 协作工具、分层配置（`.tau/config.json`）与多模型 Profile / `/model` 运行时切换、内容寻址图片附件存储、隔离上下文只读子 Agent（`delegate_explore`）、DeepSeek/Ollama `web_search` & `web_fetch`（SSRF 拦截）、树状 Append-only JSONL 会话（`/checkout`、`/compact`）、`AGENTS.md`/`.tau/memory.md`、渐进式披露 `SKILL.md`、可热重载 `.tau/extensions/`、零依赖 stdio JSON-RPC 2.0 MCP 客户端 | [`packages/agent/`](./packages/agent/), [`packages/core/src/session/`](./packages/core/src/session/), [`packages/core/src/extensions/`](./packages/core/src/extensions/) |
| **L5 · 多端交互控制面** | 交互式终端 CLI（TTY Raw Mode 拦截 `Ctrl+C` 防进程树误杀）、标准 JSON-RPC 2.0 **ACP v1** stdio Surface（附 Paseo Provider 插件）、多会话 Hono HTTP/SSE 控制面（Snapshot-First、刷新不中断）与轻量 React WebUI（Diff 审批、Steering、Trace 面板） | [`packages/cli/`](./packages/cli/), [`packages/web/`](./packages/web/), [`integrations/paseo-provider-tau/`](./integrations/paseo-provider-tau/) |
| **L6 · 可观测性与评测** | `SessionTracer`（TTFT、耗时、Token 与 Prompt Cache 命中率 → `.tau/traces.jsonl`，CLI `/stats`）、JSONL 会话时间线导出与零网络确定性 `ReplayProvider`、Trajectory Evals 评测框架（`--mock` 回归与 `--live --verbose` 实机评测） | [`packages/core/src/observability/`](./packages/core/src/observability/), [`packages/evals/`](./packages/evals/) |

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
TAU_MODEL=deepseek-v4.1-flash:1017
OLLAMA_API_KEY=your-key

# 方式 2：任意 OpenAI / OpenAI-compatible 接口（OpenAI、DeepSeek、OpenRouter、本地 Ollama 等）
# TAU_PROVIDER=openai
# TAU_MODEL=gpt-4o-mini
# OPENAI_API_KEY=your-key
# OPENAI_BASE_URL=https://api.deepseek.com/v1
```

如需多模型 Profile 与角色路由，可使用 `.tau/config.json`（运行时通过 `/model <profile>` 切换）。

运行校验并启动任意入口：

```bash
pnpm typecheck          # TypeScript 全包构建与严格类型检查（tsc -b + tsconfig.check.json）
pnpm test               # 单元测试与集成测试（vitest）
pnpm eval               # 离线确定性 Trajectory Evals 回归（--mock）
pnpm eval:live -- -v    # 使用真实模型运行 Trajectory Evals 并输出轨迹明细

pnpm dev                # 启动交互式终端 CLI
pnpm web:build          # 构建 WebUI（由 pnpm serve 静态托管）
pnpm serve              # 启动多会话控制面 + WebUI（http://127.0.0.1:3030）
pnpm web:dev            # WebUI 前端热更新调试（Vite HMR，代理至 :3030）
pnpm acp                # 启动标准 ACP v1 stdio 服务（供 Paseo / IDE 接入）
```

---

## 15 分钟源码导读

如果你同样在研究 Agent Harness 底层实现，或想基于 Tau 做自己的定制实验，按以下 5 步顺序阅读即可串起完整闭环：

1. **核心循环、并发写屏障与协议不变量** → [`packages/core/src/core/agent-loop.ts`](./packages/core/src/core/agent-loop.ts)
2. **Fail-Closed 安全策略、Bash AST 语义审查与会话授权** → [`packages/core/src/security/policy.ts`](./packages/core/src/security/policy.ts)、[`packages/core/src/security/bash-ast.ts`](./packages/core/src/security/bash-ast.ts)
3. **轻量级 OS 沙箱包装（macOS Seatbelt & Docker）** → [`packages/agent/src/tools/executor.ts`](./packages/agent/src/tools/executor.ts)
4. **零依赖 stdio MCP 客户端与 Skills 渐进式披露** → [`packages/agent/src/mcp/stdio-client.ts`](./packages/agent/src/mcp/stdio-client.ts)、[`packages/agent/src/skills/loader.ts`](./packages/agent/src/skills/loader.ts)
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
├── .github/workflows/ci.yml       # CI：自动运行 typecheck、单测与离线 Trajectory Evals
├── AGENTS.md                      # 项目级 Agent 协作规范、架构硬约束与防回归指南
├── CHANGELOG.md                   # 版本与里程碑变更记录
├── CONTRIBUTING.md                # 设计原则、Non-Goals 红线与开发规范
├── SECURITY.md                    # 纵深安全模型、适用边界与漏洞上报说明
├── LICENSE                        # MIT 开源协议
├── assets/                        # 品牌视觉 SVG 套件（R2 主标、N1 鹦鹉螺、暗/亮 Hero 横标）
├── docs/
│   ├── architecture.md            # 六层拓扑、时序与树状会话架构图
│   ├── roadmap.md                 # 按特性组织的开发路线图总索引（含 Non-Goals）
│   ├── releasing.md               # 版本号单源管控与发版指南
│   ├── features/                  # 独立功能设计与技术选型（YYMMDD-<slug>.md）
│   ├── notes/                     # 专题笔记（Harness 指南、审批拦截链）与 v0.2.0 实机验收记录
│   ├── rfp/                       # 方向评估与暂缓决策留档
│   └── archive/                   # 历史设计基线归档
├── integrations/
│   └── paseo-provider-tau/        # Paseo ACP Provider 插件
├── scripts/release.mjs            # 零依赖版本锁步与发版脚本
└── packages/                      # pi 风格 pnpm Workspace Monorepo（严格单向依赖）
    ├── ai/                        # @tau/ai    — 厂商无关模型协议、SSE 适配与 RetryingProvider
    ├── core/                      # @tau/core  — 核心循环、安全策略、树状会话、扩展总线与可观测
    ├── agent/                     # @tau/agent — 工具、沙箱、Skills、MCP、SessionManager 与审批协调器
    ├── cli/                       # @tau/cli   — 终端 CLI、ACP v1 stdio 与多会话 HTTP/SSE 控制面
    ├── web/                       # @tau/web   — 轻量 WebUI（Vite + React 19 + Tailwind CSS v4）
    └── evals/                     # @tau/evals — Trajectory Evals 执行器（--mock / --live）与基准用例
```

---

## 文档导航与交流

- **架构与路线图**：[docs/architecture.md](./docs/architecture.md) · [docs/roadmap.md](./docs/roadmap.md)
- **ACP 与 Paseo 接入**：[integrations/paseo-provider-tau/README.md](./integrations/paseo-provider-tau/README.md) · [docs/features/261204-paseo-acp-integration.md](./docs/features/261204-paseo-acp-integration.md)
- **v0.2.0 实机验收记录**：[docs/notes/261205-v0.2.0-feature-verification.md](./docs/notes/261205-v0.2.0-feature-verification.md)（真实模型与 API 压测数据、踩坑与加固实录）
- **开发与安全说明**：[CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [docs/releasing.md](./docs/releasing.md)

本项目作为个人 Agent 工程实验台长期维护演进。如果你也对 Agent Harness 底层设计、安全护栏、Eval 评测或定制个人 Agent 感兴趣，欢迎通过 Issue / Discussion 一起交流探讨。

## License

[MIT](./LICENSE) © 2026 liyazhou
