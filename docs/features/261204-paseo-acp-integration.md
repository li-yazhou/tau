# Tau 接入 Paseo 与 ACP 协议技术选型

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done (MVP)`（标准 ACP Surface 与 Paseo Provider 插件已落地，通过 34 项单测与本机 Paseo `0.19.1` 实机加载及诊断 `Status: Ready` 验证） |
| **选型结论** | 为 Tau 新增标准 **ACP（Agent Client Protocol）** Surface，通过 Paseo `runAcpProvider()` 插件接入 |
| **执行节奏** | **安全底线先行，紧接 ACP MVP**：先完成 Fail-Closed 策略引擎、写前备份与 Seatbelt 物理边界，再打通 ACP Surface + Paseo 插件，复用统一 `ApprovalHandler` 对接 `session/request_permission` |
| **关联文档** | [安全底线与纵深防御](./261204-safety-guardrails.md) · [审批体验优化与会话级授权](./261204-approval-ux-session-grants.md) · [ACP 二期与全局 CLI](./261209-cli-acp-remote-mcp.md) · [Electron 桌面端评估](./261203-electron-desktop-surface.md) · [architecture.md](../architecture.md) · [roadmap.md](../roadmap.md) |

---

## 1. 背景与目标

在 [Electron 桌面端评估 RFP](./261203-electron-desktop-surface.md) 中，我们决定暂缓基于 Electron 自研桌面端界面。为在不背负桌面/移动端基建债的前提下获得高质量的交互与调度能力，本次评估的目标明确为两层：

1. **短期目标**：以 **Paseo** 作为现成的 Control Plane 与多端 Surface（Desktop / Mobile / Web / 多 Git Worktree 隔离 / 审批卡片 / Timeline 流式渲染 / 远程 Daemon），让 Tau 像 `pi` 一样成为 Paseo 的一等公民 Provider。
2. **长期目标**：支持与 Claude Code、Codex、Gemini CLI、OpenCode 及其他异构 Agent 之间的**协作与编排**，避免被绑定在单一宿主或私有协议上。

---

## 2. 接入方案对比（参考 `pi` 与 Paseo Provider 机制）

### 2.1 `pi` 的接入方式

`pi` 是 Paseo 的内置核心 Provider 之一。Paseo 后台以子进程拉起 `pi --mode rpc`，通过 `stdin/stdout` 上的 **JSONL RPC 协议**双向收发 prompt、控制指令与流式事件，并读取其 JSONL 会话文件做历史恢复（hydration）。

Paseo（`>= 0.8.0`）已开放原生 **Provider Plugin** 机制（官方文档：[Provider plugins](https://paseo.sh/docs/plugins/providers.md)），外部 Agent 无需修改 Paseo 源码，只需安装本地插件调用 `server.registerProvider(...)` 即可在 UI 与 `paseo run --provider tau` 中原生使用。

### 2.2 三条候选路径对比

| 方案 | 实现方式 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A：Direct Provider Plugin** | Paseo 插件实现 `ProviderRegistration`（`connect` / `send` / `onEvent` / `close`），拉起 `tau --mode rpc`（自定义 JSONL stdio）或直调内核 | 1. 100% 贴合 Tau 内部事件模型（thinking、steering、树状会话、审批）<br>2. 协议极简，MVP 约 200–300 行<br>3. 调试链路短，无协议转换损耗 | 仅服务于 Paseo；后续对接 IDE 或其他 Agent 编排器仍需另建协议 | 备选 |
| **方案 B：标准 ACP + `runAcpProvider`** | Tau 新增标准 **ACP（Agent Client Protocol）** Surface（`src/surfaces/acp.ts`），Paseo 插件仅用十余行调用 `runAcpProvider({ command })` | 1. **一次实现，多端复用**：天然兼容 Paseo、Zed、JetBrains、Neovim 等所有 ACP 客户端<br>2. **面向长期多 Agent 编排**：ACP 可同时作为被调度协议与未来 Tau 调度异构 Agent 的统一总线<br>3. Paseo 插件侧几乎零维护成本 | 1. 协议规范较自定义 JSONL 略重<br>2. Tau 特有交互（如 `/tree`、行中 `steer`）受限于 ACP v1 表达力 | **采纳（最终选型）** |
| **方案 C：伪装 `pi --mode rpc`** | 让 Tau 模拟 `pi` 的私有 RPC 协议并替换 Paseo 中 `pi` 的二进制路径 | 零插件代码 | 强耦合 `pi` 私有协议演进、UI 中失去 Tau 独立身份、维护脆弱 | 否决 |

---

## 3. 协议架构定位与长期演进

在现代 Coding Agent 协议栈中，**ACP** 与 **MCP** 职责正交，且底层传输高度同构（均为 `stdio` 上的 JSON-RPC 2.0）：

```mermaid
graph TB
    subgraph ORCH["编排与客户端层 (Control Plane / Surface)"]
        PASEO["Paseo · 多端 Control Plane"]
        IDE["Zed / JetBrains 等 ACP 客户端"]
        MULTI["未来多 Agent 编排器 / 主控态 Tau"]
    end

    subgraph CORE["Tau Agent Harness"]
        ACP_SURF["ACP Surface · src/surfaces/acp.ts"]
        TAU["TauAgent 内核 · Loop / Context / Skills / 审批"]
        MCP_CLI["MCP Client · 规划特性"]
    end

    subgraph TOOLS["工具与外部环境"]
        LOCAL["内置工具与沙箱 · read / write / edit / bash"]
        MCP_SRV["外部 MCP Servers · 数据源 / SaaS / 工具"]
    end

    PASEO -->|"ACP · JSON-RPC 2.0 over stdio"| ACP_SURF
    IDE -->|"ACP · JSON-RPC 2.0 over stdio"| ACP_SURF
    MULTI -->|"ACP · 异构 Coding Agent 统一调度"| ACP_SURF

    ACP_SURF --> TAU
    TAU --> LOCAL
    TAU --> MCP_CLI
    MCP_CLI -->|"MCP · JSON-RPC 2.0 over stdio/HTTP"| MCP_SRV

    classDef client fill:#e0f2fe,stroke:#0284c7,stroke-width:2px,color:#0c4a6e
    classDef core fill:#dcfce7,stroke:#16a34a,stroke-width:2px,color:#14532d
    classDef tool fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f

    class PASEO,IDE,MULTI client
    class ACP_SURF,TAU,MCP_CLI core
    class LOCAL,MCP_SRV tool
```

### 3.1 与长期多 Agent 协作/编排的关系

- **短期（被编排）**：Tau 实现 **ACP Server**，接受 Paseo 等宿主控制面的会话管理、prompt 下发、中断与审批响应。
- **长期（做编排）**：当需要在开发机/受控环境中进行多 Agent 协作（如主控 Agent 拆解任务，并调度 Claude Code、Codex、Gemini CLI 或子 Tau 实例分工协作）时，只需在 Tau 工具层补充一个薄的 **ACP Client**，即可复用同一套标准协议驱动所有异构 Coding Agent。
  - *(注：跨网络/跨组织的松耦合长任务协作属于 A2A 或消息队列范畴；而在本地与工作区级 Coding Agent 编排中，ACP 是落地最广的事实标准。)*
- **与 MCP 客户端特性的工程共振**：路线图中本就规划了手写极简 `stdio` JSON-RPC 2.0 MCP 客户端；ACP 的 `session/new` 也原生支持由宿主下发 `mcpServers`，MCP 特性落地后可直接承接 Paseo `agent.open.before` 注入的 MCP 服务，形成“**向上 ACP、向下 MCP**”的完整协议闭环。

---

## 4. Tau 现状契合度与关键设计边界

### 4.1 现有架构可直接复用的能力

按照 [architecture.md](../architecture.md) 的单向分层约束，Tau 内核与 ACP 协议天然契合：

1. **流式事件驱动**：`TauAgent.run(prompt, signal)` 已是 `AsyncGenerator<AgentEvent>`（含 `text_delta`、`thinking_delta`、`tool_call`、`tool_result`、`turn_end`），可直接映射为 ACP 的流式 `session/update` 通知。
2. **中断协议自洽**：`agent.abort()` 已处理中断时未完成 `tool_use` 的合成 `tool_result(isError: true)` 补齐，可直接承接 ACP `session/cancel`。
3. **JSONL 树状持久化**：`JsonlSessionStore` 已支持按会话追加存储，为后续 ACP `session/load` 历史回放（hydration）打好基础。
4. **审批回调解耦**：`ExtensionRegistry` 已将危险命令审批从终端 `readline` 解耦为回调接口，可直接桥接到 ACP `session/request_permission`。

### 4.2 必须守住的设计边界

1. **工具执行权归属：坚持 Agent 自执行**
   - ACP 允许 Agent 将文件读写与终端委托给客户端，也允许由 Agent 自行执行并上报状态。
   - Tau 坚持**由自身 `src/tools/` 与后续 `CommandExecutor` 轻量沙箱执行工具**，仅通过 `session/update` 汇报 `tool_call` 进度、通过 `session/request_permission` 将高危操作审批交给客户端（Paseo 弹出审批卡片），避免破坏内核封装。
2. **ACP 最大公约数与 Tau 特色能力的取舍**
   - Tau 特有的 `/tree` 会话分支切换与运行中不打断工具链的 `steer` 实时插队，在标准 ACP v1 中暂无原生等价语义。
   - MVP 阶段先用标准 `session/cancel` + 新 `session/prompt` 覆盖打断重发，特色能力保留在 CLI；后续按需通过 ACP `_meta` 扩展或 Paseo `runAcpProvider` 窄 transformer 增量增强。
3. **`stdio` 通道纯净性约束**
   - ACP 模式下 `stdout` 专供 JSON-RPC 2.0 消息帧使用，**严禁向 `stdout` 打印启动 Banner、`console.log` 或调试文本**；所有诊断日志必须输出到 `stderr`。

---

## 5. MVP 落地规划

### 5.1 为什么优先做 ACP MVP

趁当前核心接口最简洁、模块耦合最低时先打通 Tau ↔ Paseo 的最小闭环，随后在开发 **Skills / 项目记忆、MCP、检索与子 Agent、轻量沙箱、可观测与 Evals** 等特性时，都可以直接在 Paseo UI 中使用 Tau 进行日常开发与自测（dogfooding），获得即时真实反馈。

### 5.2 模块拆分与实现选型

严格遵循 [architecture.md](../architecture.md) 单向依赖约束，不污染 `src/core/`：

- **Tau 仓库内新增 Surface**：`src/surfaces/acp.ts`（与 `cli.ts`、`server.ts` 并列的 Composition Root），提供 `tau --acp` / `pnpm acp` 启动入口。
  - **协议库选型**：对外互操作协议优先评估并引入官方轻量的 `@agentclientprotocol/sdk`（或严格对齐其 JSON-RPC schema），降低与 Paseo `runAcpProvider` 联调时的协议版本与字段差异风险。
- **独立轻量 Paseo 插件**：新建极简 Paseo Provider 插件（如 `paseo-provider-tau`），通过 `@getpaseo/plugin/server/acp` 的 `runAcpProvider({ command: [...] })` 注册 Tau。

### 5.3 MVP 协议范围与二期演进

| 阶段 | 范围 | 对应 Tau 能力映射 |
| :--- | :--- | :--- |
| **MVP（本阶段）** | `initialize` | 协商协议版本与 `agentCapabilities` |
| **MVP（本阶段）** | `session/new` | 接收 `cwd`（Paseo worktree 路径）等参数，按会话初始化 `TauAgent` + `JsonlSessionStore` 并返回 `sessionId` |
| **MVP（本阶段）** | `session/prompt` + `session/update` | 驱动 `agent.run()`，流式推送 `agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update` |
| **MVP（本阶段）** | `session/cancel` | 触发 `agent.abort()`，安全中止当前轮次并保持消息协议自洽 |
| **MVP（本阶段）** | `session/request_permission` | 直接承接 [安全底线](./261204-safety-guardrails.md) 的统一 `ApprovalHandler` 回调，在 Paseo 原生弹出审批卡片（L3 物理删除等红线仍由内核硬拒绝） |
| **二期增量** | `session/load` | 基于 `JsonlSessionStore` 恢复既有会话并向客户端回放历史 `session/update` |
| **随 Skills / MCP 特性接通** | `appendSystemPrompt` / `mcpServers` | 承接 Paseo 注入的系统指令、Skills 发现与 MCP 工具桥接 |

### 5.4 实现清单

- [x] 在 Tau 中新增 `src/surfaces/acp.ts` 及 `pnpm acp` 入口（保证 `stdout` 仅输出 JSON-RPC 2.0 帧，日志统一走 `stderr`，且支持回退加载 Tau 仓库 `.env`）
- [x] 实现 ACP 核心闭环：`initialize`、`authenticate`、`session/new`、`session/prompt` + 流式 `session/update`（thinking / text / tool_call / tool_call_update）、`session/cancel`（映射到 `agent.abort()` 并返回 `stopReason: "cancelled"`）
- [x] 将 [安全底线](./261204-safety-guardrails.md) 与 [会话授权](./261204-approval-ux-session-grants.md) 的统一 `ApprovalHandler` 桥接到 ACP `session/request_permission`（`allow_once` / `allow_always` / `reject_once`，L3 红线仍由内核硬拒绝）
- [x] 在 `integrations/paseo-provider-tau/` 编写 Paseo Provider 插件（基于 `@getpaseo/plugin@0.19.1` 的 `runAcpProvider`），通过 `tsc --noEmit`、真实 Paseo `session.opened` 握手，并已安装到本机 Paseo `0.19.1` 达到 `STATUS: running` / `Status: Ready`
- [x] 编写单元测试 `tests/acp.test.ts` 覆盖 ACP 协议交互、权限审批（含 `allow_always` 与 L3 硬禁）与 `session/cancel` 异常中止场景
- [x] （后续增量，已分别于 `v0.2.0` `d402e8f` 与 `v0.3.0` [261209-cli-acp-remote-mcp.md](./261209-cli-acp-remote-mcp.md) 落地）支持 `session/load` 历史会话回放，承接 `appendSystemPrompt` / `mcpServers`（含 Remote HTTP/SSE）、`set_mode`、`set_model`、`available_commands_update` 与图片多模态透传

---

## 6. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **接入 Paseo 的技术路径** | 方案 A：自定义 JSONL RPC Direct Plugin；方案 B：标准 ACP + `runAcpProvider`；方案 C：伪装 `pi --mode rpc` | **采纳方案 B（详见 §2.2）** | 一次实现同时兼容 Paseo、Zed、JetBrains、Orca 等所有 ACP 客户端，且 Paseo 插件侧仅需极简封装，不锁定单一宿主 |
| **ACP 协议栈实现：零重型依赖自研 vs. 官方 SDK** | 引入 `@agentclientprotocol/sdk` vs. 直接基于 Node `stdio` 手写轻量 JSON-RPC 2.0 `AcpStdioServer` | **采纳自研轻量 `AcpStdioServer`（零新增运行时依赖，严格对齐 ACP v1 schema）** | 与后续手写 stdio MCP 共享同构的 NDJSON JSON-RPC 2.0 范式，完全白盒可控且规避额外传递依赖；该选型在 `v0.3.0` ACP 二期继续沿用 |
| **工具执行权归属** | 委托宿主客户端（Paseo）执行文件读写与终端 vs. 由 Tau 自身工具与沙箱执行 | **坚持 Tau 自执行，仅通过 `session/update` 汇报进度、通过 `session/request_permission` 委派人工审批** | 完整保留 Tau 的 `PathGuard`、写前自动快照、L3 物理删除硬禁与 Seatbelt/Docker 沙箱不变量，避免不同宿主实现差异击穿安全底线 |
| **Paseo 插件启动定位方式** | 硬编码本机仓库绝对路径 vs. 基于 `import.meta.url` 自动推导仓库根路径 + 环境变量覆写 | **开源清理（`e3739dd`）改为自动推导 `DEFAULT_TAU_ROOT` 并支持 `TAU_ACP_BIN` / `TAU_ROOT`；`v0.3.0`（`d230d6a`）进一步升级为优先调用打包后的 `dist-bin/tau.mjs acp` 再回退本地 `tsx` / 全局 `tau`** | 彻底消除公开仓库中的本机绝对路径泄露，并减少 `tsx` 冷启动开销，保证跨机器开箱即用 |

### 落地模块与工程坑点
- **核心模块**（MVP `4dbb1f0` → 开源路径清理 `e3739dd` → `v0.3.0` Monorepo & ACP v2 `1ac9269` / `d230d6a`）：
  - `@tau/cli`：[packages/cli/src/surfaces/acp.ts](../../packages/cli/src/surfaces/acp.ts)（原 `src/surfaces/acp.ts`）
  - Paseo 插件：[integrations/paseo-provider-tau/server/provider.ts](../../integrations/paseo-provider-tau/server/provider.ts)、[integrations/paseo-provider-tau/index.server.ts](../../integrations/paseo-provider-tau/index.server.ts)、[integrations/paseo-provider-tau/paseo-plugin.json](../../integrations/paseo-provider-tau/paseo-plugin.json)
- **关键坑点与演进校准**：
  - **`stdout` 纯净性红线**：ACP `stdio` 通道下 `stdout` 专供 JSON-RPC 2.0 帧使用，任何 Banner、调试日志与告警必须强制输出到 `stderr`；
  - **跨工作区 `.env` 加载**：Paseo 启动子进程时传入的 `cwd` 通常是用户目标项目或独立 Git Worktree（不含 Tau 自身的 `.env`），`acp.ts` 需支持回退加载 Tau 仓库根目录的 `.env`；
  - **权限双向映射与取消语义**：`session/request_permission` 的 `allow_always` 直接写入当前会话的 `SessionGrantStore`（L3 硬禁仍不触发弹窗）；`session/cancel` 映射到 `agent.abort()` 并返回 `stopReason: "cancelled"`，依赖内核自动补齐合成 `tool_result` 保持下轮协议自洽；
  - **单测锚点**：[packages/cli/tests/acp.test.ts](../../packages/cli/tests/acp.test.ts)。

---

## 7. 对既有路线图的影响

- **[Electron 桌面端评估 RFP](./261203-electron-desktop-surface.md)**：保持 `Deferred`，在接入 Paseo 后短期与中期内基本消除自研桌面端的必要性。
- **[roadmap.md](../roadmap.md)**：作为优先推进特性落地；后续“多会话控制面与轻量沙箱”特性届时可更聚焦于 `CommandExecutor` 沙箱与通用异步审批能力，减少在自研 Web 多会话前端上的重复投入。
