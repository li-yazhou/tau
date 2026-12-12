# 特性设计：WebUI 布局与交互体验改版升级（对齐 DeepSeek Harness 范式）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-12 |
| **状态** | `Done`（已完成并完成多视口浏览器实机验收） |
| **对应知识层** | L6（Web 主前端体验与信息架构） |
| **预计增量** | 纯前端重构（`@tau/web`，后端控制面 0 接口改动，零新增重型依赖） |
| **关联文档** | [roadmap.md](../roadmap.md) · [261209-lightweight-webui.md](./261209-lightweight-webui.md) · [261212-agent-surface-strategy.md](../notes/261212-agent-surface-strategy.md) · [261212-v0.3.0-verification-report.md](../notes/261212-v0.3.0-verification-report.md) |

---

## 1. 背景与动机

在 `v0.3.0` 完成全量实机与人工走查（见 [261212-v0.3.0-verification-report.md](../notes/261212-v0.3.0-verification-report.md)）并确立「Protocol-First + Web 主前端 + 轻量 CLI 底座 + ACP 接入 Paseo / Orca」的 Surface 战略（见 [261212-agent-surface-strategy.md](../notes/261212-agent-surface-strategy.md)）后，`@tau/web` 已从早期的内部调试面板演进为 Tau 唯一持续打磨的自建主交互前端。

当前 WebUI 暴露出若干影响日常沉浸感与窄屏可用性的结构性瓶颈：
1. **顶栏过载与顶部抽屉挤压**：`TraceDrawer` 顶栏同时承载连接态、`Code/Plan`、模型选择、Tasks、授权、Context%、TTFT、Tokens、Cache 与 Trace 按钮（10 项控件），窄视口容易拥挤换行；展开 Trace 时从顶部向下推挤对话区，割裂阅读上下文。
2. **表面层级偏重（框套框）**：浅灰主画布叠加白侧栏、白顶栏、白通栏底栏与带边框白卡的助手回复，边框与卡片层级偏重，阅读信噪比不够通透。
3. **左侧栏空间错配**：高频的会话列表被限高在 `max-h-44`，下半截长期被低频的 `Tree` 会话分支树占据；侧栏只有展开/完全消失两种形态，缺少窄图标轨。
4. **空闲态与审批态割裂**：空会话时提示盒在中部、输入框钉在底部；出现审批卡时与底部输入框上下堆叠，需要额外黄色警示条防止用户误发消息。

本特性借鉴 DeepSeek Harness WebUI 的成熟布局与交互范式，在**保持 Tau 轻量、零新增重型依赖、后端控制面零改动**的前提下，对 `@tau/web` 进行一次聚焦的信息架构与视觉体验升级。

---

## 2. DeepSeek Harness 布局精髓与 Tau 现状对标

| 维度 | DeepSeek Harness 范式 | Tau 当前现状 | 改版目标 |
| :--- | :--- | :--- | :--- |
| **表面层级与色彩** | 纯白主画布 `#FFFFFF` + 极浅灰侧栏 `#F9FAFB`；`0.5px` 极轻分割线；助手回复去框通栏排版；用户气泡采用柔和浅蓝灰 `#EDF3FE` 配深字 | 浅灰画布 + 白侧栏 + 白卡片助手回复（框套框）+ 纯黑用户气泡 | 反转主次，让纯白阅读画布最干净通透，显著降低视觉噪音 |
| **三栏页面骨架** | `左 Sidebar (可折叠为 56px 图标轨)` \| `中 Chat (居中阅读列)` \| `右 Panel (独立右栏/抽屉)` | 两栏布局 + 顶部向下推挤的 `TraceDrawer` | 引入独立右侧 **Inspector 面板**（默认收起，窄屏转悬浮抽屉），彻底解放顶栏与对话高度 |
| **顶栏瘦身与动线归位** | 顶栏极简（仅标题 + 少量全局/面板图标）；模式、模型与附件收进输入框底部工具条；Token / Context 指标下沉至输入框下方极简状态栏 | 顶栏塞入 10 个控件，发指令前需在顶栏与底栏间往返扫视 | 按人眼动线重新分配控件：发指令决策全在输入框内完成 |
| **悬浮输入框 + 上下 Dock** | 悬浮大圆角卡片（`R24–28` + 柔影 + 顶部透明到白渐变遮罩，比对话列略宽托底）；上方停靠紧凑 `TodoDock`，下方停靠 `Stats + ContextMeter` | 通栏 `border-t` 底栏；Todos 深藏在 Trace 抽屉内 | 对话流从悬浮输入卡后自然滑过；任务进度与上下文水位随时可见 |
| **空闲态（Hero Phase）** | 无消息时 Logo + 欢迎标题 + 同一悬浮输入框整体居中，首条消息后无缝沉底（不卸载输入框 DOM） | 空会话中间白盒 + 底部孤立输入框 | 同一 Composer 随会话状态在 Hero 居中态 / 对话底吸态间自然切换 |
| **左侧栏与过程流** | 侧栏专注会话列表 + 独立「新建」按钮 + 底部 Footer；思考链与工具调用以 `24px` 级紧凑 `DisclosureRow` 呈现 | 左侧栏一半空间被 `Tree` 占据；过程块套多层圆角盒 | `Tree` 迁入右侧 Inspector；对话过程流收紧为轻量单行按需展开 |

---

## 3. 目标布局与组件拓扑

```mermaid
flowchart LR
  subgraph Shell["@tau/web 三栏工作台布局"]
    Left["左侧栏 Sidebar (268px / 56px 图标轨 / 窄屏抽屉)"]
    Center["中央纯白对话画布 (TopBar + ChatFlow + Sticky Composer)"]
    Right["右侧 Inspector 面板 (360px / 窄屏抽屉，默认收起)"]
  end

  subgraph LeftItems["左侧栏分区"]
    Brand["黑白鹦鹉螺 TAU HARNESS + 折叠钮"]
    NewBtn["通栏 + 新建会话按钮"]
    Sessions["全高会话列表 (运行点/审批标/时间)"]
    Foot["吸底 Footer (工作区名 + 版本)"]
  end

  subgraph CenterItems["中央对话区 (阅读列 760px / 输入卡 792px)"]
    TopBar["极简顶栏 52px (标题 + 状态徽章 + Inspector 开关)"]
    Flow["去框化助手 Markdown + 浅蓝用户气泡 + DisclosureRow"]
    HeroOrDock["Hero 空闲居中态 / 悬浮 Composer + TodoDock + StatusDock"]
    Takeover["Approval / AskUser Takeover 悬浮卡"]
  end

  subgraph RightItems["右侧 Inspector 三分 Tab"]
    TabOverview["概览: Context Budget + Compact + Stats + Tool 耗时"]
    TabTree["分支: Tree 树状分支 + Checkout + ToolRes 精简"]
    TabSafety["安全: Session Grants 撤销 + Backups 写前快照恢复"]
  end

  Left --> LeftItems
  Center --> CenterItems
  Right --> RightItems

  classDef shell fill:#f1f5f9,stroke:#64748b,color:#0f172a
  classDef col fill:#e8f4fd,stroke:#3b82f6,color:#0f172a
  classDef detail fill:#ffffff,stroke:#cbd5e1,color:#334155
  class Left,Center,Right col
  class Brand,NewBtn,Sessions,Foot,TopBar,Flow,HeroOrDock,Takeover,TabOverview,TabTree,TabSafety detail
```

---

## 4. 视觉与交互设计细则

### 4.1 语义设计令牌（Semantic Design Tokens）
在 `packages/web/src/index.css` 统一沉淀语义 CSS 变量（亮色优先，同时为未来暗色主题预留零返工扩展位）：
- **表面层级**：
  - `--tau-bg-canvas`: `#ffffff`（主对话画布）
  - `--tau-bg-sidebar`: `#f9fafb`（左侧边栏与 Inspector 面板）
  - `--tau-bg-surface`: `#ffffff`（悬浮输入卡、Inspector 卡片）
  - `--tau-bg-user-bubble`: `#edf3fe`（用户消息气泡，文字 `#0f172a`）
  - `--tau-bg-subtle`: `#f4f6f8`（代码/展开块底色、次级胶囊）
- **边界与阴影**：
  - 平面分割线统一采用极轻边框（`rgba(15, 23, 42, 0.08)`，等价于视觉发丝线）；
  - 悬浮输入卡与浮层采用柔和多层阴影（`0 2px 12px rgba(15, 23, 42, 0.06), 0 0 0 1px rgba(15, 23, 42, 0.08)`），避免生硬边框。
- **列宽与圆角**：
  - 对话阅读列：`max-w-[760px]`；
  - 悬浮输入卡：`max-w-[792px]`（比阅读列宽出 `32px` 形成视觉托底），圆角 `24px`；
  - 用户消息气泡：`max-w-[78%]`，圆角 `20px`；
  - 上下 Dock 卡片（`TodoDock` / 审批卡）：圆角 `16px–20px`。

### 4.2 响应式与断点纪律
- **桌面宽屏（`>= 1100px`）**：三栏并行展示；左侧栏展开 `268px`（可折叠为 `56px` 图标轨），右侧 Inspector 展开 `360px`（默认收起）。
- **中等视口（`768px – 1099px`）**：左侧栏默认收起为 `56px` 图标轨（可手动展开）；右侧 Inspector 改为绝对定位右浮抽屉（`z-40` + 轻阴影），不挤压中央阅读列。
- **窄视口（`< 768px`）**：左侧栏与右侧 Inspector 均转为覆盖式抽屉 + 半透明遮罩，彻底消除窄屏控件重叠与按钮竖排折行。

---

## 5. 分阶段实施方案

### Phase 1：骨架重塑与视觉焕新（最高体感收益）
- [x] **全局表面与 CSS 变量**（`packages/web/src/index.css`、`App.tsx`）：切换为纯白画布 + `#F9FAFB` 侧栏 + 三栏 Flex/Grid 骨架 + 响应式断点与抽屉遮罩。
- [x] **极简顶栏 `TopBar.tsx`**：高 `52px`，空白会话隐藏底线；左置当前会话标题与微状态点（运行中/断线重连），右置待审批/授权快捷徽章与 Inspector 面板开关。
- [x] **右侧 `InspectorPanel.tsx`**（取代原顶部下拉 `TraceDrawer.tsx`）：提供「概览（Context Budget + 一键 Compact + Stats + Cache 趋势 + Tool 耗时）｜分支（Tree + Checkout + ToolRes 过滤 + Compact）｜安全（Session Grants + Backups Undo）」三个 Tab，支持点击外部状态胶囊直达对应 Tab。
- [x] **左侧栏 `Sidebar.tsx` 升级**：
  - 保留黑白鹦鹉螺 + `TAU HARNESS` 标识，右侧放折叠按钮；
  - 支持 `268px` 完整态与 `56px` 窄图标轨平滑切换；
  - 独立通栏「`+ 新建会话`」按钮 + 全高自由滚动会话列表 + 吸底 Footer（工作区名 + 版本号）。
- [x] **悬浮 `Composer.tsx` + Hero 居中态 + 上下 Dock**：
  - 悬浮 `rounded-[24px]` 卡片 + 顶部 `bg-gradient-to-t from-white` 渐隐遮罩；
  - 底部工具条内置：左「图片上传 `+` / `Code & Plan` 胶囊」，右「模型 Profile 下拉 / `32×32` 圆形发送或停止钮」；
  - 运行中在卡片顶部浮出紧凑 `Steering / Follow-up` 切换胶囊；
  - 上方挂载可折叠 `TodoDock`（`todos.length > 0` 时自动显示），下方挂载极简 `StatusDock`（微型 `ContextMeter` 圆环 + `Ctx %` + `Tokens` + `TTFT` + `Cache %`）；
  - 无消息时共享同一 Composer 呈 **Hero 居中态**（鹦鹉螺图标 + 标题 + 输入卡 + 快捷提示胶囊），首条消息后无缝沉底。
- [x] **审批 / 提问 Takeover**（`ApprovalCard.tsx`、`AskUserCard.tsx`）：存在待审批或提问时直接接管悬浮输入卡区域，卡片底部保留轻量「切换为 Steering / Abort」切换入口。

### Phase 2：对话流细节与交互打磨
- [x] **去框化消息排版**（`MessageList.tsx`）：助手回复去边框直接排布于纯白画布（hover 显示轻量复制钮）；用户气泡改为 `#EDF3FE` 浅蓝灰配深石板字。
- [x] **`DisclosureRow` 风格过程流**（`MessageList.tsx`）：将 `ActivityCollapse` 与 `LiveActivityPanel` 重构为 `24–28px` 单行可展开条目（思考行 + 逐条工具行，点击单条展开 `IN/OUT` 详情），降低长任务过程视觉噪音。
- [x] **交互细节增强**：
  - 向上滚动浏览历史时，在输入框上方右下角浮出 `32×32` 圆形「回到底部」按钮；
  - 左侧栏边缘拖拽调宽（`240–380px`，rAF 节流 + localStorage 记忆）；
  - 审批卡片支持 `Esc` 快捷拒绝（焦点不在输入框时）。

---

## 6. 已确认设计取舍（ADR）

以下 3 个关键取舍已按推荐方案确认并作为本改版硬约束：

| 编号 | 议题 | 备选方案 | 已采纳方案与理由 |
| :--- | :--- | :--- | :--- |
| **Q1** | **主题策略** | **A. 专注极致亮色**（同时抽离语义 CSS 变量）<br>B. 本次同步实现亮/暗双主题切换 | **采纳 A**：与当前黑白鹦鹉螺视觉体系高度契合，避免 Shiki 代码高亮与 Diff 双色系调试拉长工期；语义变量先行后，未来补暗色零返工 |
| **Q2** | **会话分支树（Tree）位置** | **A. 迁入右侧 Inspector「分支」Tab**<br>B. 保留在左侧栏，以顶部 Tab 在「会话 / 分支」间切换 | **采纳 A**：左侧栏 100% 专注跨会话导航，右侧栏统一承接当前会话的白盒透视（Context / Tree / Safety），心智模型最干净 |
| **Q3** | **审批卡片交互** | **A. Takeover 接管输入区**（保留「切换为 Steering / Abort」小入口）<br>B. 维持现状，审批卡与输入框上下并排 | **采纳 A**：彻底消除用户误发消息干扰审批的痛点，聚焦 Diff 审查，同时保留逃生通道 |

---

## 7. Non-Goals（防膨胀边界）

保持 `@tau/web` 精炼可控，本改版明确**不做**：
1. 不引入多窗格分屏停靠引擎（如 DockKit）或内嵌伪终端 / 浏览器预览面板。
2. 不引入重型富文本编辑器（如 Lexical / ProseMirror）；继续使用原生受控 `<textarea>` 与剪贴板图片粘贴。
3. 不引入复杂插件 Slot 运行时系统或完整 i18n 国际化框架。
4. 不改动后端 REST / SSE 协议契约（所有数据复用现有 `SessionSnapshot`、`/context` 与 `/backups` 接口）。

---

## 8. 验收标准

1. **静态与构建门禁**：
   - `./node_modules/.bin/tsc -b && ./node_modules/.bin/tsc --noEmit -p tsconfig.check.json` 通过；
   - `./node_modules/.bin/vitest run` 全绿；
   - `pnpm web:build` 通过，零类型错误与资源警告。
2. **浏览器实机走查**（桌面宽屏 `1440×900`、中屏 `1024×768`、窄屏 `640×800`）：
   - Hero 空闲态 → 首条消息发送后无缝过渡到对话底吸态；
   - 左侧栏展开 / `56px` 图标轨折叠 / 窄屏抽屉覆盖均无溢出与遮挡；
   - 输入框底部切换 `Code/Plan`、切换模型 Profile、粘贴图片、运行中 Steering/Follow-up 与 Abort 全链路正常；
   - 右侧 Inspector 三 Tab（Overview + Compact / Tree + Checkout / Safety + Undo）切换与数据联动正常；
   - 审批 Takeover Diff 展开/折叠与确认生效，且可切回 Steering/Abort。

---

## 9. 落地模块、实机验收与关键工程坑点

### 9.1 落地文件清单
- 新增：`packages/web/src/components/TauNautilusIcon.tsx`（复用黑白鹦鹉螺矢量标）、`packages/web/src/components/TopBar.tsx`（极简顶栏）、`packages/web/src/components/InspectorPanel.tsx`（右侧三 Tab 检视面板：概览 / 分支 / 安全）。
- 重构：`packages/web/src/index.css`（语义 CSS 变量与柔和多层阴影）、`packages/web/src/App.tsx`（三栏骨架、Hero 居中态、状态提升与拖拽调宽）、`packages/web/src/components/Sidebar.tsx`（`268px` 展开 / `56px` 图标轨 / 窄屏抽屉）、`packages/web/src/components/Composer.tsx`（悬浮卡 + 工具条 + `TodoDock` + `StatusDock`）、`packages/web/src/components/ApprovalCard.tsx` & `AskUserCard.tsx`（Takeover 悬浮接管 + `Esc` 快捷键 + 逃生入口）、`packages/web/src/components/MessageList.tsx`（去框化回复 + 浅蓝用户气泡 + `DisclosureRow` + 回底按钮）。
- 移除：`packages/web/src/components/TraceDrawer.tsx`（职责由 `TopBar` + `InspectorPanel` 承接）。

### 9.2 门禁与实机走查结果
- **静态与构建门禁**：`tsc -b` + `tsc --noEmit -p tsconfig.check.json`、`packages/web` TypeScript + Vite 构建、`vitest run`（23 文件 144 测试）全绿。
- **多视口浏览器走查**：
  - `1440×900` 桌面宽屏：Hero 空闲态居中对齐、`268px ↔ 56px` 图标轨切换、右侧 `360px` Inspector 三 Tab 切换与 `StatusDock` 联动跳转、历史会话去框化排版与 `DisclosureRow` 逐条展开/收起全部通过；
  - `1024×768` 中屏：TopBar 无重叠，Inspector 自动转为右浮抽屉不挤压对话列；
  - `640×800` 窄屏：侧栏自动收为左上角菜单抽屉，TopBar / Composer 工具条 / `StatusDock` 均无溢出与异常折行；全程无控制台错误与异常 4xx/5xx 请求。

### 9.3 工程细节与修复记录
- **原生 `<select>` 长模型名裁剪**：首轮走查发现 `main · deepseek-v4.1-flash:1017` 在窄宽 `<select>` 下会裁剪末尾版本号与系统下拉箭头；改为 `appearance-none` + 放宽桌面上限至 `max-w-[280px]` + 右侧独立 `ChevronDown` 指针穿透图标，保证长模型名优雅截断且箭头常显。
- **上下文状态单源同步**：将 `contextBudget` 拉取与刷新提升至 `App.tsx`，使底部 `StatusDock` 环形水位与右侧 `InspectorPanel` 共享同一份数据，切换会话、切模型或执行 `Compact` 后同步更新且避免重复请求。
- **磁盘恢复会话的统计展示**：离线重启后从磁盘加载的历史会话内存 `stats` 初始为 0，`StatusDock` 在 `totalTokens === 0` 时自动隐藏 `Tokens / TTFT / Cache` 仅显示实时估算的 `Ctx %` 与分支节点数，避免展示无意义的 `0 tok`。
