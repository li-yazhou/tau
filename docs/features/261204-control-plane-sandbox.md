# 特性设计：多会话控制面、异步审批与 Docker 沙箱扩展

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L5（Docker 沙箱扩展）+ L6（多会话控制面与 Web/SSE HITL） |
| **预计增量** | ~400 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261204-safety-guardrails.md](./261204-safety-guardrails.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [v0.2.0 实机验收](../notes/261205-v0.2.0-feature-verification.md) · [261209-lightweight-webui.md](./261209-lightweight-webui.md) · [Electron 桌面端评估](./261203-electron-desktop-surface.md) |

---

## 1. 目标

1. 在 [安全底线与纵深防御](./261204-safety-guardrails.md) 已落地的 `CommandExecutor` / `LocalExecutor` / `SeatbeltExecutor` 基础上，扩展跨平台的轻量级 **`DockerExecutor`**（配置即可切换，不做重型虚拟化）；
2. 将 `server.ts` 升级为生产级多会话 **Headless Control Plane**，实现完整的 **Web/SSE 异步审批挂起与恢复（Human-in-the-Loop）**，接入统一 `ApprovalHandler`。

> 注：在已通过 [ACP 接入 Paseo](./261204-paseo-acp-integration.md) 的前提下，本特性实施时可按需精简自研 Web 前端投入，重点聚焦于 `DockerExecutor` 与通用多会话控制面。

---

## 2. 新增与升级模块

```plaintext
src/
├── tools/
│   └── executor.ts              # CommandExecutor 接口 + LocalExecutor / DockerExecutor / SeatbeltExecutor
└── surfaces/
    ├── approval-coordinator.ts  # 管理 pendingApprovals Deferred 映射、超时自动拒绝与 Abort 清理
    ├── session-manager.ts       # 按 sessionId 管理独立的 TauAgent + JSONL 存储实例
    └── server.ts                # 升级多会话 REST + SSE 控制面与交互式 Web 控制台
```

---

## 3. 协议与接口设计

```typescript
// src/tools/executor.ts
export interface ExecRequest {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onProgress?: (chunk: string) => void;
}

export interface ExecResponse {
  readonly output: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly truncated: boolean;
}

export interface CommandExecutor {
  readonly name: string;
  exec(req: ExecRequest): Promise<ExecResponse>;
}
```

扩展 `AgentEvent`（`src/core/types.ts`）：

```typescript
| { type: "approval_required"; approvalId: string; toolName: string; command: string; reason: string }
| { type: "approval_resolved"; approvalId: string; approved: boolean }
```

新增服务端点：
- `GET  /sessions` / `POST /sessions` — 列举与创建会话
- `GET  /sessions/:id/tree` — 获取会话完整树状节点与当前 `leafId`
- `POST /sessions/:id/checkout` (`{ entryId }`) — 切换分支
- `POST /sessions/:id/compact` — 触发上下文压缩
- `POST /sessions/:id/run` (`{ prompt }`) — SSE 推送全量 `AgentEvent`（含 `approval_required`）
- `POST /sessions/:id/approve` (`{ approvalId, approved }`) — 唤醒挂起的审批钩子
- `POST /sessions/:id/steer` (`{ text }`) / `POST /sessions/:id/abort` — 中途纠偏与中断

---

## 4. 关键工程细节

- **轻量可插拔沙箱（通过环境变量 `TAU_SANDBOX=none|docker|seatbelt` 切换）**：
  - `LocalExecutor`：复用现有 `detached: true` + 进程组级联清理；
  - `DockerExecutor`：通过 `docker run --rm --network=none --memory=512m -v <cwd>:/workspace -w /workspace <image> bash -c <cmd>` 隔离文件系统与网络，超时或 Abort 清理容器；
  - `SeatbeltExecutor`（macOS）：调用系统自带 `sandbox-exec` 限制仅允许读写当前 `cwd` 与 `/tmp`、默认禁外网。
- **异步审批防泄漏**：`ApprovalCoordinator` 创建带超时的 Deferred Promise（默认 60s），若超时或 SSE 客户端断开触发 `AbortSignal`，自动按“拒绝”结算并删除 Map 项。
- **前端调试台升级**：内置 HTML 页面增加会话切换器、分支树侧栏、实时审批确认栏（Allow / Deny 按钮）与 Steering 输入框。

---

## 5. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **跨平台沙箱实现与降级策略** | 引入重型 MicroVM / 容器编排 vs. 在 `CommandExecutor` 下新增轻量 `DockerExecutor`；未装 Docker 时静默回退本地 vs. 显式拒绝 | **轻量 `DockerExecutor`（`--rm --init --cap-drop=ALL --security-opt=no-new-privileges --network=none --memory 512m --cpus 1 --pids-limit 128`），显式 `TAU_SANDBOX=docker` 绝不静默降级** | 遵循 Non-Goals 不自研重型隔离内核；Fail-Closed 要求用户显式声明 Docker 沙箱时若环境缺失必须明确失败，严禁静默裸跑 |
| **Web/SSE 异步审批机制** | 长轮询查审批表 vs. 基于 `ApprovalCoordinator` 的 Deferred Promise 挂起队列 + SSE 推送 `approval_required` / `/approve` 唤醒 | **采纳 `ApprovalCoordinator`（默认超时 60s 自动拒绝 + `AbortSignal` 防泄漏清理），复用统一 `ApprovalHandler` 契约** | `TauAgent` 内核完全无感知底层是 CLI `readline`、ACP RPC 还是 HTTP 异步审批；该模式也在 `v0.3.0` 被 `AskUserCoordinator` 对称复用 |
| **多会话隔离与路径安全** | 共享单 `JsonlSessionStore` 切分支 vs. `SessionManager` 按 `sessionId` 独立持有 `TauAgent` + `.tau/sessions/<id>.jsonl` + `ApprovalCoordinator` | **按会话彻底隔离，并以严格白名单正则 `/^[A-Za-z0-9_-]{1,64}$/` 校验 `sessionId` 拒绝路径穿越，历史会话按需懒加载** | 隔离各会话的 `SessionGrantStore`、消息树与审批队列，防止跨会话越权或内存无界增长 |
| **控制面抽象分层** | 将多会话与审批逻辑直接写死在 HTTP `server.ts` 路由中 vs. 抽离 `SessionManager` 与 `ApprovalCoordinator` | **抽离为独立可编程组件（在 `v0.3.0` Monorepo 迁移中正式归入 `@tau/agent` SDK 层）** | 让多会话编排与 HITL 审批可脱离 HTTP 独立单测与复用，后续 `v0.3.0` 用 Hono 重构 HTTP 层时零伤筋动骨 |
| **前端控制台投入边界** | 在 `v0.2.0` 立即引入独立前端工程 vs. 零依赖内嵌轻调试 HTML | **在 `v0.2.0` 先用内嵌轻控制台完成控制面闭环验收，待 `v0.3.0` 架构稳定后再独立演进 `@tau/web`** | 彼时刚接通 Paseo ACP，避免过早陷入前端工程构建与双端维护债，先打牢控制面协议契约 |

### 落地模块与工程坑点
- **核心模块**（初版 `838118b` → 实机修复 `ac8a548`；当前 Monorepo 路径）：
  - `@tau/core`：[packages/core/src/core/types.ts](../../packages/core/src/core/types.ts)（`approval_required` / `approval_resolved` 事件）
  - `@tau/agent`：[packages/agent/src/tools/executor.ts](../../packages/agent/src/tools/executor.ts)（`DockerExecutor`）、[packages/agent/src/approval-coordinator.ts](../../packages/agent/src/approval-coordinator.ts)、[packages/agent/src/session-manager.ts](../../packages/agent/src/session-manager.ts)
  - `@tau/cli`：[packages/cli/src/surfaces/server.ts](../../packages/cli/src/surfaces/server.ts)
- **关键坑点与演进校准**：
  - **SSE 审批挂起中途断连防锁死**：客户端在等待人工审批期间强行断开连接时，必须由服务端监听 `res.on("close")` 触发 `AbortSignal`，级联清理 `pendingApprovals` 并释放会话运行锁，否则该会话将永久返回 `409`；
  - **Docker 容器中断残留清理**：`AbortSignal` 或超时触发时不仅要终止本地 `docker run` 子进程，还需同步执行 `docker rm -f <container>` 避免后台容器孤儿泄漏（已通过 fake `docker` 二进制实测验证 `82ms` 内清理）；
  - **Web 控制台切会话/刷新/Checkout 不回放历史消息**（`ac8a548`，见 [v0.2.0 实机验收 §5.2](../notes/261205-v0.2.0-feature-verification.md)）：初版前端在切会话、刷新或 `checkout` 时仅清空右侧日志区未拉取历史；补齐 `hydrateSessionMessages()` 回放当前分支消息与挂起审批条；
  - **后续演进校准**：`v0.3.0` 在 [261209-lightweight-webui.md](./261209-lightweight-webui.md) 中基于 Hono + Snapshot-First 持久 SSE（`GET /sessions/:id/events`）重构 `server.ts`，新增异步 `run { async: true }`（刷新不中断后台 Agent）并将审批超时放宽至 300s，同时以独立 `@tau/web` SPA 替代内嵌 HTML；
  - **单测锚点**：[packages/cli/tests/sandbox-server.test.ts](../../packages/cli/tests/sandbox-server.test.ts)。

---

## 6. 实现清单

- [x] 在 `src/tools/executor.ts` 扩展 `DockerExecutor`、`buildDockerRunArgs`、`probeDockerAvailable` 与 `TAU_SANDBOX=docker` 模式（`--cap-drop=ALL`、`--security-opt=no-new-privileges`、`--network=none`、内存/CPU/PID 限额与超时/Abort 自动 `docker rm -f`）
- [x] 在 `src/core/types.ts` 扩展 `approval_required` / `approval_resolved` 事件，实现 `src/surfaces/approval-coordinator.ts`（Deferred Promise 挂起、60s 超时自动拒绝与 `AbortSignal` 防泄漏清理）
- [x] 实现 `src/surfaces/session-manager.ts`（多会话严格隔离、ID 合法性校验与 `.tau/sessions/<id>.jsonl` 懒加载持久化）
- [x] 升级 `src/surfaces/server.ts`（导出 `createTauRequestHandler` + `createTauServer`，暴露多会话 + 分支树 + Checkout/Compact + SSE 异步审批 API 及新版交互式 Web 控制台，同时向下兼容单 Agent 模式）
- [x] 编写测试 `tests/sandbox-server.test.ts`（覆盖 Docker 参数构建与 Abort 清理、审批防泄漏、多会话隔离、分支回退/压缩与完整 SSE 审批挂起 → `/approve` 恢复闭环；全库 67/67 全绿）
