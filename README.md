<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/tau-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/tau-hero-light.svg" />
    <img alt="Tau — τ = 2π · the full loop" src="./assets/tau-hero-light.svg" width="520" />
  </picture>
</p>

# Tau ($\tau = 2\pi$)

A minimal, strictly-typed, highly customizable personal TypeScript Agent Harness for **learning and shipping** (**减法设计、单脊柱分层、树状持久化、强扩展面**).

## 你好，我是 Tau

> 你好，我是 **Tau（$\tau = 2\pi$）**——一个不依赖重型 Agent 框架、代码精炼到可以通读每一行的个人定制化 TypeScript Coding Agent。

我的设计目标很单纯：**既是你研究 Agent Harness 工程原理的透明实验台，也是能放心放进真实工作区里一起干活的日常搭档。**

- **我会怎么帮你干活**：
  - **高效查与改**：用纯只读 `glob` / `grep` / `read` 并发检索代码，遇到大范围调研可派出隔离上下文的只读子 Agent（`delegate_explore`）；用 `write` / `edit` / `bash` 精准落地改动；超长输出自动落盘 `.tau/outputs/` 供按需精读。
  - **能联网、能接生态**：按需挂载 DeepSeek / Ollama 联网搜索与网页抓取（`web_search` / `web_fetch`），内置零依赖 `stdio` MCP 客户端（`.tau/mcp.json`）与可热重载的本地插件（`.tau/extensions/`）、渐进式披露 Skills（`.tau/skills/`）。
  - **记性好且可回溯**：会话以树状 Append-only JSONL 持久化，支持无损 `/checkout` 切分支与 `/compact` 摘要压缩；自动发现项目 `AGENTS.md` / `TAU.md` 与跨会话记忆 `.tau/memory.md`（`/remember`）。
  - **稳健可控、多端可用**：内置 429/5xx 指数退避重试与 Doom-Loop 重复失败熔断；既可在终端 CLI（`pnpm dev`）直连，也能通过标准 ACP v1（`pnpm acp`）作为一等公民接入 Paseo 等桌面/移动端控制面，或以 Headless HTTP/SSE 服务运行（`pnpm serve`）。
- **我绝不越过的安全底线**：
  - **默认拒绝（Fail-Closed）**：一切文件写入、非只读 Shell、联网请求与外部 MCP 调用均需你显式审批（支持单次或会话级授权）。
  - **覆写先留底**：每次 `write` / `edit` 覆写已有文件前，自动将原文件快照到 `.tau/backups/`；macOS 下默认启用 Seatbelt 沙箱将 Shell 写边界锁死在当前工作区。
  - **物理删除绝对红线**：我永远不会执行 `rm`、`unlink`、`git clean` 等物理删除命令，也绝不偷读 `.env` 与私钥文件——需要删文件时，我会老老实实交给你自己动手。

## Why Tau?（命名含义）

在数学中，$\tau = 2\pi \approx 6.283185\dots$（见 *The Tau Manifesto*），代表圆的**完整一圈（one full turn）**。本项目从学习 Pi 架构的 `nano-pi` 起步，正式更名为 **Tau**，承载四重含义：

1. **致敬起点，走向完整**：从复刻 Pi（$\pi$，半圈）起步，进化为覆盖 **“学习沉淀 + 实战干活”** 两倍边界（$\tau = 2\pi$）的个人专属 Agent。
2. **呼应 Agent 完整闭环（The Full Loop）**：Agent 运行时的每一次 `turn_start -> 推理 -> 安全审批 -> 工具执行 -> 持久化 -> 观测评测 -> turn_end` 正构成 **the full loop**，呼应 $\tau$ 在几何上“走完完整一圈”的本义。
3. **响应时间常数**：在控制论与系统工程中，$\tau$ 代表系统的响应时间常数（Time Constant），寓意低延迟、高收敛的控制面。
4. **极简工程手感**：3 个字母短小不撞名，落地到配置与工作流极其干净——`tau`、`.tau/`、`TAU.md`、`TAU_MODEL`、`TAU_SANDBOX`。

## Tech Stack

- **Runtime**: Node.js 24+ (ESM)
- **Package Manager**: pnpm
- **Language**: TypeScript (`strict` + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`)
- **Validation**: Zod
- **Dev & Test**: `tsx` + `vitest`

## Project Structure

```plaintext
tau/
├── AGENTS.md                      # 项目级 Agent 协作规范、环境约定与防回归指南
├── CHANGELOG.md                   # 版本与里程碑变更记录
├── assets/                        # 品牌视觉 SVG 套件（R2 主标、N1 鹦鹉螺吉祥物、README 暗/亮横幅与 Favicon）
├── docs/                          # 架构图、路线图、特性设计与笔记
│   ├── architecture.md            # 六层拓扑、时序与树状会话架构图
│   ├── roadmap.md                 # 按特性组织的开发路线图总索引（含 Non-Goals）
│   ├── releasing.md               # 版本号维护规则、单源同步与发版指南
│   ├── features/                  # 独立功能设计与技术选型（YYMMDD-<slug>.md）
│   ├── rfp/                       # 方向评估与暂缓决策留档（YYMMDD-<slug>.md）
│   ├── notes/                     # 学习笔记与专题参考（ts-agent-harness-guide.md）
│   └── archive/                   # 历史设计基线归档（nano-pi-design.md）
├── evals/                         # Trajectory Evals 离线/实机评测框架与基准用例
├── scripts/
│   └── release.mjs                # 零依赖版本发版脚本（锁步更新 package.json 与 CHANGELOG.md）
├── integrations/
│   └── paseo-provider-tau/        # Paseo ACP Provider 插件（基于 runAcpProvider）
└── src/
    ├── version.ts                 # 版本号唯一真相源（读取根 package.json）
    ├── ai/                        # 厂商无关的模型协议、流式适配与指数退避重试（RetryingProvider）
    ├── core/                      # 核心 Agent Loop、只读并发批次、Doom-Loop 熔断、工具契约与队列控制面
    ├── security/                  # Fail-Closed 分级策略、路径防逃逸、写前备份与会话授权
    ├── session/                   # 树状 Append-only 会话持久化、上下文压缩与项目记忆（AGENTS.md / memory.md）
    ├── skills/                    # Skills 渐进式披露（.tau/skills/*/SKILL.md 发现与索引）
    ├── mcp/                       # 极简 stdio JSON-RPC 2.0 MCP 客户端与工具桥接（.tau/mcp.json / ACP）
    ├── observability/             # TTFT/Token/Cache 指标追踪、.tau/traces.jsonl 与离线确定性回放
    ├── tools/                     # 读写编辑/bash、glob/grep 检索、输出外部化、Seatbelt/Docker 沙箱、联网搜索、load_skill 与 delegate_explore 子 Agent
    ├── extensions/                # 类型安全插件钩子体系与 .tau/extensions/ 动态热加载
    └── surfaces/                  # 交互入口（CLI / ACP stdio / 多会话 Headless Control Plane 与异步审批控制台）
```

## Quick Start

```bash
cp .env.example .env   # 填入 OLLAMA_API_KEY 或 OPENAI_API_KEY
pnpm install
pnpm typecheck
pnpm test
pnpm eval              # 运行离线 Trajectory Evals 回归
pnpm dev               # 启动交互式 CLI
pnpm acp               # 启动标准 ACP stdio 服务（供 Paseo / IDE 接入）
pnpm serve             # 启动多会话 Headless HTTP/SSE 服务（http://127.0.0.1:3030）
pnpm release 0.2.0 --dry-run  # 预览版本号升级与 CHANGELOG 归档
```

详见 [docs/architecture.md](./docs/architecture.md)、[docs/roadmap.md](./docs/roadmap.md) 与 [docs/releasing.md](./docs/releasing.md)。
