# 特性设计：基于 `pi-tui` 的交互式终端界面（TUI Surface）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Deferred`（⏸️ 暂缓；单主前端策略：押注 WebUI + 轻量 CLI 底座 + ACP 宿主，保留设计留档） |
| **对应知识层** | L6（Surface 交互面与终端渲染架构） |
| **预计增量** | ~500–650 行（含 `runtime.ts` 公共装配抽离 + `tui.ts` 组件与入口） |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261209-monorepo-workspace.md](./261209-monorepo-workspace.md) · [261204-approval-ux-session-grants.md](./261204-approval-ux-session-grants.md) · [261209-lightweight-webui.md](./261209-lightweight-webui.md) |

---

> **⏸️ 暂缓决策记录（2026-12-12）**
> 结合对主流开源 Agent（`pi`、`hermes-agent`、`nanobot`、`deepseek-harness`）的交互架构调研与投入产出评估（完整分析见 [261212-agent-surface-strategy.md](../notes/261212-agent-surface-strategy.md)），明确采用 **“内核与协议优先（~65%）+ 单主前端（Web 技术栈）+ 轻量 CLI/管道底座”** 策略，避免同时维护重 TUI 与 WebUI 两套交互前端带来的双写维护债；当前终端交互由 `readline` + `-p` 管道模式兜底，重度工作台走 WebUI 及 ACP（Paseo/Orca）。若未来出现高频纯终端长会话编码刚需，可按本文设计快速重启极简 L1 `pi-tui` 闭环。

## 1. 背景与目标

当前交互入口 [cli.ts](../../src/surfaces/cli.ts) 采用原生 `readline` + 顺序 `stdout.write`，在日常实战中存在 5 个高频痛点：
1. **不支持多行编辑与大段粘贴保护**：粘贴多行代码或提示词容易误提交；
2. **流式输出与输入区冲突**：运行期间发 Steering / Follow-up 纠偏时，输出字符与提示符交错错位；
3. **缺少常驻状态栏**：无法随时一眼看到当前模型、分支 `leafId`、Token / Cache 命中率与运行状态；
4. **审批体验原始且 Raw Mode 脆弱**：审批仅能看纯文本敲 `[y/s/N]`，无 Diff 预览，且必须手动 `suspendRawMode/restoreRawMode` 规避 `pnpm -> tsx -> node` 的 `SIGINT` 误杀；
5. **分支与命令交互不便**：`/tree` 只能打印文本列表后手敲节点 ID，斜杠命令缺少补全与方向键选择。

**本特性目标**：引入 `pi` 同源的极简内联差分渲染引擎 **`pi-tui`**（`@earendil-works/pi-tui`，原 `@mariozechner/pi-tui`），构建接近 `pi` 手感的交互式终端界面 `src/surfaces/tui.ts`，同时保留 `cli.ts` 作为管道 / 非 TTY 环境的极简降级入口。

---

## 2. 技术选型与架构原则

### 2.1 为什么选 `pi-tui`（而不是 React Ink / OpenTUI）
- **保留原生终端回滚与鼠标复制**：采用内联差分渲染 + **ANSI CSI 2026（Synchronized Output）** 原子刷屏，不强占 Alternate Screen，无闪烁且保留终端原生滚动历史；
- **纯 TypeScript + Node.js**：与 Tau 技术栈 100% 匹配，无需切换 Bun 或引入 React/Yoga 布局重型依赖；
- **开箱即用的 Agent 终端原语**：内置 `TUI`、`ProcessTerminal`、`Editor`（多行编辑、中文宽字符折行、IME 输入法、Bracketed Paste、斜杠补全）、`Markdown`、`SelectList`、`Loader`、`matchesKey`，直接规避终端底层兼容性黑洞；
- **高学习杠杆**：直接学习并实践 `pi` 的 `Component.render(width): string[]` 极简组件抽象与焦点路由模型。

### 2.2 模块与层次拓扑

```mermaid
flowchart TB
  subgraph Entry["启动入口与模式分流"]
    Boot["src/surfaces/cli.ts (默认 TTY 启动 TUI; --plain / 非 TTY 降级 readline)"]
  end

  subgraph Shared["公共会话装配层"]
    RT["src/surfaces/runtime.ts (Env / Provider / Tools / Skills / MCP / Tracer / TauAgent)"]
  end

  subgraph TuiLayer["src/surfaces/tui.ts + tui/ 组件 (基于 pi-tui)"]
    Log["TranscriptContainer (流式 Markdown + 可折叠 Thinking / Tool 块)"]
    Overlay["InteractiveOverlay (Diff 审批卡片 / /tree 分支选择器 / /grants 列表)"]
    Ed["Editor (多行输入 + 斜杠补全 + 运行中 Steering / Follow-up)"]
    Status["StatusBar (Model · Sandbox · Branch · Token / Cache · 运行态)"]
  end

  subgraph Core["Tau Harness Core"]
    Agent["TauAgent + AgentControlQueue"]
    Store["JsonlSessionStore + SessionTracer + SessionGrantStore"]
  end

  Boot --> RT
  Boot --> TuiLayer
  RT --> Agent
  RT --> Store
  TuiLayer --> Agent
  TuiLayer --> Store

  classDef entry fill:#e0e7ff,stroke:#4f46e5,color:#1e293b
  classDef shared fill:#fef3c7,stroke:#d97706,color:#1e293b
  classDef ui fill:#e8f4fd,stroke:#3b82f6,color:#1e293b
  classDef core fill:#dcfce7,stroke:#16a34a,color:#1e293b
  class Boot entry
  class RT shared
  class Log,Overlay,Ed,Status ui
  class Agent,Store core
```

---

## 3. 新增与重构模块规划

```plaintext
packages/
├── agent/src/
│   └── runtime.ts               # 抽离公共装配：Env/Config/Provider/Tools/Skills/MCP/Extensions/Tracer/TauAgent 与优雅清理
└── cli/src/surfaces/
    ├── cli.ts                   # 入口分流（TTY 默认进 TUI，--plain 或非 TTY/管道走原 readline 降级实现）
    ├── tui.ts                   # 基于 pi-tui 的主循环、焦点管理、快捷键与 AgentEvent 渲染驱动
    └── tui/
        ├── status-bar.ts        # 底部常驻状态栏组件（Model / Mode / Sandbox / Branch / TTFT & Cache / 运行计时）
        ├── turn-view.ts         # 单轮对话组件（流式 Markdown、可折叠 Thinking / Tool 进度与耗时）
        ├── approval-prompt.ts   # 内联 Diff 审批组件（diff 渲染 + 方向键选择 Allow once / Allow session / Deny）
        └── tree-selector.ts     # 方向键漫游的交互式 /tree 分支切换器（基于 SelectList）
```

---

## 4. 核心交互与键盘协议设计

### 4.1 统一按键与焦点管理（根治 `Ctrl+C` 坑）
- 由 `pi-tui` 的 `ProcessTerminal` 统一接管 TTY Raw Mode，彻底移除手动 `suspendRawMode/restoreRawMode`；
- **按键约定**：
  - `Enter`：空闲时提交消息；运行中时默认作为 **Steering（立即纠偏）** 或按切换键作为 **Follow-up（排队顺延）**；
  - `Shift+Enter` / `Alt+Enter`：多行换行；
  - `Ctrl+C`：若当前有轮次在运行 → 调用 `agent.abort()` 中断当前轮次（不退出进程）；若处于空闲且输入框非空 → 清空输入；若空闲且输入框为空 → 连续两次或 `Ctrl+D` 触发优雅退出并执行 `mcpManager.closeAll()`；
  - `Ctrl+O`（或可配置快捷键）：切换展开/折叠思考链与工具详情。

### 4.2 内联 Diff 审批卡片（`ApprovalPrompt`）
- 当 `ApprovalHandler` 触发 L1（`write`/`edit`）或 L2（`bash`/`web_*`/`mcp__*`）审批时：
  - 将焦点从 `Editor` 临时切至 `ApprovalPrompt`（使用 `pi-tui` `SelectList`）；
  - 展示风险级别标签、目标路径或完整命令，并对文件写入/编辑使用 `diff` 库渲染彩色 unified diff 片段；
  - 选项与现有一致：`Allow once` / `Allow for this session`（仅当存在 `grantKey` 时显示）/ `Deny`；
  - 决策完成后立即销毁审批组件并将焦点归还 `Editor`。

### 4.3 交互式斜杠命令升级
- 保留现有全部斜杠命令：`/help`、`/tree`、`/checkout <id>`、`/compact`、`/tools`、`/history`、`/grants`、`/grants clear`、`/skills`、`/extensions`、`/mcp`、`/reload`、`/remember <note>`、`/stats`、`/exit`；
- 为 `Editor` 接入斜杠命令自动补全；
- `/tree` 无参数时直接弹出交互式 `TreeSelector`，支持上下键预览节点摘要并回车执行无损 `checkout`。

### 4.4 非 TTY / 管道安全降级
- 当 `!process.stdin.isTTY || !process.stdout.isTTY` 或显式传入 `--plain` / `TAU_PLAIN_CLI=1` 时，自动回退至原有零依赖 `readline` 模式，保证自动化脚本、管道输入（`echo "..." | pnpm dev`）与 CI 场景零破坏。

---

## 5. 验收标准与实现清单

### 验收标准
- `./node_modules/.bin/tsc --noEmit`、`./node_modules/.bin/vitest run` 与 `./node_modules/.bin/tsx evals/runner.ts --mock` 全部通过；
- 终端实机运行 `pnpm dev` 验证：
  1. 多行输入与粘贴多行代码不误触发提交；
  2. 流式输出思考链 + Markdown + 工具执行期间无屏闪、可正常鼠标向上回滚与复制；
  3. 运行中按 `Ctrl+C` 仅中止当前轮次而不杀死外层 `pnpm/tsx` 进程；
  4. 运行中输入内容可顺滑注入 Steering / Follow-up 且不与输出区打架；
  5. 触发 L1/L2 审批时内联弹出方向键选择的 Diff 审批面板，批准后恢复执行；
  6. `/tree` 弹出交互式分支选择器并可无损切换；
  7. `Ctrl+D` / `/exit` 以及管道 EOF 场景均正确执行 `mcpManager.closeAll()` 优雅退出。

### 实现清单
- [ ] 安装 `@earendil-works/pi-tui`（若仓库版本需锁定则核对实际导出）与 `diff`（及 `@types/diff`）
- [ ] 抽离 `src/surfaces/runtime.ts`，统一 CLI 与 TUI 的环境加载、Provider、工具、Skills、Extensions、MCP、Tracer 与释放生命周期
- [ ] 实现 `src/surfaces/tui/` 子组件（`status-bar.ts`、`turn-view.ts`、`approval-prompt.ts`、`tree-selector.ts`）与 `src/surfaces/tui.ts` 主入口
- [ ] 更新 `src/surfaces/cli.ts` 支持 TTY 自动进入 TUI 及 `--plain` / 非 TTY 降级，并新增 `pnpm tui` 显式脚本（可选）
- [ ] 为 `status-bar`、`approval-prompt`、`tree-selector` 与非 TTY 降级逻辑补充单元测试（使用模拟宽度校验 `render(width)` 输出无溢出/崩溃）
- [ ] 完成终端实机全流程验收，并同步更新 `docs/roadmap.md` 状态与 `CHANGELOG.md` `[Unreleased]` 区块
