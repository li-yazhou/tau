# tau ($\tau = 2\pi$)

A minimal, strictly-typed, highly customizable personal TypeScript Agent Harness for **learning and shipping** (**减法设计、单脊柱分层、树状持久化、强扩展面**).

## Why `tau`?（命名含义）

在数学中，$\tau = 2\pi \approx 6.283185\dots$（见 *The Tau Manifesto*），代表圆的**完整一圈（one full turn）**。本项目从学习 Pi 架构的 `nano-pi` 起步，正式更名为 **`tau`**，承载四重含义：

1. **致敬起点，走向完整**：从复刻 Pi（$\pi$，半圈）起步，进化为覆盖 **“学习沉淀 + 实战干活”** 两倍边界（$\tau = 2\pi$）的个人专属 Agent。
2. **呼应 Agent 闭环（Turn）**：Agent 运行时的每一次 `turn_start -> 推理 -> 工具执行 -> 持久化 -> turn_end` 正好是一个 **Turn**，而 $\tau$ 的几何本义就是 **one full turn**。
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
├── docs/                          # 架构图、路线图、特性设计与笔记
│   ├── architecture.md            # 六层拓扑、时序与树状会话架构图
│   ├── roadmap.md                 # 按特性组织的开发路线图总索引（含 Non-Goals）
│   ├── features/                  # 独立功能设计与技术选型（YYMMDD-<slug>.md）
│   ├── rfp/                       # 方向评估与暂缓决策留档（YYMMDD-<slug>.md）
│   ├── notes/                     # 学习笔记与专题参考（ts-agent-harness-guide.md）
│   └── archive/                   # 历史设计基线归档（nano-pi-design.md）
├── integrations/
│   └── paseo-provider-tau/        # Paseo ACP Provider 插件（基于 runAcpProvider）
└── src/
    ├── ai/                        # 厂商无关的模型协议、流式适配与指数退避重试（RetryingProvider）
    ├── core/                      # 核心 Agent Loop、只读并发批次、Doom-Loop 熔断、工具契约与队列控制面
    ├── security/                  # Fail-Closed 分级策略、路径防逃逸、写前备份与会话授权
    ├── session/                   # 树状 Append-only 会话持久化、上下文压缩与项目记忆（AGENTS.md / memory.md）
    ├── skills/                    # Skills 渐进式披露（.tau/skills/*/SKILL.md 发现与索引）
    ├── mcp/                       # 极简 stdio JSON-RPC 2.0 MCP 客户端与工具桥接（.tau/mcp.json / ACP）
    ├── tools/                     # 读写编辑/bash、glob/grep 检索、输出外部化、Seatbelt 沙箱、联网搜索、load_skill 与 delegate_explore 子 Agent
    ├── extensions/                # 类型安全插件钩子体系与 .tau/extensions/ 动态热加载
    └── surfaces/                  # 交互入口（CLI / ACP stdio / Headless HTTP+SSE Server）
```

## Quick Start

```bash
cp .env.example .env   # 填入 OLLAMA_API_KEY 或 OPENAI_API_KEY
pnpm install
pnpm typecheck
pnpm test
pnpm dev               # 启动交互式 CLI
pnpm acp               # 启动标准 ACP stdio 服务（供 Paseo / IDE 接入）
pnpm serve             # 启动 Headless HTTP/SSE 服务（http://127.0.0.1:3030）
```

详见 [docs/architecture.md](./docs/architecture.md) 与 [docs/roadmap.md](./docs/roadmap.md)。
