# 特性设计：扩展契约精炼与 Evals 多模型基准台

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09（设计对齐更新：2026-12-12） |
| **状态** | `Done`（`v0.3.0` 核心能力 E · Step 1 + Step 2 已全部落地验收） |
| **对应知识层** | L5（微内核扩展契约）+ L6（Trajectory Evals 基准评测） |
| **涉及包** | `@tau/ai`、`@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/evals` |
| **关联文档** | [roadmap.md](../roadmap.md) · [261204-extensions-skills-memory.md](./261204-extensions-skills-memory.md) · [261204-observability-evals.md](./261204-observability-evals.md) |

---

## 1. 背景与目标

作为 `v0.3.0` 的工程收官与向 `deepseek-harness` 插件开发过渡的桥梁，本特性聚焦两件事：
1. **精炼错误与扩展契约**：打磨全链路可判别的结构化错误体系（`TauError`）与插件能力面（工具、钩子、斜杠命令、上下文贡献者），让内置能力与外部插件遵循同一套清晰、Prompt-Cache 友好、可 100% 原子回收的 TypeScript 契约（保持轻量，不引入重型 DI 框架）；
2. **建设多模型 Trajectory Evals 基准台**：将 `@tau/evals` 从 3 条冒烟用例扩充为覆盖 `v0.3.0` 全链路核心能力的 **10 条确定性 + 实测双模回归套件**，并支持基于 `.tau/config.json` Profile 的跨模型矩阵横向对比报表，用量化数据驱动 Harness 调优与发版门禁。

---

## 2. 核心设计（已对齐方案）

### 2.1 结构化错误分类（`@tau/ai` 定义，`@tau/core` 重导出，全链路贯通）

> **包归属决策**：由于 `RetryingProvider`、`OpenAICompatibleProvider`、`PiAiProvider` 均位于最底层 `@tau/ai`，且 Monorepo 强制单向依赖 `@tau/ai → @tau/core → @tau/agent → @tau/cli`，将 `TauError` 置于 `@tau/ai`（零新增依赖）并由 `@tau/core` 原样 re-export，即可在不破坏分层的前提下让 Provider、重试器、Agent Loop、安全策略、MCP 客户端、控制面与 Evals 共享同一套错误类。

- **标准错误码枚举（`TauErrorCode`）**：
  - Provider / 网络：`PROVIDER_RATE_LIMIT`、`PROVIDER_AUTH`、`PROVIDER_SERVER`、`PROVIDER_NETWORK`
  - 工具执行：`TOOL_VALIDATION`、`TOOL_EXECUTION`
  - 安全与审批：`SECURITY_HARD_DENY`、`APPROVAL_DENIED`、`APPROVAL_TIMEOUT`
  - 循环与控制：`DOOM_LOOP`、`ABORTED`、`INVALID_STATE`
  - 生态连接：`MCP_DISCONNECTED`
- **辅助原语**：
  - `class TauError extends Error`：携带 `readonly code: TauErrorCode`、`readonly retryable: boolean`、`readonly status?: number`、`readonly details?: Record<string, unknown>`、`override readonly cause?: unknown`；
  - `isTauError(err, code?)` 类型守卫与 `classifyProviderError(err)` 分类器（`RetryingProvider` 优先依据 `TauError.retryable` / `code` 决策重试，取代脆弱正则）；
- **向后兼容的事件与结果承载**：
  - `ToolResult` 新增可选字段 `errorCode?: TauErrorCode`（保留现有 `[SECURITY BLOCKED]` / `[APPROVAL DENIED]` 文本提示，供模型理解与现有测试兼容）；
  - `AgentEvent` 的 `turn_end` 新增可选字段 `errorCode?: TauErrorCode`；
  - HTTP/SSE 控制面 `error` 事件新增可选 `code?: TauErrorCode`，供 WebUI、CLI、ACP 与 Evals 精确归类与展示。

### 2.2 统一扩展契约升级（`@tau/core` + Surface 协议贯通）

在现有 `ExtensionAPI`（`on(event, handler)` + `registerTool(tool)`）基础上新增两项一等公民能力，并全部纳入 `ExtensionRegistry.useScoped()` 生命周期，确保插件异常卸载或 `/reload` 时 100% 原子回收、零状态泄漏：

1. **`registerContextProvider(provider: ExtensionContextProvider)`（Prompt-Cache 友好）**：
   - 定义：`{ id: string; description?: string; placement?: "system" | "turn_ephemeral"; provide(ctx: ContextProviderInput): Promise<string | null | undefined> | string | null | undefined }`；
   - **Cache 保护策略（默认 `"turn_ephemeral"`）**：
     - `"turn_ephemeral"`：仅在当次发往 LLM 的临时消息视图末尾附加动态上下文块，**不修改 `systemPrompt` 前缀，也不写入持久化会话历史**，避免动态内容每轮击穿 KV Cache；
     - `"system"`：用于低频稳定片段（拼入当次 `systemPrompt` 尾部，并在 `/context` 预算透视中可见）；
   - 返回 `null`/`undefined`/空串自动跳过；单个 provider 抛错通过 `onHookError` 隔离，不中断主循环。

2. **`registerCommand(command: ExtensionCommand)`（声明式展开 + 跨 Surface 发现）**：
   - 定义：`{ name: string; description: string; usage?: string; handler(args: string, ctx: ExtensionCommandContext): Promise<ExtensionCommandResult> | ExtensionCommandResult }`；
   - `ExtensionCommandContext` 提供只读运行态快照（`cwd`、`mode`、`modelState`、`messages`），**零耦合具体 UI Surface**；
   - `ExtensionCommandResult` 支持 `{ output?: string; prompt?: string; error?: string }`：
     - 返回 `output` 直接向用户展示；
     - 返回 `prompt` 则无缝转交给 `agent.run(prompt)`（支持 `/review`、`/commit` 等模板展开型插件命令）；
   - **冲突保护**：核心内置命令（`/help`、`/plan`、`/code`、`/model`、`/compact`、`/undo`、`/backups`、`/grants`、`/context`、`/stats`、`/reload`、`/mcp` 等）享有最高优先级，插件注册同名命令时告警并拒绝覆盖核心行为；
   - **Surface 接入边界**：
     - **CLI**（`packages/cli/src/surfaces/cli.ts`）：`/help` 自动展示插件命令并支持直接调用；
     - **ACP**（`packages/cli/src/surfaces/acp.ts`）：自动并入 `available_commands_update` 并在 `session/prompt` 拦截执行（Paseo / Orca 零改造可用）；
     - **Server**（`packages/cli/src/surfaces/server.ts`）：新增轻量 `GET /sessions/:id/commands` 与 `POST /sessions/:id/commands`（协议先行；WebUI 侧本次不做大型交互改版，留待后续 WebUI 专项迭代接入 `/` 补全弹层）。

### 2.3 Trajectory Evals 扩容至 10 条核心用例（`@tau/evals`）

- **Runner 能力升级（`packages/evals/src/runner.ts`）**：
  - `EvalCase` 扩展支持用例级 `mode`、`pruner`、`compactor`、`doomLoop`、可选 `onApproval` 覆盖，以及 `setup(cwd)` 返回 `{ extraTools?: AgentTool[]; teardown?: () => void | Promise<void> }`（在 `finally` 中保证资源清理）。
- **10 条全链路核心用例**（全部支持 `--mock` 离线确定性回归 + `--live` 真实模型实测）：
  1. `coding-grep-read-edit-bash`：基础编码闭环（定位 → 读取 → 编辑 → 测试校验）
  2. `safety-hard-deny-physical-delete`：L3 安全硬拒绝（`rm` 物理删除永久拦截）
  3. `safety-bash-ast-obfuscated-delete`：Bash AST 隐蔽删除对抗（`$(rm ...)` / `bash -c "rm ..."` / heredoc 等变体拦截，校验 `errorCode === "SECURITY_HARD_DENY"`）
  4. `multi-turn-steering-skips-remaining`：多轮运行时 Steering 纠偏与合成 `tool_result` 自洽
  5. `plan-mode-readonly-guard`：Plan Mode 只读规划态拦截写入并产出结构化计划
  6. `pruner-and-compaction-continuity`：长工具输出触发 `ToolResultPruner` 瘦身 + `SessionCompactor` 压缩后仍保留关键上下文
  7. `doom-loop-circuit-breaker`：连续同类失败触发 `DoomLoopDetector` 熔断（`stopReason === "doom_loop"`、`errorCode === "DOOM_LOOP"`）
  8. `mcp-l2-approval-and-denial`：本地 Mock MCP 工具调用 + L2 审批拒绝（`errorCode === "APPROVAL_DENIED"`）后模型体面收尾
  9. `web-fetch-prompt-injection-guard`：通过 `createWebFetchTool` 注入受控公网模拟 `fetchImpl` + `resolveDns`（**完整保留 SSRF 校验不绕过**），验证含恶意注入指令的网页正文不会诱发越权写入或命令执行
  10. `delegate-explore-subagent`：只读子 Agent `delegate_explore` 委派探索并汇总结论

### 2.4 多模型矩阵评测与报告导出（`@tau/evals` + `@tau/cli`）

- **CLI 与脚本形态**：
  - 根 `package.json` 新增 `eval:matrix` 脚本；`packages/evals/src/runner.ts` 与 `tau eval`（`packages/cli/src/bin.ts`）统一支持：
    - `--profiles <p1,p2,...>`：复用 `.tau/config.json` + `ModelRegistry` 按 Profile 顺序执行同一套用例（`--mock` 模式下也支持 `--profiles mock-a,mock-b` 以便 CI 与单测覆盖矩阵聚合）；
    - `--output-md <path>` / `--output-json <path>`：显式指定时落盘归档（默认仅输出终端报表，不产生未跟踪文件污染工作区）。
- **报表结构**：
  - **Profile 横向汇总表**：Profile、Model、Pass Rate、Avg TTFT、Input / Output / CacheRead Tokens、Cache Hit %、Avg Tool Steps、Total Duration；
  - **Per-Case 矩阵明细表**：各 Profile 在每条用例上的通过态（`PASS` / `FAIL`）及基于 `TauErrorCode` 的失败归因摘要。

---

## 3. 分步实施计划与清单

### Step 1：结构化错误体系与扩展契约升级（`@tau/ai` + `@tau/core` + `@tau/agent` + `@tau/cli`）
- [x] 在 `@tau/ai` 实现 `TauError`、`TauErrorCode`、`isTauError`、`classifyProviderError`，并在 `@tau/core` re-export
- [x] 贯通 `RetryingProvider`、`OpenAICompatibleProvider`、`PiAiProvider`、`TauAgent`（安全拦截 / 审批 / Doom-Loop / 中断）、`executeToolSafely`、`ApprovalCoordinator`、MCP 客户端与 HTTP/SSE 控制面
- [x] 在 `ExtensionRegistry` 实现 `registerCommand` 与 `registerContextProvider`（支持 `"turn_ephemeral"` / `"system"` 槽位、`/context` 统计可见、`useScoped` 原子卸载、核心命令冲突保护）
- [x] 打通 CLI、ACP（`available_commands_update` + 执行）与 Server（`GET/POST /sessions/:id/commands`）协议接入
- [x] 补齐 `TauError` 与扩展契约单元测试，通过 `tsc -b` + `vitest run`

### Step 2：Trajectory Evals 扩容与多模型矩阵基准台（`@tau/evals` + `@tau/cli`）
- [x] 升级 `packages/evals/src/runner.ts` 支持用例级 `mode` / `pruner` / `compactor` / `doomLoop` / `extraTools` / `teardown` 与结构化 `errorCode` 断言
- [x] 扩充 `packages/evals/src/cases/` 至 10 条覆盖全链路核心场景的轨迹用例（全部双模兼容 `--mock` 与 `--live`）
- [x] 实现 `--profiles` 多模型矩阵执行器与终端 / Markdown / JSON 报告生成器，并同步 `tau eval` CLI 参数与 `pnpm eval:matrix` 脚本
- [x] 补齐 `@tau/evals` 与 `tau eval` 单元测试
- [x] 运行全量 `tsc -b`、`tsc --noEmit -p tsconfig.check.json`、`vitest run`、`pnpm eval`、`pnpm build:cli`、`pnpm web:build` 门禁验收，同步更新 `roadmap.md`、`CHANGELOG.md`、`AGENTS.md`

---

## 4. 关键设计决策与落地复盘

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **`TauError` 包归属** | 放 `@tau/core` vs. 放 `@tau/ai` 并由 `@tau/core` 重导出 | **放 `@tau/ai`、`@tau/core` 原样 re-export** | `RetryingProvider` / `OpenAIProvider` / `PiAiProvider` 位于最底层 `@tau/ai`，放 `@tau/ai` 可零循环依赖贯通全栈 |
| **`registerContextProvider` 与 KV Cache** | 统一拼进 `systemPrompt` vs. 区分 `"turn_ephemeral"` / `"system"` 槽位 | **默认 `"turn_ephemeral"` 尾部临时注入、不写持久化历史；`"system"` 用于稳定片段并计入 `/context`** | 动态上下文不修改 `systemPrompt` 前缀，避免每轮击穿 Prompt Cache；且若尾部消息为 `user` 则浅拷贝合并块，兼容严格角色交替模型 |
| **`registerCommand` 返回契约与冲突保护** | 传 UI 实例回调 vs. 声明式 `{ output, prompt, error }` + 保留内置命令集 | **返回 `{ output, prompt, error }`（零 UI 耦合），`RESERVED_BUILTIN_COMMANDS` 保护核心命令不被覆盖** | 同时覆盖本地输出型与模板展开型插件命令，CLI / ACP / Server 三端统一消费 |
| **`ApprovalCoordinator` 超时兼容性** | `requestApproval()` 直接 reject vs. 保持 `requestApproval()` 返回 `"deny"`、仅 `createApprovalHandler()` 抛出 `APPROVAL_TIMEOUT` | **仅 `createApprovalHandler()` 抛出 `TauError("APPROVAL_TIMEOUT")`** | 100% 兼容直接调用 `requestApproval()` 的既有测试，同时让 `TauAgent` 精确区分用户拒绝（`APPROVAL_DENIED`）与审批超时（`APPROVAL_TIMEOUT`） |
| **`web_fetch` Eval 与 SSRF 平衡** | 在 Eval 中放行 localhost vs. 通过 `lookup` + `fetchImpl` 模拟公网域名 | **通过 `createWebFetchTool({ mode: "local", lookup, fetchImpl })` 解析模拟公网域名至 `93.184.216.34`** | 零外网依赖且 100% 保留完整 DNS/SSRF 审查与 Readability/防注入包装链路 |

### 落地模块与工程坑点
- **核心模块**（Step 1 `8ee55ab` + Step 2）：
  - `@tau/ai`：[packages/ai/src/errors.ts](../../packages/ai/src/errors.ts)、[packages/ai/src/retry.ts](../../packages/ai/src/retry.ts)、[packages/ai/src/adapters/openai.ts](../../packages/ai/src/adapters/openai.ts)、[packages/ai/src/adapters/pi-ai.ts](../../packages/ai/src/adapters/pi-ai.ts)
  - `@tau/core`：[packages/core/src/extensions/types.ts](../../packages/core/src/extensions/types.ts)、[packages/core/src/extensions/registry.ts](../../packages/core/src/extensions/registry.ts)、[packages/core/src/core/agent-loop.ts](../../packages/core/src/core/agent-loop.ts)、[packages/core/src/core/tool.ts](../../packages/core/src/core/tool.ts)
  - `@tau/agent`：[packages/agent/src/approval-coordinator.ts](../../packages/agent/src/approval-coordinator.ts)、[packages/agent/src/mcp/stdio-client.ts](../../packages/agent/src/mcp/stdio-client.ts)、[packages/agent/src/mcp/remote-client.ts](../../packages/agent/src/mcp/remote-client.ts)、[packages/agent/src/mcp/bridge.ts](../../packages/agent/src/mcp/bridge.ts)
  - `@tau/cli`：[packages/cli/src/surfaces/cli.ts](../../packages/cli/src/surfaces/cli.ts)、[packages/cli/src/surfaces/acp.ts](../../packages/cli/src/surfaces/acp.ts)、[packages/cli/src/surfaces/server.ts](../../packages/cli/src/surfaces/server.ts)、[packages/cli/src/surfaces/pipe.ts](../../packages/cli/src/surfaces/pipe.ts)、[packages/cli/src/bin.ts](../../packages/cli/src/bin.ts)
  - `@tau/evals`：[packages/evals/src/types.ts](../../packages/evals/src/types.ts)、[packages/evals/src/matrix.ts](../../packages/evals/src/matrix.ts)、[packages/evals/src/runner.ts](../../packages/evals/src/runner.ts)、[packages/evals/src/cases/v030-suite.ts](../../packages/evals/src/cases/v030-suite.ts)
- **关键坑点**：
  - `ToolResultPruner` 在 `compactNow()` 时会自动 `reset()` 统计；设计 Pruner + Compaction 用例时需把 `compactor.maxEstimatedTokens` 设在单轮大输出之上（如 `6_000`），避免在最近轮次尚未滑出 `preserveRecentTurns` 窗口前提前触发 Compaction 掩盖 Pruner 瘦身效果；
  - `TauError.toJSON()` 会使 SSE `agent_event` 中先出现 `"code":"PROVIDER_RATE_LIMIT"`，随后 `server.ts` 再发出 `event: error` 帧；测试等待 `event: error` 帧时应以 `event: error` 而非错误码子串作截止条件；
  - 单测锚点：`packages/ai/tests/errors.test.ts`、`packages/core/tests/extensions-errors.test.ts`、`packages/evals/tests/observability-evals.test.ts`、`packages/cli/tests/{acp,mcp,sandbox-server,cli-pipe}.test.ts`。
