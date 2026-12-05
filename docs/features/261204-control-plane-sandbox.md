# 特性设计：多会话控制面、异步审批与 Docker 沙箱扩展

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L5（Docker 沙箱扩展）+ L6（多会话控制面与 Web/SSE HITL） |
| **预计增量** | ~400 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261204-safety-guardrails.md](./261204-safety-guardrails.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [Electron 桌面端评估](../rfp/261203-electron-desktop-surface.md) |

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

## 5. 实现清单

- [x] 在 `src/tools/executor.ts` 扩展 `DockerExecutor`、`buildDockerRunArgs`、`probeDockerAvailable` 与 `TAU_SANDBOX=docker` 模式（`--cap-drop=ALL`、`--security-opt=no-new-privileges`、`--network=none`、内存/CPU/PID 限额与超时/Abort 自动 `docker rm -f`）
- [x] 在 `src/core/types.ts` 扩展 `approval_required` / `approval_resolved` 事件，实现 `src/surfaces/approval-coordinator.ts`（Deferred Promise 挂起、60s 超时自动拒绝与 `AbortSignal` 防泄漏清理）
- [x] 实现 `src/surfaces/session-manager.ts`（多会话严格隔离、ID 合法性校验与 `.tau/sessions/<id>.jsonl` 懒加载持久化）
- [x] 升级 `src/surfaces/server.ts`（导出 `createTauRequestHandler` + `createTauServer`，暴露多会话 + 分支树 + Checkout/Compact + SSE 异步审批 API 及新版交互式 Web 控制台，同时向下兼容单 Agent 模式）
- [x] 编写测试 `tests/sandbox-server.test.ts`（覆盖 Docker 参数构建与 Abort 清理、审批防泄漏、多会话隔离、分支回退/压缩与完整 SSE 审批挂起 → `/approve` 恢复闭环；全库 67/67 全绿）
