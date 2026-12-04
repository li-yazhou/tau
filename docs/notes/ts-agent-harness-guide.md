# TS Agent 研发学习路线与 6 层知识体系

> 来源整理自对话《后端转全栈的 TS 与架构之道》（[公开分享链接](https://share.gemini.google/n16wP0SD56TY)），面向有多年后端经验、计划通过手写 `nano-pi` 切入 TS Agent Harness 研发的工程师。

---

## 一、学习策略：把“管理页面”与“Agent 研发”彻底拆开（2:8 分配）

主流开源 Coding/General Agent（Pi、OpenCode、DeepSeek Harness 等）本质上不是“前端 UI 应用”，而是用 TypeScript 编写的**系统软件与运行时基础设施（Agent Runtime / Control Plane）**。它们涉及的插件微内核、持久化状态机、事件溯源、子进程与沙箱隔离、流式协议，与后端工程底蕴高度重合。

建议按 **2:8** 分配精力：

- **管理页面（20% 精力，拆掉黑盒即可）**：无需深挖 CSS 布局或 UI 组件库底层。消除黑盒感只需掌握三件事：**理清项目目录与路由入口、看懂请求层到页面状态的数据流、熟练用 Chrome DevTools（Network + React/Vue DevTools）定位问题**。其余交给 AI 生成，重点守住 API 契约与架构边界 Review。
- **TS Agent Harness 研发（80% 精力，当成一门新后端语言去深挖）**：重点攻克 Node.js / Bun 服务端运行时、框架级类型契约与可扩展架构，积累 AI 时代的 Agent 基础设施研发能力。

---

## 二、对标三大开源 TS Agent 项目

按由简到繁的顺序拆解这三个项目，可以覆盖 TS Agent Harness 的三种典型架构范式：

| 项目 | 运行时与定位 | 核心架构亮点 | 最值得后端转入者提取的设计模式 |
| :--- | :--- | :--- | :--- |
| **Pi / Pi Durable** | Node / Bun / Cloudflare，轻量级可持久化 Harness | 极简核心数据流；Pi Durable 将有状态组件外部化，支持每步 Checkpoint 崩溃恢复、可插拔存储（Memory/SQLite/JSONL）、并发分支会话、工具热更新与后台上下文压缩 | **Workflow / Durable Execution 思想**（类似 Temporal 的状态持久化与恢复）、极简 Agent Loop 的边界划分 |
| **OpenCode** | TypeScript on Bun，终端优先的 Agent 控制面 | 生产级工程闭环：原生集成 LSP 代码诊断、MCP 生态、多子 Agent 协作（Plan/Build/Explore），并提供 `opencode serve` 暴露 OpenAPI 与 JS/TS SDK | **Control Plane 与 UI 解耦**（Headless Server + 多端客户端）、LSP/MCP 协议接入、高并发 Bun 工具链实践 |
| **DeepSeek Harness (dsh)** | Node.js / pnpm，高度可插拔的“组装工厂” | 基于 Cordis 插件微内核实现“Everything is a Plugin”；所有模块通过 Seam（接缝）与可逆生命周期注册/卸载；通过 YAML Profile 叠加配置；为命中 Prompt Cache 保持 System Prompt 绝对不可变 | **微内核与 IoC/DI 架构**（服务注册、可逆副作用清理）、配置覆盖机制、Append-only 会话日志与面向缓存友好的上下文工程 |

---

## 三、3 阶段切入路线

1. **阶段 1：用后端视角速通 TS 运行时（1–2 周）**
   - 跳过浏览器和前端框架教程，直接基于 Node.js 22+ 或 Bun 练习异步流（`AsyncIterable`）、`AbortSignal` 级联取消、子进程/PTY 封装、Zod 校验与 pnpm Monorepo 配置。
   - 补齐泛型约束、可辨识联合类型（Discriminated Unions）、映射类型和 `declare module`（模块扩展）这几块框架级类型能力。
2. **阶段 2：“先造轮子，再读源码”（3–4 周）**
   - **第一步（动手写 `nano-pi`）**：不依赖大框架，用 1,000–1,500 行纯 TS 手写迷你 Coding Agent（见 [nano-pi-design.md](../archive/nano-pi-design.md)），覆盖 LLM 流式输出、Tool Calling 循环、Zod 参数校验、四件套工具、JSONL 树状持久化与中途打断恢复。
   - **第二步（精读 OpenCode）**：重点看 `serve` 控制面架构、会话状态管理、权限审批流以及 MCP/LSP 如何接入主循环。
   - **第三步（拆解 DeepSeek Harness）**：重点研究 Cordis 插件微内核（模型/沙箱/存储/循环全插件化）以及 Prompt/Context 的分层组装与缓存策略。
3. **阶段 3：双向反哺**
   - 将插件封装、MCP Server、工具热加载或持久化状态机应用到公司内部 Agent 改造中；同时借由对 TS 工程化、类型契约与异步流的透彻理解，将原本黑盒的管理页面彻底白盒化。

---

## 四、TS Agent 6 层知识体系梳理

面向工程落地的 TypeScript Agent 知识体系，按依赖层次和职责边界拆解为 **6 大核心层级**，核心原则是**“单向分层 + 状态闭环”**：

### 第一层：TS 语言契约与服务端运行时基座
- **契约级 TypeScript 能力**：
  - 严格工程护栏：`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`。
  - 协议与状态建模：可辨识联合类型与穷尽检查、泛型约束与映射类型事件总线、模块扩展（`declare module`）。
- **异步流与操作系统交互**：
  - 异步控制原语：Event Loop 调度、Web Streams（`ReadableStream` / `TransformStream`）、`AsyncGenerator` 消费背压、全链路 `AbortController` / `AbortSignal` 级联取消。
  - 进程与终端控制：`child_process` 进程组终止（防孤儿进程泄漏）、伪终端（PTY）、stdio 管道通信与文件监听。
- **现代 TS 工程工具链**：Node.js 22+ / Bun 选型、ESM/CJS 互操作、pnpm workspace Monorepo、`tsup` / `esbuild` / `bun build --compile`。

### 第二层：模型协议与流式适配层
- **厂商无关的统一协议**：抽象统一的 `Message`、`ContentBlock`（文本、思考链、工具调用、工具结果、多模态）与归一化 `LLMStreamEvent`，支持同会话热切换模型。
- **流式解析与结构化输出**：SSE 分帧、Tool Call 参数增量 JSON 拼接与容错修复（Partial JSON Parsing）、Schema 约束的 Structured Outputs。
- **稳定性与成本工程**：多模型路由与 429/529 指数退避重试、Token 实时计量、**Prompt Cache 命中优化**（静态 System Prompt 与工具定义前缀字节级不可变）。

### 第三层：Agent 核心循环与状态编排引擎
- **多轮执行循环（Agent Loop）**：管理“推理 → 解析工具调用 → 并发/串行调度 → 收集结果 → 再推理”，内置最大步数熔断、死循环检测与异常自愈。
- **人机协同与动态控制面**：
  - **Steering（运行中纠偏）**：长耗时工具执行期间插入新指令，跳过未执行工具并自动补齐合成 `tool_result`。
  - **审批挂起（Human-in-the-Loop）**：高危操作前暂停状态机、序列化上下文等待确认并原地恢复。
- **多 Agent 与持久化执行（Durable Execution）**：子 Agent 委派（Plan / Build / Explore）与上下文隔离；Checkpoint 持久化与崩溃断点续跑。

### 第四层：上下文工程与记忆持久化层
- **会话存储与树状结构**：Append-only 树状日志（`id` + `parentId`），支持无损回退、分叉探索与审计溯源，底层可插拔适配 JSONL / SQLite / Postgres。
- **上下文生命周期与防爆机制**：滑动窗口裁剪与超限自动摘要压缩（追加 `compaction` 节点截断回溯）；工具超长输出截断并外部化落盘。
- **记忆分层与混合检索**：短期工作记忆、跨会话情景记忆、项目级语义记忆；结合向量检索、BM25 与代码符号索引（AST / LSP 诊断）。

### 第五层：工具契约、安全沙箱与插件微内核
- **Schema 驱动的工具定义**：Zod / TypeBox 单一事实来源（编译期推导 + 运行时校验 + JSON Schema 导出）；工具报错返回结构化错误提示以引导模型自愈。
- **生态协议与能力按需加载**：
  - **MCP（Model Context Protocol）**：本地 stdio 与远程 Streamable HTTP 传输，Tool / Resource / Prompt 三类原语接入。
  - **Skills 与渐进式披露**：将领域 SOP 与复杂工具说明按需加载，避免一次性塞入过多定义浪费 Token。
- **安全边界与插件架构**：命令白名单/权限策略、Docker/云端微虚拟机沙箱（E2B / Firecracker）或 OS 底层沙箱；生命周期钩子总线（`before_llm_call` / `before_tool_call` / `after_tool_result`）或 IoC 插件微内核。

### 第六层：交互控制面、可观测性与评测闭环
- **Headless 架构与多端解耦**：引擎通过 HTTP SSE / WebSocket / OpenAPI TS SDK 暴露控制面，上层自由对接 TUI（React Ink / OpenTUI）、Web 控制台、IDE 插件或 IM 机器人。
- **全链路可观测与确定性回放**：基于 OpenTelemetry 采集 LLM 耗时、TTFT、Prompt Cache 命中率、工具成功率与 Token 成本；基于 Append-only 日志离线回放复现 Bad Case。
- **自动化评测体系（Evals）**：离线黄金测试集、Trajectory（工具调用轨迹）断言、LLM-as-a-Judge 评分，并接入 CI 防回归。

---

## 五、资深后端工程师的掌握优先级矩阵

| 优先级 | 核心模块 | 后端迁移难度 | 投入回报说明 |
| :--- | :--- | :--- | :--- |
| **P0（先吃透）** | 第 1 层（异步流 / Abort / Schema）+ 第 2–3 层（统一协议 / Loop / Steering） | 低 | 2–3 周可打通骨架，是读懂 Pi / OpenCode / 内部 Agent 的入场券 |
| **P1（建壁垒）** | 第 4 层（树状持久化 / 压缩 / 缓存友好）+ 第 5 层（MCP / 沙箱 / 插件钩子） | 中 | 决定 Agent 是“Demo”还是“生产系统”的分水岭，最能发挥后端架构功底 |
| **P2（补闭环）** | 第 6 层（Headless SSE / OTel / Evals）+ 轻度管理台调试 | 低–中 | 打通团队协作、成本观测与持续迭代，彻底消除前端控制面黑盒 |
