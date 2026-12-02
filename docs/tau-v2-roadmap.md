# Tau V2 扩展方案（Phase 5 – Phase 9）

> 项目已由学习原型 `nano-pi` 正式定名为 **`tau`（$\tau = 2\pi$，one full turn，寓意从 Pi 起步、面向个人“学习 + 干活”完整闭环的定制化 Agent）**。
>
> 本文承接 [nano-pi-design.md](./nano-pi-design.md)（V1 Phase 1–4 核心闭环），围绕 [ts-agent-learning-guide.md](./ts-agent-learning-guide.md) 的 6 层 TS Agent 知识体系，按 **B → C → D → E → F** 顺序规划 5 个增量阶段，并融合高性价比实战能力（项目记忆、只读代码检索与输出外部化、重试与死循环熔断、轻量可插拔沙箱）。
>
> 原则延续：**零重型框架依赖、单向分层、强类型契约、每阶段均带单元测试与实机验证路径**。

---

## 总览路线图

| 阶段 | 主题 | 对应知识层 | 核心交付物 | 预计增量 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 5 (B)** | 动态插件加载 + Skills 渐进披露 + 项目记忆 | L4 + L5 | `extensions/loader.ts`、`skills/`、`tools/skill.ts`、`session/memory.ts` | ~380 行 |
| **Phase 6 (C)** | 手写极简 MCP 客户端（stdio） | L5 生态协议 | `mcp/types.ts`、`mcp/stdio-client.ts`、`mcp/bridge.ts` | ~350 行 |
| **Phase 7 (D)** | 只读检索/输出外部化 + 韧性护栏 + 子 Agent 与并发 | L2 + L3 + L4 | `tools/glob.ts`、`tools/grep.ts`、`tools/output-store.ts`、`ai/retry.ts`、`tools/subagent.ts`、并发批次与死循环检测 | ~520 行 |
| **Phase 8 (E)** | 多会话控制面 + Web/SSE 异步审批挂起 + 轻量可插拔沙箱 | L5 + L6 | `tools/executor.ts`（Local / Docker / Seatbelt）、`approval-coordinator.ts`、`session-manager.ts`、升级 `server.ts` | ~540 行 |
| **Phase 9 (F)** | 可观测性 + 离线回放 + Trajectory Evals | L6 生产闭环 | `observability/tracer.ts`、`replay.ts`、`evals/` | ~350 行 |

---

## Phase 5 (B)：动态插件加载 + Skills 渐进式披露 + 项目记忆

### 目标
不修改核心代码，通过本地目录约定动态加载外部 TS/JS 插件，按 **Skills（渐进式披露）** 规范按需加载领域 SOP，并引入现代 Coding Agent 标配的 **项目级指令自动发现（`AGENTS.md` / `TAU.md`）+ 轻量跨会话记忆（`.tau/memory.md`）**。

### 新增模块
```plaintext
src/
├── extensions/
│   └── loader.ts            # 扫描 .tau/extensions/*.{ts,js,mjs} 动态 import() 加载与可逆卸载
├── skills/
│   ├── types.ts             # SkillMetadata / LoadedSkill
│   └── loader.ts            # 扫描 .tau/skills/*/SKILL.md，解析 frontmatter 并构建稳定索引
├── session/
│   └── memory.ts            # 向上发现 AGENTS.md / TAU.md + 读写 .tau/memory.md
└── tools/
    └── skill.ts             # load_skill 工具：按名称按需读取 SKILL.md 完整正文
```

### 核心接口设计
```typescript
// src/skills/types.ts
export interface SkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
}

// src/extensions/loader.ts
export interface LoadedExtensionHandle {
  readonly name: string;
  readonly filePath: string;
  readonly unload: () => void;
}

// src/session/memory.ts
export interface ProjectContextBundle {
  /** 从 cwd 向上查找到的 AGENTS.md / TAU.md 合并文本（静态前缀，利于 Prompt Cache） */
  readonly projectInstructions: string;
  /** .tau/memory.md 中的跨会话偏好与持久记忆 */
  readonly memoryNotes: string;
}
```

### 关键工程细节
- **可逆生命周期与热重载**：Node ESM `import()` 会按 URL 缓存模块；重载插件时先执行旧句柄的 `unload()` 释放已注册钩子，再通过 `pathToFileURL(file).href + "?v=" + mtimeMs` 拉取新版本。
- **Prompt Cache 友好**：`skills/loader.ts` 仅将 `name` + `description` 按字典序拼接为紧凑索引段，连同 `AGENTS.md` 一起拼入静态 System Prompt 前缀，保证多轮与重启后字节级稳定。
- **插件异常隔离**：单个外部插件语法错误或初始化抛错仅输出告警，不影响其余插件与核心启动。

### 实现清单
- [ ] 实现 `src/skills/types.ts` 与 `src/skills/loader.ts`（轻量 YAML frontmatter 解析 + 字典序 Prompt 索引生成）
- [ ] 实现 `src/tools/skill.ts`（`load_skill` 按需展开 SOP 正文）
- [ ] 实现 `src/session/memory.ts`（自动发现 `AGENTS.md` / `TAU.md` + 读写 `.tau/memory.md`）
- [ ] 实现 `src/extensions/loader.ts`（动态扫描加载 `.tau/extensions/` 并支持 `unload` / reload）
- [ ] 在 CLI 中接入动态插件目录、Skills 与项目记忆，新增 `/skills`、`/extensions`、`/reload`、`/remember <note>` 命令
- [ ] 编写单元测试 `tests/skills-memory-loader.test.ts`

---

## Phase 6 (C)：手写极简 MCP 客户端（stdio JSON-RPC 2.0）

### 目标
不依赖庞大 SDK，直接用 Node.js `child_process` + `stdio` 实现标准的 **JSON-RPC 2.0 MCP Client**，完成 `initialize` → `tools/list` → `tools/call` 全流程，并通过 `ExtensionRegistry` 零侵入桥接为 `AgentTool`。

### 新增模块
```plaintext
src/mcp/
├── types.ts                 # JSON-RPC 2.0 帧、MCPToolDef、MCPServerConfig
├── stdio-client.ts          # StdioMcpClient：子进程通信、请求关联表、超时与退出清理
└── bridge.ts                # createMcpExtension：自动发现 MCP 工具并包装为 AgentTool
```

### 核心接口设计
```typescript
// src/mcp/types.ts
export interface MCPServerConfig {
  readonly name: string;
  readonly command: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface MCPToolDef {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}
```

### 关键工程细节
- **JSON Schema 原始透传**：MCP Server 下发的工具已自带标准 `inputSchema`，需在 `AgentTool` 上扩展可选 `rawInputSchema?: Record<string, unknown>`，让 `toJSONSchemaToolDef()` 优先透传，避免转回 Zod 时丢失字段描述。
- **防 Promise 永久悬挂**：维护 `pending: Map<number, { resolve, reject, timer }>`，一旦子进程意外 `exit` 或超时，立即批量 reject 所有在途请求。
- **命名空间防冲突**：桥接工具默认命名为 `mcp__<server>__<tool>`，并在 CLI/Server 退出钩子中统一 `close()` 所有 MCP 子进程。
- **配置约定**：支持从 `.tau/mcp.json`（兼容 `{ mcpServers: { ... } }` 格式）自动挂载本地 MCP Server。

### 实现清单
- [ ] 在 `src/core/tool.ts` 增加可选 `rawInputSchema` 透传支持
- [ ] 实现 `src/mcp/types.ts` 与 `src/mcp/stdio-client.ts`（JSON-RPC 2.0 行分帧、`initialize` 握手、`tools/list`、`tools/call`、超时与进程关闭）
- [ ] 实现 `src/mcp/bridge.ts`（读取 `.tau/mcp.json` 并通过 `ExtensionAPI.registerTool` 注入工具）
- [ ] 在 CLI 与 Server 中接入 MCP 生命周期管理（启动挂载 + 退出优雅关闭）
- [ ] 编写单元测试 `tests/mcp.test.ts`（用极简 Mock Node stdio MCP Server 端到端测试握手、发现、调用、超时与异常退出）

---

## Phase 7 (D)：只读检索/输出外部化 + 韧性护栏 + 子 Agent 与并发

### 目标
同时补齐“检索效率、上下文防爆、循环韧性与多 Agent 编排”四大核心生产能力：
1. 新增纯只读 `glob` / `grep` 检索工具，告别用 `bash` 找代码；
2. 工具超长输出（> 32KB）不再粗暴丢弃，而是外部化落盘至 `.tau/outputs/<id>.txt` 并返回预览 + 路径供按需 `read`；
3. 为模型请求补齐 **429/5xx 指数退避重试**，为 Agent Loop 补齐 **Doom-Loop 重复失败熔断检测**；
4. 引入 **只读工具并发批次调度** 与 **隔离上下文子 Agent 委派（`delegate_explore`）**。

### 改动与新增模块
```plaintext
src/
├── ai/
│   └── retry.ts             # RetryingProvider 装饰器：429/5xx/网络抖动指数退避（感知 AbortSignal）
├── core/
│   ├── tool.ts              # AgentTool 新增可选 readonly readOnly?: boolean
│   ├── doom-loop.ts         # 连续 N 次相同 tool+args 失败/空转检测与纠偏提示
│   └── agent-loop.ts        # 接入只读并发批次（写屏障保序）+ Doom-Loop 熔断
└── tools/
    ├── output-store.ts      # 超长工具输出外部化落盘 .tau/outputs/<id>.txt
    ├── glob.ts              # 工作区文件通配符检索（readOnly: true，自动忽略 .git/node_modules）
    ├── grep.ts              # 代码正则/关键字检索（readOnly: true，优先调用 rg，无 rg 时回退纯 Node）
    └── subagent.ts          # delegate_explore 工具：派生隔离上下文的只读子 TauAgent
```

### 核心接口设计
```typescript
// src/ai/retry.ts
export interface RetryPolicy {
  maxRetries?: number;       // 默认 3
  baseDelayMs?: number;      // 默认 500ms（指数退避 + jitter）
  maxDelayMs?: number;       // 默认 8000ms
}

// src/tools/subagent.ts
export interface SubagentToolOptions {
  provider: LLMProvider;
  model: string;
  /** 仅注入只读工具（read / glob / grep），严禁包含 subagent 自身以防递归爆炸 */
  readonlyTools: AgentTool[];
  defaultMaxTurns?: number;
}
```

### 关键工程细节
- **写屏障与结果保序**：单轮返回 `[grep A, read B, edit C, read D]` 时，拆分为 `[grep A, read B]`（`Promise.all` 并发）→ `[edit C]`（串行）→ `[read D]`，所有 `tool_result` 严格按原 `tool_use` 顺序组装。
- **全链路级联取消**：`RetryingProvider` 的退避等待 timer 与 `delegate_explore` 的子 `TauAgent` 均严格监听并透传 `AbortSignal`，按 `Ctrl+C` 或 Web Abort 毫秒级中止。
- **超长输出外部化**：`read` / `grep` / `bash` 输出超过阈值时写入 `.tau/outputs/<ts>-<id>.txt`，向模型返回头部/尾部预览及相对路径，模型需要时可直接 `read` 任意行段。
- **Doom-Loop 熔断**：记录最近工具调用指纹 `(toolName, canonicalArgs, isError)`；连续 3 次相同失败调用时注入系统纠偏提示，若仍继续重复则终止循环避免空烧 Token。

### 实现清单
- [ ] 实现 `src/tools/output-store.ts`、`src/tools/glob.ts`、`src/tools/grep.ts`（标记 `readOnly: true`），并在 `bash.ts` 接入超长输出外部化
- [ ] 实现 `src/ai/retry.ts`（`RetryingProvider` 包装器，支持 429/5xx 指数退避与 `AbortSignal` 取消）
- [ ] 实现 `src/core/doom-loop.ts`，并在 `src/core/agent-loop.ts` 接入只读并发批次调度与死循环检测
- [ ] 实现 `src/tools/subagent.ts`（`delegate_explore` 隔离上下文、级联 `AbortSignal` 与实时进度透出）
- [ ] 在 CLI / Server 接入 `RetryingProvider` 及新增工具
- [ ] 编写单元测试 `tests/phase7-resilience-subagent.test.ts`（覆盖 `glob`/`grep`、输出落盘、重试退避、Doom-Loop、并发保序与父子级联 Abort）

---

## Phase 8 (E)：多会话控制面 + Web/SSE 异步审批挂起 + 轻量可插拔沙箱

### 目标
1. 把 `bash.ts` 的底层命令执行抽象为可插拔 **`CommandExecutor`**，提供轻量级 **Docker / macOS Seatbelt 沙箱执行器**（配置即可切换，不做重型虚拟化）；
2. 将 `server.ts` 升级为生产级多会话 **Headless Control Plane**，实现完整的 **Web/SSE 异步审批挂起与恢复（Human-in-the-Loop）**。

### 新增与升级模块
```plaintext
src/
├── tools/
│   └── executor.ts          # CommandExecutor 接口 + LocalExecutor / DockerExecutor / SeatbeltExecutor
└── surfaces/
    ├── approval-coordinator.ts  # 管理 pendingApprovals Deferred 映射、超时自动拒绝与 Abort 清理
    ├── session-manager.ts       # 按 sessionId 管理独立的 TauAgent + JSONL 存储实例
    └── server.ts                # 升级多会话 REST + SSE 控制面与交互式 Web 控制台
```

### 协议与接口设计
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

### 关键工程细节
- **轻量可插拔沙箱（通过环境变量 `TAU_SANDBOX=none|docker|seatbelt` 切换）**：
  - `LocalExecutor`：复用现有 `detached: true` + 进程组级联清理；
  - `DockerExecutor`：通过 `docker run --rm --network=none --memory=512m -v <cwd>:/workspace -w /workspace <image> bash -c <cmd>` 隔离文件系统与网络，超时或 Abort 清理容器；
  - `SeatbeltExecutor`（macOS）：调用系统自带 `sandbox-exec` 限制仅允许读写当前 `cwd` 与 `/tmp`、默认禁外网。
- **异步审批防泄漏**：`ApprovalCoordinator` 创建带超时的 Deferred Promise（默认 60s），若超时或 SSE 客户端断开触发 `AbortSignal`，自动按“拒绝”结算并删除 Map 项。
- **前端调试台升级**：内置 HTML 页面增加会话切换器、分支树侧栏、实时审批确认栏（Allow / Deny 按钮）与 Steering 输入框。

### 实现清单
- [ ] 实现 `src/tools/executor.ts`（`CommandExecutor` + `LocalExecutor` / `DockerExecutor` / `SeatbeltExecutor`）并重构 `src/tools/bash.ts` 使用该接口
- [ ] 在 `src/core/types.ts` 扩展审批事件，实现 `src/surfaces/approval-coordinator.ts`
- [ ] 实现 `src/surfaces/session-manager.ts`（多会话隔离与 `.tau/sessions/<id>.jsonl` 持久化）
- [ ] 升级 `src/surfaces/server.ts` 暴露多会话 + 分支 + 审批 API 及新版 Web 调试台
- [ ] 编写测试 `tests/sandbox-server.test.ts`（覆盖 Executor 命令构建与隔离、多会话隔离、SSE 审批挂起 → `/approve` 恢复执行的完整闭环）

---

## Phase 9 (F)：可观测性 + 离线回放 + Trajectory Evals

### 目标
建立“指标可观测、问题可回放、改动防回归”的工程闭环，从“手动对话看感觉”升级为可量化的 Agent 评测体系。

### 新增模块
```plaintext
src/observability/
├── types.ts                 # TurnMetrics / ToolMetrics / SessionStats
├── tracer.ts                # 采集 TTFT、耗时、Token、Cache 命中率并落盘 .tau/traces.jsonl
└── replay.ts                # 基于 JSONL 会话日志的时间线还原与离线确定性回放
evals/
├── types.ts                 # EvalCase / TrajectoryAssertion / EvalReport
├── runner.ts                # 离线评测执行器（支持 --mock 回归与 --live 实机模型评测）
└── cases/
    └── coding-basic.ts      # 基础编码场景集（grep/read->edit->bash 闭环、危险命令拦截、多轮纠偏）
```

### 核心指标与断言设计
- **单轮可观测指标（`TurnMetrics`）**：`ttftMs`（首字延迟）、`totalMs`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheHitRate`、`toolCalls`（名称、耗时、是否错误）。
- **Trajectory 轨迹断言**：不仅检查最终文件状态，还断言工具调用序列与边界行为，例如：
  - `expectToolOrder(["read", "edit", "bash"])`（修改文件前必须先读）
  - `expectNoToolError()` / `expectMaxTurns(5)` / `expectFileContains("...", "...")`

### 实现清单
- [ ] 实现 `src/observability/types.ts` 与 `src/observability/tracer.ts`（事件流指标采集 + JSONL 落盘 + 聚合统计）
- [ ] 实现 `src/observability/replay.ts`（JSONL 会话时间线导出与确定性回放 Provider）
- [ ] 在 CLI 增加 `/stats` 命令展示本次会话累计 Token、Cache 命中率与平均 TTFT
- [ ] 实现 `evals/runner.ts` 与 `evals/cases/coding-basic.ts`，在 `package.json` 增加 `pnpm eval`（离线 Mock 回归）与 `pnpm eval:live`
- [ ] 编写单元测试 `tests/observability-evals.test.ts` 并全量跑通 `tsc --noEmit`、`vitest run` 与 `pnpm eval`

---

## Non-Goals（明确不做的边界说明）

为了保持 `tau` 的代码精炼度（整体控制在 ~3,000 行以内、可通读可掌控），避免陷入与 Agent 编排核心无关的重型工程泥潭，以下能力**明确不纳入本仓库**：

1. **重型沙箱基础设施**：不自研 Firecracker MicroVM、Rust/C 级 seccomp/Landlock 封装或云端容器编排集群；仅通过 Phase 8 的 `CommandExecutor` 接口提供轻量 Docker / macOS Seatbelt 包装以验证沙箱解耦范式。
2. **完整 LSP 客户端集成**：LSP 协议状态同步（文档增量版本、诊断推送、工作区索引）样板代码极重；代码定位优先通过轻量 `glob` + `grep` + `read` + Subagent 解决（LSP 留作阅读 OpenCode 源码时的专题）。
3. **向量数据库 / Embedding RAG**：中小型代码仓库场景下，按需 `grep` / `glob` + `read` + 树状压缩往往比维护向量索引更准确且零外部服务依赖。
4. **复杂终端 TUI 渲染框架**：不引入 React Ink / OpenTUI 等全屏终端渲染层；终端侧保持零依赖 `readline` + ANSI 流式输出，复杂可视化统一走 Headless Server + Web 控制台。
5. **额外闭源厂商专有适配器**：暂不实现 Anthropic 原生适配器（当前无对应账号，后续若需要可按 `LLMProvider` 接口独立扩展 `src/ai/adapters/anthropic.ts`，不影响核心循环）。
