# RFP-0001：基于 Electron 的桌面端界面（Desktop Surface）可行性与时机评估

| 字段 | 内容 |
| :--- | :--- |
| **编号** | RFP-0001 |
| **状态** | `Deferred`（已决策暂缓） |
| **投入优先级** | **低（P3）** |
| **目标触发时期** | 核心特性与控制面协议稳固，且出现明确桌面原生刚需之后 |
| **关联文档** | [roadmap.md](../roadmap.md)、[architecture.md](../architecture.md)、[261204-paseo-acp-integration.md](../features/261204-paseo-acp-integration.md) |

---

## 1. 背景与问题

在规划 `tau`（$\tau = 2\pi$，面向个人“学习沉淀 + 实战干活”的定制化 TypeScript Agent Harness）的演进路线时，需评估 **基于 Electron 开发桌面 GUI** 在整个 Agent 开发技术栈中的定位、当前投入的 ROI，以及若未来需要做它，最合适的介入时期。

---

## 2. 决策结论

1. **现阶段不投入 Electron 桌面端**，标记为**低优先级（Deferred）**。
2. **坚持“Surface 薄客户端”原则**：短期通过 **标准 ACP Surface 接入 Paseo**（见 [261204-paseo-acp-integration.md](../features/261204-paseo-acp-integration.md)）直接获得多端工作台能力，同时用 **CLI + 本地轻量 Web UI** 覆盖独立调试需求，把研发精力聚焦在核心引擎与协议底座上。
3. **仅在触发明确桌面原生刚需或需要脱离 Paseo 独立分发时按需启动**：直接复用 Headless 控制面与 Web UI 作为渲染层，以极薄的 Electron 壳补齐桌面原生能力。

---

## 3. Electron 在 Agent 全套技术栈中的定位

从现代 Coding Agent 的典型四层工程架构来看，Electron 处于最外层的 **Surface（交互面）**，并非 Agent 核心能力的必需依赖：

```text
  [4] Surface（交互面）       ← CLI / TUI · Web UI · IDE 插件 · Electron 桌面端 · IM Bot
        │  (REST / SSE / WebSocket / JSON-RPC)
  [3] Control Plane（控制面） ← 多会话管理 · 队列与中断 · 异步审批(HITL) · 认证与沙箱调度
        │
  [2] Harness Core（引擎层）  ← Agent Loop · Context/压缩 · 工具编排 · Skills/MCP · 子 Agent · 可观测
        │
  [1] Model & Tools（底座）   ← LLM Provider 适配 · 文件/检索/命令执行器
```

行业主流形态普遍采用 **“一套 Core + Control Plane 驱动多个 Surface”**：
- **Claude Code / OpenCode**：以 CLI/TUI 为主战场，待控制面与协议稳固后再向桌面端或 IDE 延伸。
- **Codex App / Cursor / Windsurf**：以 Electron（或 VS Code Fork）为主工作台，核心价值在于将编辑器 Diff、多 Agent 并行工作树（worktree）、内嵌终端与审批卡片融合在同一窗口中。

**核心工程原则**：把任意 Surface（CLI / Web / Electron）保持为可替换的薄客户端，将所有有状态、高复杂度的逻辑沉淀到 Harness Core 与 Control Plane。这与 `tau` 现有的 `src/core/` 与 `src/surfaces/` 单向解耦约束完全一致。

---

## 4. 现阶段 ROI 分析（为何当前暂缓）

1. **与当前最大杠杆点错位**
   - 路线图中的核心特性（ACP 接入、Skills/Memory、MCP、只读检索与子 Agent、沙箱与多会话异步审批、可观测与 Evals）每项仅需约 300–550 行核心代码，即可带来 Agent 能力的质变。
   - 过早引入 Electron 会将大量精力转移到主/渲染进程 IPC、双端构建配置、窗口生命周期、打包签名及内存占用等“桌面前端基建债”上，偏离当前学习与实战主线。
2. **控制面与事件协议尚未定型**
   - 当前 [server.ts](../../src/surfaces/server.ts) 仍处于单会话基础阶段；多会话调度、异步审批挂起/恢复（HITL）、子 Agent 进度事件流、TTFT/Token Trace 尚在演进期。在协议未稳固前开发自研桌面客户端，会导致反复返工。
3. **Paseo（经 ACP）与本地 Web UI 可低成本覆盖绝大多数 GUI 收益**
   - 接入 Paseo 后可直接复用其成熟的 Desktop / Mobile / Web 多端工作台、Worktree 隔离与审批卡片；而在自托管场景下，将 `server.ts` 升级为多会话 HTTP/SSE 控制面并挂载轻量 Web UI（`http://127.0.0.1:3030`），也能零打包获得 Markdown 渲染、Diff 视图、会话树（`/tree`）可视化与异步审批交互。

---

## 5. 启动触发条件（何时才值得做）

仅当日常使用 `CLI + 本地 Web UI` 遇到以下**纯浏览器无法解决或体验明显受限**的桌面原生刚需时，重新激活本 RFP：

- **全局热键与菜单栏常驻**：需要在任意应用中通过快捷键（如 `Cmd+Shift+T`）或系统托盘随时唤起 `tau`。
- **系统级通知与后台长任务交互**：子 Agent 或长任务需要审批/完成时，通过原生桌面通知提醒并一键跳转处理。
- **深度桌面工作台集成**：原生多工作区目录选择器、文件拖放、内嵌伪终端（`xterm.js + node-pty`）与对话界面深度联动。
- **面向非技术用户的产品化分发**：需要打包为 `.dmg` / 安装包，实现免终端一键启动。

---

## 6. 渐进式演进路线与选型备忘

| 阶段 | 界面形态 | 核心目标 |
| :--- | :--- | :--- |
| **当前与近期** | CLI + Paseo（via ACP） | 打通标准 ACP Surface 接入 Paseo，借力成熟多端工作台，同时专注打磨 Skills、MCP、检索、韧性护栏与子 Agent。 |
| **自托管控制面特性落地后** | Headless Control Plane + 轻量 Web UI | 固化 REST + SSE 协议、多会话管理与异步审批；Web UI 作为未来桌面端渲染层，**代码 100% 复用**。 |
| **远期（按需）** | 薄壳 Electron（仅在触发第 5 节刚需时） | 主进程托管本地 `tau` 控制面子进程，渲染进程复用 Web UI，仅补充热键、托盘、原生通知等系统桥接。 |

**选型备忘（Electron vs Tauri）**：
- 若未来确需套壳，虽然 Tauri 在包体积与内存占用上更具优势，但 `tau` 为纯 TypeScript + Node 24 技术栈；**Electron 可直接复用 Node 运行时托管 `tau` 内核，无需引入 Rust 工具链**，对个人维护者而言综合开发与维护 ROI 更高。

---

## 7. 对当前开发的架构约束

本 RFP 暂不安排排期，但在推进路线图各特性时应守住以下边界，确保未来零成本平滑接入：
- 严禁在 `src/core/`、`src/session/`、`src/tools/` 中耦合任何终端 TTY 或浏览器专属逻辑。
- 在升级 `server.ts` 多会话控制面时，确保会话列表、流式事件、中断（Abort）与异步审批（HITL）均通过标准 HTTP + SSE 契约暴露。
