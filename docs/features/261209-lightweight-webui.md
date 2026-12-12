# 特性设计：轻量自建 WebUI 与 Snapshot-First 控制面

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Done`（已完成并验收） |
| **对应知识层** | L6（全栈 Control Plane + 轻量 WebUI） |
| **预计增量** | 后端控制面（`@tau/cli`）~250 行 + 前端（`@tau/web`）~600–800 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261209-monorepo-workspace.md](./261209-monorepo-workspace.md) · [261204-control-plane-sandbox.md](./261204-control-plane-sandbox.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [261204-observability-evals.md](./261204-observability-evals.md) |

---

## 1. 背景、定位与边界

### 1.1 为什么自建简易 WebUI
- **打通并吃透完整 Agent 全栈链路**：亲手串联「浏览器交互状态机 ↔ HTTP/SSE 控制面 ↔ `SessionManager` / `ApprovalCoordinator` ↔ `TauAgent` 内核」，掌握流式渲染、异步审批（HITL）、双队列纠偏（Steering / Follow-up）、断线恢复与白盒观测的端到端工程实践。
- **补齐 CLI 与通用 ACP 客户端看不到的白盒能力**：直观展示 Tau 独有的**树状会话分支（`/tree` & `/checkout`）**、**Compaction 分界节点**、**TTFT / Token / Cache 命中率 Trace** 与 **带 Diff 的异步审批卡片**。

### 1.2 Surface 明确分工（严守轻量化红线）
- **日常桌面 / 远程 / 手机 / 多 Worktree 工作台**：通过标准 **ACP Surface** 接入 **Paseo / Orca** 等专业宿主，不重复造重型工作台。
- **终端高频开发与脚本**：使用本地 **CLI**（`src/surfaces/cli.ts`）。
- **自建 WebUI（本特性）**：严格控制在 **~600–800 行核心前端代码**，仅作为轻巧的本地调试台与全栈参考实现。

> **明确不做（防膨胀边界）**：不做多窗格分屏、不做微信/飞书等 IM 渠道配对、不做 i18n 多语言系统、不做复杂手势弹簧分页、不做 Electron 桌面打包与内嵌伪终端。

---

## 2. 技术选型与架构设计

### 2.1 依赖策略升级
从本特性起，Tau 遵循 **“核心自研可控，外围善用聚焦依赖”**：
- `src/core/`、`src/security/`、`src/session/` 继续保持零框架、纯自研、强类型契约；
- 控制面网关与轻量前端选用成熟小巧的生态依赖，避免在路由拼接、流式 Markdown 防抖与 Diff 计算上重复造轮子：
  - **后端控制面与 Diff**：`hono` + `@hono/node-server`（`@tau/cli`）、`diff`（`@tau/core` 统一生成精简 unified diff，CLI / ACP / WebUI 共享）
  - **前端工程（独立 `packages/web` 包）**：`vite` + `react` + `typescript` + `tailwindcss`（Light-first 浅色极简风，中文为主、技术术语保留英文）
  - **前端聚焦组件库**：`streamdown` + `remark-gfm` + `remark-cjk-friendly`（流式 Markdown 防闪烁与中文标点加粗修复）、`lucide-react`（图标）；前端轻量着色渲染后端下发的 unified diff，无需额外引入前端 diff 库

### 2.2 传输方式决策：方案 A（REST + Snapshot-First 持久 SSE）
对比「REST + 持久 SSE」与「WebSocket 全双工多路复用」，本特性采用 **方案 A**：
1. **契合 Agent 流量特征**：用户低频发指令（POST）、模型高频流式吐事件（SSE），HTTP 状态码天然表达指令成败，无需手写 WebSocket 心跳、重连退避与 `requestId` 关联表。
2. **吸收 Snapshot-First + Delta 同步范式**：
   - 客户端订阅 `GET /sessions/:id/events` 时，**首帧立即下发完整 `snapshot`**（消息列表、会话树、挂起审批、运行状态、Trace 统计），后续只推增量事件；
   - 断线重连、页面刷新或切换会话时，先保持旧视图不闪烁清空，收到新 `snapshot` 后原子替换，彻底消除“先拉 REST 再连流”的时间窗竞态与挂起审批丢失问题。
3. **平滑兼容现有架构**：复用并升级现有 [server.ts](../../packages/cli/src/surfaces/server.ts)、[session-manager.ts](../../packages/agent/src/session-manager.ts) 与 [approval-coordinator.ts](../../packages/agent/src/approval-coordinator.ts)，同时保持已有 `packages/cli/tests/sandbox-server.test.ts` 全绿兼容。

### 2.3 整体链路拓扑

```mermaid
flowchart LR
  subgraph Client["web/ 轻量 SPA (Vite + React + Tailwind)"]
    Sidebar["左侧栏: 会话列表 + 树状分支"]
    Chat["主区: 流式对话 + Diff 审批 + 双队列输入"]
    Drawer["顶部状态条 + Trace 观测抽屉"]
  end

  subgraph ControlPlane["src/surfaces/ (Hono Control Plane)"]
    Routes["REST 指令端点 (run/steer/abort/approve/checkout/compact)"]
    EventBus["SessionEventBus (Snapshot-First 持久 SSE)"]
    Static["静态托管 web/dist"]
  end

  subgraph Runtime["SessionManager & Core"]
    SM["SessionManager (多会话隔离)"]
    AC["ApprovalCoordinator (HITL 挂起/超时)"]
    Agent["TauAgent + JsonlSessionStore + SessionTracer"]
  end

  Sidebar --> Routes
  Chat --> Routes
  Routes --> SM
  EventBus --> Chat
  EventBus --> Sidebar
  EventBus --> Drawer
  SM --> Agent
  SM --> AC
  Agent --> EventBus
  AC --> EventBus

  classDef ui fill:#e8f4fd,stroke:#3b82f6,color:#1e293b
  classDef gw fill:#fef3c7,stroke:#d97706,color:#1e293b
  classDef core fill:#dcfce7,stroke:#16a34a,color:#1e293b
  class Sidebar,Chat,Drawer ui
  class Routes,EventBus,Static gw
  class SM,AC,Agent core
```

### 2.4 Snapshot-First 订阅与异步审批时序

```mermaid
sequenceDiagram
  participant UI as WebUI
  participant GW as Hono Server
  participant Bus as SessionEventBus
  participant Engine as TauAgent
  participant Approver as ApprovalCoordinator

  UI->>GW: GET /sessions/:id/events (SSE)
  GW->>Bus: subscribe(sessionId)
  Bus-->>UI: event: snapshot (messages + tree + pendingApprovals + stats)

  UI->>GW: POST /sessions/:id/run { prompt, async: true }
  GW-->>UI: 202 Accepted { sessionId, running: true }
  GW->>Engine: agent.run(prompt)
  Engine-->>Bus: llm_event / tool_start / tool_progress
  Bus-->>UI: event: delta (流式增量推送)

  Engine->>Approver: requestApproval(req, signal)
  Approver-->>Bus: approval_required (含 command / targetPath / diff)
  Bus-->>UI: event: approval_required (弹出 Diff 审批卡)

  UI->>GW: POST /sessions/:id/approve { approvalId, outcome }
  GW->>Approver: resolve(approvalId, outcome)
  Approver-->>Bus: approval_resolved
  Bus-->>UI: event: approval_resolved (卡片自动消隐)
  Approver-->>Engine: 返回审批结论，继续执行

  Engine-->>Bus: turn_end + session_updated (最新 tree / stats)
  Bus-->>UI: event: session_updated
```

---

## 3. 模块结构规划

```plaintext
packages/
├── agent/src/
│   └── session-manager.ts       # 为每个 ManagedSession 挂接 SessionTracer 统计与统一事件转发（含 ApprovalCoordinator）
├── cli/src/surfaces/
│   ├── event-bus.ts             # 按 sessionId 广播实时事件的轻量 EventBus，支持快照装配与多订阅者扇出
│   └── server.ts                # 基于 Hono 重构 REST + Snapshot-First SSE 控制面，并静态托管 packages/web/dist
└── web/                         # @tau/web：独立轻量前端包（纯浏览器环境，共享 @tau/core 契约类型）
    ├── package.json
    ├── vite.config.ts           # 开发期代理 /sessions、/health 至 127.0.0.1:3030；构建产物输出至 packages/web/dist
    ├── tsconfig.json
    ├── index.html
    └── src/
        ├── main.tsx
        ├── index.css
        ├── api/
        │   ├── types.ts         # 与后端对齐的 Snapshot / Delta / Tree / Trace 契约类型
        │   └── client.ts        # REST 调用封装 + Snapshot-First EventSource/SSE 订阅与自动重连 Hook
        ├── components/
        │   ├── Sidebar.tsx      # 多会话创建/切换 + 树状分支图（点击 checkout）+ Compact 按钮
        │   ├── MessageList.tsx  # streamdown 流式 Markdown + 可折叠 Working/Worked for 活动条 + Compaction 分界卡
        │   ├── ApprovalCard.tsx # 实时挂起审批卡（内嵌 unified diff 视图 + 允许一次 / 本会话允许 / 拒绝）
        │   ├── Composer.tsx     # 空闲直发；运行中支持 Follow-up / Steering 纠偏与 Abort 中断
        │   └── TraceDrawer.tsx  # 顶部状态条 + 可折叠观测抽屉（TTFT / Token / Cache 命中率 / 工具耗时分布 / 运行元信息）
        └── App.tsx              # 轻量顶层状态组合（无重型状态管理库）
```

---

## 4. 协议与接口设计

### 4.1 快照与流式事件契约

```typescript
export interface SessionSnapshot {
  readonly sessionId: string;
  readonly running: boolean;
  readonly leafId: string | null;
  readonly model: string;
  readonly provider: string;
  readonly messages: readonly Message[];
  readonly tree: readonly SessionTreeNode[];
  readonly pendingApprovals: readonly PendingApprovalSnapshot[];
  readonly stats: SessionStatsSummary;
}

export type SessionSseEnvelope =
  | { readonly type: "snapshot"; readonly data: SessionSnapshot }
  | { readonly type: "agent_event"; readonly event: AgentEvent }
  | { readonly type: "session_updated"; readonly data: Pick<SessionSnapshot, "running" | "leafId" | "tree" | "stats"> }
  | { readonly type: "error"; readonly message: string };
```

### 4.2 服务端点清单

| 端点 | 方法 | 作用 | 备注 |
| :--- | :--- | :--- | :--- |
| `/health` | `GET` | 服务健康与运行时元信息（模型、版本、工作区） | 保留向下兼容 |
| `/sessions` | `GET` / `POST` | 列举与创建多会话 | 保留向下兼容 |
| `/sessions/:id/events` | `GET` | **新增**：Snapshot-First 持久 SSE 事件流 | 首帧 `snapshot`，后续增量帧 + 心跳注释防断连 |
| `/sessions/:id/run` | `POST` | 触发模型执行 | 支持 `{ prompt, async: true }` 立刻返回 `202` 由持久流推送；保留默认同步 SSE 行为兼容旧测试 |
| `/sessions/:id/steer` | `POST` | 运行中注入 Steering 纠偏 | 保留向下兼容 |
| `/sessions/:id/followup` | `POST` | **新增**：运行中注入 Follow-up 排队指令 | 对接 `TauAgent.followUp()` |
| `/sessions/:id/abort` | `POST` | 中断当前运行轮次 | 保留向下兼容 |
| `/sessions/:id/approve` | `POST` | 审批响应（`allow_once` / `allow_session` / `deny`） | 保留向下兼容 |
| `/sessions/:id/messages` | `GET` | 拉取当前分支消息与挂起审批 | 保留向下兼容 |
| `/sessions/:id/tree` | `GET` | 拉取会话分支树 | 保留向下兼容 |
| `/sessions/:id/checkout` | `POST` | 无损切换分支并广播 `session_updated` | 保留向下兼容 |
| `/sessions/:id/compact` | `POST` | 触发摘要压缩并广播 `session_updated` | 保留向下兼容 |
| `/sessions/:id/stats` | `GET` | **新增**：读取当前会话 `SessionTracer` 汇总指标 | 含 TTFT、Token、Cache 命中率与工具分布 |
| `/sessions/:id/grants` | `GET` / `DELETE` | **新增**：查看与撤销当前会话 `SessionGrantStore` 授权 | 支持 `DELETE /sessions/:id/grants/:key` 撤销单条授权 |
| `/*` | `GET` | 静态托管 `packages/web/dist`（SPA fallback）；未构建时返回极简引导页（移除旧 330 行内嵌 HTML） | 单端口开箱即用 |

### 4.3 审批 Diff 预览与运行期体验约定
- **统一后端 Unified Diff**：在 `@tau/core` 的 `ApprovalRequest` 与 `approval_required` 事件中新增可选字段 `diff?: string`。`DefaultSecurityPolicy` 对 `write`（覆写时读取旧文件，单侧上限 64KB）和 `edit` 统一调用 `diff` 库生成精简 unified diff；前端仅需轻量着色渲染（`+`/`-`/`@@`），CLI / ACP 同样可直接复用。
- **刷新不杀后台 Agent**：异步模式（`POST /sessions/:id/run { async: true }` + `GET /sessions/:id/events`）下，浏览器断开或刷新 SSE **不会** abort 正在运行的 Agent，重连后首帧 `snapshot` 无缝接续进度与挂起审批；仅用户显式调用 `POST /abort` 时中断（旧同步 `POST /run` 保持断连即 abort 兼容）。
- **WebUI 审批超时**：`pnpm serve` 启动的控制面默认审批超时放宽至 **300 秒（5 分钟）**，审批卡片展示实时倒计时；单测仍支持自定义短超时。
- **视觉与语言**：采用 **浅色系（Light-first）** 克制极简开发者风格，文案以中文为主、技术术语（`Steering` / `Follow-up` / `TTFT` / `Cache` / `Allow once`）保留英文，不做主题切换与 i18n。

---

## 5. 前端交互与体验细节（克制高质）

1. **流式活动折叠条（`Working for / Worked for`）**：
   - 运行中展示实时步骤与计时器（思考链 + 当前工具进度）；
   - 轮次结束后默认折叠为单行摘要（如 `Worked for 4.2s · 3 tool calls`），点击可展开完整思考与工具入参/出参。
2. **双队列输入体验（Composer）**：
   - 空闲态：`Enter` 发送，`Shift+Enter` 换行；
   - 运行态：保留输入框可用，允许用户一键选择 **Steering（立即插队纠偏）** 或 **Follow-up（本轮结束顺延执行）**，并置顶 **Abort** 中止按钮。
3. **树状分支可视化（Sidebar）**：
   - 展示 `JsonlSessionStore` 树节点缩进、当前 `leafId` 高亮与 `compaction` 节点标记；点击任意节点即可无损 `/checkout` 分支。
4. **断线无闪烁恢复**：
   - SSE 断开时仅在顶部状态栏提示“重连中”，保留当前对话画面；重连成功收到首帧 `snapshot` 后原子对齐。
5. **开发与启动脚本**（根 `package.json`）：
   - `pnpm web:dev`：启动 Vite HMR（代理至 `127.0.0.1:3030`）；
   - `pnpm web:build`：打包生产产物至 `web/dist`；
   - `pnpm serve`：单端口启动 Hono 控制面并直接托管 `web/dist`。

---

## 6. 关键设计决策与优化复盘

### 6.1 开发前核心取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **前端投入与 Paseo 关系** | 保留 330 行内嵌 HTML / Fork 魔改 Paseo / 独立重型 Web 应用 / 自建轻量 WebUI + ACP 接 Paseo | **自建轻量 WebUI（~600–800 行核心代码）+ 标准 ACP 对接 Paseo/Orca** | 既亲手打通「浏览器 ↔ 控制面 ↔ Agent 内核」全栈并补齐树状分支/Trace 白盒观测，又避免重型前端维护债 |
| **实时传输协议** | 方案 A：REST + Snapshot-First 持久 SSE；方案 B：全双工多路复用 WebSocket | **方案 A（Hono REST + 持久 SSE）** | 贴合低频指令 POST + 高频流式下行特征，HTTP 状态码语义清晰，无需手写 WS 心跳/请求关联表，平滑演进现有 `server.ts` |
| **审批 Diff 计算位置** | 后端 `DefaultSecurityPolicy` 统一计算 vs. 前端拉原始新旧文本自行计算 | **后端统一生成 `ApprovalRequest.diff`（单侧 64 KB 上限）** | CLI / ACP / WebUI 共享同一份精简 Unified Diff，避免前端大文件计算卡顿 |
| **视觉主题与文案** | 深色极简 / 浅色极简 / 跟随系统；英文 / 中文为主 | **Light-first 浅色极简 + 中文为主、技术术语保留英文**（不做主题切换与 i18n） | 满足日常阅读清晰度，同时严格控制 WebUI 复杂度 |
| **旧 330 行内嵌 HTML** | 保留作降级页面 vs. 删除并替换为 15 行构建引导页 | **删除旧内嵌 HTML，保留极简引导页**（同时保持全部旧 REST 与同步 `POST /run` 兼容） | 消除双份前端维护负担，且不破坏既有测试与脚本调用 |
| **刷新断连与审批超时** | 刷新即 abort vs. 后台继续跑；60s vs. 300s 审批超时 | **异步模式下刷新不杀后台 Agent（重连靠 `snapshot` + `LiveActivitySnapshot` 接续）；`pnpm serve` 审批超时放宽至 300s** | 防止误刷新中断长任务或看 Diff 时审批过快超时 |

### 6.2 MVP 实机验收后的 P0–P1 优化落地（commit `ae1916e`）
- **P0 体验与正确性修复**：
  - `turn_start` 时重置 `liveActivity.tools`，修复跨轮次工具状态重复累加问题；
  - 将同一用户轮次下连续多步助手工具调用折叠为单一 `Worked · N tool calls` 活动块，显著提升长对话可读性；
  - `Session Tree` 默认隐藏内部 `tool_result` 节点（支持切换显示），防止误点 checkout 到孤立工具结果节点；
  - 侧边栏增加折叠开关，适配窄屏/分屏调试。
- **P1 实用性增强**：
  - 基于首条用户消息摘要派生可读会话标题与 `updatedAt`；
  - 补齐 `GET/DELETE /sessions/:id/grants` 并在 `TraceDrawer` 展示与撤销会话授权（对齐 CLI `/grants`）；
  - 新增欢迎态快捷提示词、Diff `+N -M` 变更统计与超过 25 行折叠展开、回复一键复制 Markdown、`window.focus` 自动刷新会话列表。
- **P2 明确暂缓**：`packages/web/dist/assets/` 构建产物约 15 MB（主要由 `streamdown` 内置 Shiki 全量语法与 KaTeX 字体造成，均按需懒加载，不影响本地首屏）；待未来若需打包进 npm 发行版时再评估替换为 `react-markdown` + 轻量高亮器。

---

## 7. 验收标准与实现清单

### 验收标准
- 根工程 `./node_modules/.bin/tsc --noEmit`、`./node_modules/.bin/vitest run`（含原有 `tests/sandbox-server.test.ts` 与新增 Snapshot-First 持久流/Follow-up/Stats 单测）全绿；
- `web/` 工程 TypeScript 类型检查与 `vite build` 零报错；
- 实机执行 `pnpm web:build && pnpm serve` 后，在浏览器端完整走通：创建会话 → 流式对话（含 Thinking / Tool 折叠）→ 触发 L1/L2 审批并展示 Diff → 批准恢复 → 运行中 Steering / Abort → 树状分支 Checkout → 查看 Trace 统计 → 刷新页面状态无损恢复。

### 实现清单
- [x] 在 `@tau/cli` 安装 `hono`、`@hono/node-server`，在 `@tau/core` 安装 `diff`，并在 `packages/web` 初始化 `@tau/web` 子包与根 `web:dev` / `web:build` 脚本
- [x] 新增 `packages/cli/src/surfaces/event-bus.ts`（含 `LiveActivitySnapshot` 断线接续），并在 `SessionManager` 接入 `SessionTracer` 与运行时元信息
- [x] 基于 Hono 重构 `packages/cli/src/surfaces/server.ts`，实现 `GET /sessions/:id/events`（Snapshot-First 持久 SSE）、异步 `POST /run`（刷新不杀后台 Agent）、`POST /followup`、`GET /stats` 与 `packages/web/dist` 静态托管（移除旧 330 行内嵌 HTML，保留全部旧 API 兼容）
- [x] 在 `DefaultSecurityPolicy` 与 `ApprovalCoordinator` 统一生成并透传 `write`/`edit` 精简 Unified Diff 及审批 `expiresAt`（服务端默认 300s 超时）
- [x] 搭建轻量浅色系 `packages/web` 工程（Vite + React + TS + Tailwind v4 + `streamdown` + `remark-gfm` + `remark-cjk-friendly` + `lucide-react`），实现 Sidebar、MessageList、ApprovalCard、Composer 与 TraceDrawer
- [x] 补齐服务端与 Diff 单测（Unified Diff 预览、Snapshot 首帧、多订阅者广播、刷新不中断恢复、异步审批消隐、Follow-up、Stats、LLM 错误透传与静态托管回退）并完成浏览器实机验收
- [x] 同步更新 `docs/roadmap.md`、`CHANGELOG.md` `[Unreleased]` 与 `AGENTS.md`
