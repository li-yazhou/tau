# 特性设计：安全护栏二期与交互模式（Bash AST、Diff/Undo、Plan Mode）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09（2026-12-12 完成） |
| **状态** | `Done`（`v0.3.0` 核心能力 B） |
| **对应知识层** | L3（安全策略与工具）+ L5（审批体验与规划态控制） |
| **涉及包** | `@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/web` |
| **关联文档** | [roadmap.md](../roadmap.md) · [261204-safety-guardrails.md](./261204-safety-guardrails.md) · [261204-approval-ux-session-grants.md](./261204-approval-ux-session-grants.md) |

---

## 1. 背景与目标

`v0.1.1` 已建立 Fail-Closed L0–L3 策略引擎、写前快照与 Seatbelt/Docker 沙箱，但在深度使用中仍有 4 个高价值进阶点：
1. **Shell 审查精度局限**：当前 [policy.ts](../../packages/core/src/security/policy.ts) 靠手写引号/管道词法扫描，面对复杂 Bash 语法（子 shell、进程替换 `<(...)`、heredoc、变量间接展开、嵌套 `bash -c`）易出现误判或漏判；
2. **审批缺少视觉 Diff 且回滚无入口**：L1 `write`/`edit` 审批看不到改动差异，`.tau/backups/` 已落盘快照却没有 `/backups` 与 `/undo` 恢复闭环；
3. **缺少 Plan Mode（只读规划态）**：复杂重构任务容易在未对齐方案前直接动手修改文件；
4. **长任务缺少轻量结构化进度与主动追问工具**：模型遇到歧义时容易擅自猜测，或在多步修改中遗漏子项。

---

## 2. 核心设计

### 2.1 Bash AST 语义安全审查（`web-tree-sitter` + `tree-sitter-bash`）
- 引入纯 WASM 的 `web-tree-sitter` 与 `tree-sitter-bash`（零本地 C++ 编译痛点），封装为 `packages/core/src/security/bash-ast.ts`；
- **Fail-Closed 解析策略**：
  - AST 解析出语法树后，递归提取所有 `command`、`redirected_statement`、`command_substitution`、`process_substitution`、`subshell` 节点；
  - 任何节点命中 **L3 物理删除红线**（`rm`/`unlink`/`rmdir`/`git clean`/`find -delete`/脚本删文件等）或触及敏感路径（`.env*`/`~/.ssh`/`.git/`）→ 立即硬拒绝；
  - 仅当整棵语法树全部由白名单只读命令、合法只读管道与无害 stderr 重定向构成，且无危险展开/写入重定向时，才判定为 **L0 自动放行**；
  - 若出现 AST `ERROR` 节点、未知语法结构或解析器初始化失败，严格按 **Fail-Closed** 降级为 L2 强制单次审批（不提供会话授权）或拒绝。

### 2.2 审批 Unified Diff 预览与 `/undo` 快照恢复闭环
- 引入 `diff` 库，在 L1 `write`/`edit` 构造 `ApprovalRequest` 时自动生成精简 unified diff（带最大行数截断），供 CLI / TUI / WebUI / ACP 统一渲染；
- 扩展 `packages/core/src/security/backup.ts`：
  - 新增 `listBackups(cwd, limit?)` 与 `restoreBackup(cwd, backupId)`（恢复前对当前文件也做一次保护性备份，确保 `/undo` 本身可逆）；
  - 暴露 `/backups` 与 `/undo [id]`（默认回滚最近一次修改）命令及控制面 REST 端点。

### 2.3 Plan Mode（只读规划模式）与 `todo_write` / `ask_user`
- **策略层原生支持 `ExecutionMode = "code" | "plan"`**：
  - 切入 `plan` 模式后，`DefaultSecurityPolicy` 自动拦截所有 L1/L2 写与执行工具，仅放行 L0 只读工具（`read`、`glob`、`grep`、`load_skill`、`delegate_explore`、只读 `bash`）及规划辅助工具，引导模型输出清晰实施计划；
  - 支持 `/plan`（切入规划态）、`/code`（恢复执行态）及 ACP `session/set_mode`。
- **轻量协作工具**（`@tau/agent`）：
  - `todo_write`：维护会话级结构化任务清单（`pending` / `in_progress` / `done`），在 TUI 状态栏与 WebUI 抽屉中实时展示；
  - `ask_user`：在需求存在歧义时向用户发起结构化澄清问题，走统一交互挂起通道（CLI / TUI / WebUI / ACP），避免模型盲猜。

---

## 3. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **Bash AST 解析器初始化契约（方案 A vs. 方案 B）** | 方案 A：保持 `SecurityPolicy.evaluate()` 同步 + 全局 `initBashAstParser()`（漏调则降级 L2）；方案 B：`evaluate()` 返回 `PolicyDecision \| Promise<PolicyDecision>` + 内部单飞懒加载（入口可选 `warmupBashAstParser()`） | **采纳方案 B（生产级内核标准）** | 实查全库 `.evaluate(` 仅 4 处调用点（核心循环本来就是 async）。方案 A 存在隐式时序耦合（漏调即静默退化、每份测试都须 `beforeAll(init)`）；方案 B 开箱即安全、零测试样板、用联合返回类型兼容同步自定义策略，确立了“内核按生产级工程而非玩具设计”的团队基线 |
| **Plan Mode 对联网工具的态度** | 方案 A：仅放行本机 L0 只读工具，连同 `web_search` / `web_fetch` / MCP 一并拦截；方案 B：允许 L2 审批后放行联网检索 | **采纳方案 A（严格本机只读规划态）** | Plan Mode 定位为“零副作用只读分析与出方案”，仅放行本机只读工具与 `todo_write` / `ask_user`，彻底杜绝规划期外部请求或写入副作用 |
| **Diff 预览与 `/undo` 复用** | 重写独立 Diff 模块 vs. 复用 WebUI 阶段已落地的 `diff` 与 `ApprovalRequest.diff` | **复用后端统一 `ApprovalRequest.diff`，CLI 增补 ANSI 彩色渲染；`restoreBackup()` 恢复前先备份当前版本** | 单源 Diff 跨 CLI/WebUI/ACP 复用；恢复前二次留档保证 `/undo` 本身可逆、不丢工作区现场 |
| **分步交付节奏** | 一次性大 PR vs. 拆为安全与模式（Step 1）+ 协作工具（Step 2） | **两步落地（Step 1 `88b9767` → Step 2 `2c71ce5`）** | 优先验证最核心的 AST 安全策略与 Plan Mode，再叠加上层 `todo_write` / `ask_user` 交互挂起通道 |

### 落地模块与工程坑点
- **核心模块**：
  - `@tau/core`：[packages/core/src/security/bash-ast.ts](../../packages/core/src/security/bash-ast.ts)、[packages/core/src/security/policy.ts](../../packages/core/src/security/policy.ts)、[packages/core/src/security/backup.ts](../../packages/core/src/security/backup.ts)、[packages/core/src/core/agent-loop.ts](../../packages/core/src/core/agent-loop.ts)
  - `@tau/agent`：[packages/agent/src/tools/todo.ts](../../packages/agent/src/tools/todo.ts)、[packages/agent/src/tools/ask-user.ts](../../packages/agent/src/tools/ask-user.ts)
  - `@tau/cli` / `@tau/web`：[packages/cli/src/surfaces/cli.ts](../../packages/cli/src/surfaces/cli.ts)、[packages/cli/src/surfaces/server.ts](../../packages/cli/src/surfaces/server.ts)、[packages/web/src/components/AskUserCard.tsx](../../packages/web/src/components/AskUserCard.tsx)
- **关键坑点**：
  - `tree-sitter-bash` 自带预编译 `.wasm`，必须在 `pnpm-workspace.yaml` 固定 `allowBuilds.tree-sitter-bash: false`，禁止 `node-gyp-build` 本地编译；
  - `tree-sitter-bash` 解析 `cd ... && cmd 2>/dev/null | head` 时会将 `list` 挂在 `redirected_statement` 下再挂入 `pipeline`，AST 只读遍历必须递归展开复合节点，防止误判合法只读命令或漏判深层嵌套危险命令；
  - 每次 `parser.parse()` 后必须在 `finally` 中显式调用 `tree.delete()` 释放 WASM 堆内存，避免长会话内存泄漏；
  - 单测锚点：`packages/agent/tests/security.test.ts`（AST 绕过对抗、解析器故障 Fail-Closed、`/undo` 可逆恢复、Plan Mode）与 `packages/agent/tests/todo-ask.test.ts`。

---

## 4. 实现清单

- [x] 引入纯 WASM 的 `web-tree-sitter`、`tree-sitter-bash`（`allowBuilds.tree-sitter-bash: false`）与 `diff`，实现 `packages/core/src/security/bash-ast.ts` 并升级 `SecurityPolicy.evaluate()` 为 `PolicyDecision | Promise<PolicyDecision>`（单飞懒加载 + 入口预热，保留全套既有安全单测全绿并新增 AST 绕过对抗与解析器故障 Fail-Closed 用例）
- [x] 复用并补齐 `write`/`edit` 审批的 unified diff 预览（CLI 新增 ANSI 彩色 diff 渲染 `formatCliUnifiedDiff`），在 `packages/core/src/security/backup.ts` 补齐 `listBackups` 与可逆 `restoreBackup`（恢复前自动留存保护快照）
- [x] 在策略层与 `TauAgent` 接入 `ExecutionMode`（`code` / `plan`），新增 CLI `/plan`、`/code`、`/mode`、`/backups`、`/undo`、`/todos` 命令与 Server `/sessions/:id/mode`、`/backups`、`/backups/undo` 端点及 WebUI `Code/Plan` 切换与 Backups 恢复抽屉
- [x] 实现轻量 `todo_write`（`TodoStore`）与 `ask_user`（`AskUserCoordinator` + CLI 交互提问 + Server `/todos` `/ask` + WebUI `AskUserCard` 与任务进度展示）及完整单测
- [x] 更新路线图、CHANGELOG 与回归测试套件（19 文件 107 测试全绿）
