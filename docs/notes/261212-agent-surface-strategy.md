# Agent 交互形态选型调研与 Tau Surface 发展决策

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-12 |
| **类型** | 架构决策与调研备忘（Architecture & Surface Strategy Note） |
| **状态** | `Adopted`（已采纳，作为 Tau `v0.3.0+` 交互层演进基线） |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261209-lightweight-webui.md](../features/261209-lightweight-webui.md) · [261209-cli-acp-remote-mcp.md](../features/261209-cli-acp-remote-mcp.md) · [261209-pi-tui-surface.md](../features/261209-pi-tui-surface.md) · [261203-electron-desktop-surface.md](../features/261203-electron-desktop-surface.md) |

---

## 1. 背景与核心决策（TL;DR）

在完成 Tau `v0.3.0` 前 6 项核心能力（Monorepo 分包、轻量 WebUI 与 Snapshot-First 控制面、多模型与多模态、Bash AST / Diff & Undo / Plan Mode、上下文 Pruner / `/context`、全局 `tau` CLI / `-p` 管道 / ACP 二期 / Remote MCP）后，项目面临一个关键架构分叉点：**是否继续投入研发基于 `pi-tui` 的交互式终端界面（TUI Surface），以及未来在 CLI、TUI、WebUI、Desktop 四种交互形态之间如何长期分配精力？**

结合对主流开源 Agent 项目的真实代码结构调研与个人工程投入产出评估，确立 Tau 的长期交互层策略如下：

1. **内核与协议优先（~65% 精力）**：智能循环、Fail-Closed 安全边界、上下文工程、扩展契约、Evals 与标准协议（ACP / MCP）永远是最高复利层；前端只做消费同一协议的薄层（Protocol-First）。
2. **押注单一主交互前端（Web 技术栈，~20–25% 精力）**：以 `@tau/web` 作为唯一持续打磨体感与白盒观测的主交互前端，并保持面向未来 Tauri 桌面薄壳与插件化 UI 槽位（Slot / Registry）的演进弹性。
3. **保留轻量 CLI + `-p` 管道底座（~5–10% 精力）**：覆盖脚本自动化、Unix 管道、CI 与非 TTY 兜底。
4. **专业桌面与多工作区生态走协议寄生**：通过 ACP v2 接入 Paseo / Orca / Zed 等专业宿主，**正式暂缓 `pi-tui`（TUI Surface）与自研 Electron 桌面端**，避免同时维护两套重交互前端带来的双写维护债。

---

## 2. 四种 Agent 交互形态核心对比

CLI、TUI、WebUI、Desktop 并非简单的替代关系，而是面向不同交互带宽与进程生命周期的四种 Surface：

| 维度 | Plain CLI（`readline` / `-p`） | 交互式 TUI（如 `pi-tui` / Ink） | WebUI（Browser SPA + 控制面） | Desktop（Electron / Tauri） |
| :--- | :--- | :--- | :--- | :--- |
| **不可替代的场景** | Unix 管道、CI/CD、脚本自动化、SSH 弱终端降级 | 本地单仓库高频深度编码、纯键盘流、零窗口切换 | 白盒观测、视觉 Diff 审阅、多模态图片粘贴、远程/多端访问 | 多工作区/多 Agent 编排工作台、原生 OS 通知、内置终端一体化 |
| **输入与输出分离** | 弱（流式输出与输入抢光标，raw mode 与 `SIGINT` 脆弱） | 强（底部独立多行编辑器 + 上方流式区） | 极强（天然独立 DOM 组件） | 极强（原生多面板/多窗口布局） |
| **富媒体与可视化** | 极弱（纯文本 / ANSI 染色） | 中（Markdown、ANSI Diff、状态栏；图片与图表受限） | 极强（树状分支、Context 图表、Diff 卡片、图文预览、插件面板） | 极强（同 WebUI + 本地 OS 原生能力） |
| **多会话与后台常驻** | 单会话、绑定终端进程 | 单会话、绑定终端（多开依赖 tmux / 多 tab） | 天然支持多会话 + 后台异步执行（刷新不中断） | 天然支持多会话 + Daemon 守护与托盘常驻 |
| **可脚本化 / 组合性** | **最强**（`-p`、stdin/stdout、JSON 输出、退出码） | 弱（需降级到 CLI 模式） | 中（依赖背后的 HTTP/SSE API） | 弱（依赖背后的 Daemon/CLI） |
| **工程与长期维护成本** | **极低** | **中–高**（跨终端、IME/CJK、粘贴与重排坑密集） | **中**（前后端状态同步、快照重连、构建链） | **极高**（跨平台打包签名、自动更新、OS 权限、窗口管理） |

### 2.1 Coding Agent 特有的 4 个交互分水岭

与普通 CLI 工具不同，Coding Agent 具有**长耗时、异步多步骤、人类随时介入（Human-in-the-Loop）**的特征：

1. **运行中插话（Steering / Follow-up）与安全中断**：Plain CLI 的 `readline` + raw mode 容易在流式刷屏和 `SIGINT` 进程组传播上出问题；TUI 与 WebUI/Desktop 在输入/输出物理隔离上天然占优。
2. **高危审批与多文件 Diff 审阅**：Plain CLI 线性输出易被刷屏；TUI 单键确认极快但长 Diff 仍受终端视口限制；WebUI/Desktop 最适合复杂 Diff 审阅、审批倒计时与异步多会话审批队列。
3. **白盒观测（Session Tree / Context Budget / Trace）**：终端适合单行状态栏或文本摘要（`/context`、`/stats`）；一旦涉及分支树可视化跳转、Token 堆叠分布与缓存命中趋势，浏览器 DOM 的表达带宽具有代差优势。
4. **TUI 自身的真实成本梯度**：
   - **L1 薄壳级（~350–500 行）**：复用现成内联差分库，仅做底部编辑器 + 状态栏 + 流式区；
   - **L2 产品好用级（~2,000–5,000 行）**：必须持续填平 CJK 宽字符与 IME 光标错位、iTerm2/Ghostty/WezTerm/Kitty/tmux 键位差异、Bracketed Paste 长文本折叠、原生滚动与鼠标复制冲突、窗口 Resize 重排等终端生态暗礁；
   - **L3 工作台替代级（10,000+ 行）**：等同维护一套完整的字符级 UI 框架。

---

## 3. 典型开源 Agent 交互架构调研

对四个代表性开源 Agent 项目的源码目录结构与公开架构进行了核查，它们在交互前端上的取舍高度分化，且背后逻辑清晰：

| 项目 | 交互形态选择 | 工程体量与实现特征 | 核心取舍逻辑 |
| :--- | :--- | :--- | :--- |
| **`pi`** | **All-in 自研内联 TUI**（无 WebUI / Desktop） | 独立渲染引擎包 `packages/tui/src`（~47 文件）+ 交互模式 `coding-agent/modes/interactive`（~67 文件，含 50+ 组件），采用内联差分渲染保留原生滚动 | 主动放弃浏览器与桌面端，把 100% UI 预算集中投入单一终端赛道，换取极致键盘流体验。 |
| **`hermes-agent`** | **Classic CLI + 独立现代 TUI + Electron Desktop** | Classic CLI 基于 `prompt_toolkit` + `rich` 保留默认；另建现代 `--tui` 前端（全仓 `*tui*` 相关文件 ~98 个，含多语言、worktree resume、gateway sidecar 等）与 `apps/desktop` | 并非低成本“天然自带”，而是依靠团队规模多轨并行维护，代价是双端甚至三端交互能力同步债。 |
| **`nanobot`** | **大型 WebUI + IM 多通道 Gateway（外加独立 TUI）** | `webui/` 约 **299 个文件**（Vite + React + TS + Tailwind + shadcn/ui，WebSocket 多路复用 + REST，构建产物预打包进 Python 包供零构建启动）；独立 `tui/` 也有 **135 个文件** | 主战场在 IM 多通道与 Web 控制台；真实文件数直观印证：每一套产品级前端（无论 Web 还是 TUI）都是百文件级独立工程。 |
| **`deepseek-harness`** | **插件化 WebUI + Tauri Desktop（不做重 TUI）** | `dsh-base`（Cordis 微内核）+ `dsh-web-app`（本地 Host、HTTP POST + 双 WebSocket、`window.__DSH_BOOT__` 注入动态客户端插件图）+ Tauri 壳监护内嵌 loopback 服务 | **写一套 Web 技术栈同时吃下 WebUI + Desktop 两端**，并支撑第三方插件动态挂载自定义 UI 面板——终端 TUI 无法承载插件化富交互工作台，因此果断不做重 TUI。 |

### 3.1 提炼出的核心工程规律

1. **单重心定律**：每一套成熟的交互前端都是 100–300 文件级别的持续工程。除大团队外，**同时维护“重 TUI + 重 WebUI”必然导致每一次内核演进（Diff 审批、Plan Mode、多模态、Context 透视、插件 UI）都要双写两遍前端，长期拖垮核心迭代速度**。
2. **Web 技术栈是通用/插件化 Agent 的最高杠杆**：一套 React/TS 前端可以同时服务浏览器 WebUI、远程/移动端访问以及 Tauri 桌面薄壳；更重要的是，随着 Agent 从纯终端编码迈向多模态、结构化审阅与插件化工作台，Web DOM 是唯一不触碰带宽天花板的载体，且在 AI 辅助编码下迭代效率显著高于调试终端兼容坑。

---

## 4. Tau 研发投入分配与架构拓扑

基于上述分析，确定 Tau 后续演进的精力分配原则与 Protocol-First 架构边界：

| 层次 | 投入占比 | 长期定位 |
| :--- | :--- | :--- |
| **Agent 内核与标准协议**（Loop / Safety / Context / Session / Extension / Evals / ACP / MCP） | **~65%** | 核心护城河与最高复利资产，跨项目 100% 可迁移。 |
| **Web 主交互前端（`@tau/web`）** | **~20–25%** | 唯一持续迭代体感与白盒观测的主前端；坚持 Protocol-First，前端零安全/业务逻辑。 |
| **轻量 CLI + `-p` 管道底座** | **~5–10%** | 自动化、CI、Unix 管道与非 TTY 场景的最小公约数底座。 |
| **交互式 TUI（`pi-tui`）** | **0%（暂缓）** | 保留设计文档，不背跨终端兼容与双写维护债。 |
| **自研重型 Desktop（Electron）** | **0%（暂缓）** | 重型多工作区桌面体验走 ACP 接入 Paseo / Orca；未来若确需独立安装包，仅考虑 Tauri 薄壳监护本地 `tau serve`。 |

```mermaid
flowchart LR
    subgraph Kernel["核心层与能力底座 (~65%)"]
        K1["@tau/ai · 多模型与多模态"]
        K2["@tau/core · Loop / Safety / Session / Pruner / Extensions"]
        K3["@tau/agent · Tools / Sandboxes / MCP / Config / SessionManager"]
        K1 --> K2 --> K3
    end

    subgraph Protocol["Protocol-First 控制面"]
        P1["Hono HTTP + Snapshot-First SSE"]
        P2["ACP v2 JSON-RPC 2.0 stdio"]
        P3["Direct In-Process Runner"]
    end

    subgraph Surfaces["交互层 Surface (~30-35%)"]
        S1["@tau/web 主前端\nWebUI · 体感与白盒观测 (~20-25%)"]
        S2["外部专业宿主\nPaseo / Orca / Zed (0% 维护)"]
        S3["轻量 CLI 底座\ntau -p 管道 / readline (~5-10%)"]
    end

    K3 --> P1 --> S1
    K3 --> P2 --> S2
    K3 --> P3 --> S3

    classDef kernel fill:#e8f1fb,stroke:#3b6ea5,color:#1a2b42
    classDef proto fill:#eef7ee,stroke:#3d7a4a,color:#1a3320
    classDef surface fill:#fdf3e7,stroke:#b86e24,color:#3d240a
    class K1,K2,K3 kernel
    class P1,P2,P3 proto
    class S1,S2,S3 surface
```

---

## 5. 后续演进方向与暂缓重启条件

### 5.1 Web 主前端的正确演进姿势（与插件化工作台能力同向复利）

在内核核心能力逐步收官后，持续迭代 `@tau/web` 既能直接提升 Tau 的日常使用体感，也能沉淀向插件化工作台（如 `deepseek-harness` 生态）迁移的工程肌肉记忆：

- **值得持续打磨的高价值方向**：
  1. **事件流状态机与 Human-in-the-Loop 体验**：Snapshot-First 断线恢复、流式排版质感、长耗时工具折叠与实时进度、清晰的 Diff 审批与 `ask_user` 澄清交互、错误分类与重试反馈；
  2. **插件化 UI 槽位（Slot / Registry）思维**：逐步将工具结果卡片、斜杠命令面板（如 `Cmd+K`）、状态栏徽章与侧边栏观测 Tab 抽象为声明式注册表，而不是把业务硬编码进单一组件；
  3. **白盒观测深度**：Session Tree 分支管理、Context Budget 拆解、Prompt Cache 命中趋势与回放调试。
- **在 Tau 中明确克制的边界**：
  - 不自研重型 IDE 文件编辑器（如内嵌完整 Monaco 工作区）、不堆砌复杂多主题皮肤引擎、不陷入 Electron 打包签名与自动更新泥潭。

### 5.2 暂缓特性的重启触发条件（Re-evaluation Triggers）

- **重启 `pi-tui`（[261209-pi-tui-surface.md](../features/261209-pi-tui-surface.md)）**：仅当出现持续数周的“无浏览器 / 纯 SSH / 裸终端高频长会话编码”刚需时，严格按 L1 薄壳（~350–500 行封顶，仅做底部编辑器 + 状态栏 + Steering/审批防冲突）启动。
- **重启桌面端（[261203-electron-desktop-surface.md](../features/261203-electron-desktop-surface.md)）**：仅当需要脱离浏览器标签页或分发独立桌面包时，优先采用 **Tauri 薄壳 + 监护本地 `tau serve`** 方案（100% 复用 `@tau/web`），不另起一套桌面 UI 代码。
