# Tau 路线图（Roadmap）

> 项目由学习原型 `nano-pi` 演进而来，正式定名为 **Tau（$\tau = 2\pi$，the full loop）**。在 `v0.3.0` 具备完整的六层 Agent 基础能力后，Tau 选择保持轻量与通透——**不追求做大而全的通用 Agent**（通用 Agent 往往需要为大量长尾场景与边界情况持续做方方面面的优化，整体必然趋于厚重，依赖专职团队长期维护）。
>
> 下一阶段，Tau 聚焦打造**白盒、可验证、可持续迭代的 Agent Harness**，围绕三条务实主线形成闭环：
> - **Agent Harness（白盒可控内核）**：保持核心精炼可读，强化执行边界与机制级可观测性；
> - **Agent Eval（场景化评测与模型验证）**：既能分维度验证 Harness 机制，也能结合实际场景或定制化场景，务实评估不同模型的能力边界与行为特征；
> - **Self-Evolution（受控策略演进）**：以失败归因、对照实验与留出集验证为基础，服务于 Harness 的持续迭代（包括通用策略优化与面向特定模型的适配调优，即 Model-Adaptive Harness）。
>
> 本文作为 Tau 的**统一开发路线图总索引**，以**特性（Feature）**为单位按生命周期状态分组管理（`🚧 进行中` → `📋 规划中` → `✅ 已完成` → `⏸️ 暂缓` → `🚫 Non-Goals`），不预设固定 Phase 编号，支持随时插入和调整优先级。版本号仅用于实际发布的 Git Tag 与 [CHANGELOG.md](../CHANGELOG.md)。
>
> 各特性的详细设计、接口契约、决策复盘与实现清单按 `YYMMDD-<slug>.md` 沉淀在 `docs/features/` 并由本文引用；专题调研、架构决策与设计备忘留档在 `docs/notes/`（新阶段架构边界与评测方法论备忘见 [261214-harness-eval-design-principles.md](./notes/261214-harness-eval-design-principles.md)）；每个阶段的公开可复现对照实验与多模型行为锯齿体检报告沉淀在 `docs/experiments/`。
>
> 原则演进：**核心自研可控（`packages/core/src/{core,security,session}/`），外围善用聚焦、成熟的轻量依赖（不引入重型 Agent 框架）；单向分层、强类型契约、每个特性均带单元测试与实机验证路径，每个批次均以可复现的实证实验报告收官**。
>
> Surface 分工：**轻量 CLI + `-p` 管道底座**负责脚本自动化、CI 与评测实验运行；**Web 技术栈（`@tau/web`）**作为自建白盒观测主前端（维持现状稳定，按实验需要演进）；**标准 ACP Surface** 对接 Paseo / Orca 等专业桌面与远程宿主（重型 TUI 与 Electron 桌面端保持 `⏸️ 暂缓`，完整调研与投入分配决策见 [261212-agent-surface-strategy.md](./notes/261212-agent-surface-strategy.md)）。

---

## 1. 进行中与下一步规划（In Progress & Planned）

> **`v0.3.0` 已正式发版并推送 Tag**。下一阶段聚焦解决一个核心工程问题：**当 Tau 切换模型或修改一条 Harness 策略后，如何用可复现、分维度的白盒证据证明它确实减少了无效行为，同时不损害原本能成功的恢复与安全边界？**

### 第一批：内核纠偏与可信评测底座（近期必做）

> **收官实验一（已完成）**：见 [261219-multidim-eval-jagged-profile.md](./experiments/261219-multidim-eval-jagged-profile.md)——在 `deepseek-v4.1-flash:1214`（17/17）与 `glm-5.3-flash`（16/17）上完成 17 题五维行为锯齿体检，实证捕获“并发工具批绕过按轮次保护 Pruner 触发双 Compaction 与 0% Cache Hit”等传统布尔评测盲区。

| 特性（Feature） | 状态 | 对应方向 | 详细设计与清单 | 核心验收标准 |
| :--- | :--- | :--- | :--- | :--- |
| **熔断即时止派、空摘要保护与逐轮机制可观测性** | ✅ 已完成 | Agent Harness (`@tau/core`) | 见 [261213-harness-observability-halt.md](./features/261213-harness-observability-halt.md) | 熔断后同一助手消息剩余写入与审批次数严格为 `0`；`abort > doom_loop > steer` 边界无孤立 `tool_use`；空/取消摘要不覆写叶节点；`onDecision` 逐轮记录 `prune / compact / loop / skipped` 且不改外部事件与 TTFT 口径 |
| **五维分拆判题、严格门禁与可靠性反例套件** | ✅ 已完成 | Agent Eval (`@tau/evals`) | 见 [261213-multidim-evals-reliability.md](./features/261213-multidim-evals-reliability.md) | 保留旧 10 例兼容；引入 `outcome / coverage / effect / safety / budget` 五维 Check 与 `0/1/2` 退出码（空集/零命中不再假绿）；新增 `--suite reliability` 7 条强制触发与正常恢复反例并接入 Mock CI |

### 第二批：受控对照实验与策略自进化闭环（下一阶段）

> **收官实验二 & 三**：① 完成单槽位 `recoveryHint` 的离线自进化闭环（至少演练 1 次退化拒收与 1 次一键回滚）；② 延伸至 **Model-Adaptive Harness**（按模型失败画像生成声明式配置叠加层）与强模型上的 **Harness Shedding**（验证可安全删除的旧补丁）。待第一批全部落地验收后再落盘本批 `docs/features/` 详细设计。

| 特性（Feature） | 状态 | 对应方向 | 关键设计要点 |
| :--- | :--- | :--- | :--- |
| **候选隔离组装与注入生效验证** | 📋 规划中 | Self-Evolution (`@tau/evals`) | 新增独立 `experiment` 组装入口：仅白名单无副作用内存模拟工具、默认拒绝审批、禁用本机扩展/记忆/MCP；通过 `registerContextProvider` + `turn_ephemeral` + `useScoped` 注入并核验最终请求确实命中目标槽位 |
| **同模型策略配对重复实验与配置指纹** | 📋 规划中 | Agent Eval (`@tau/evals` + `@tau/cli`) | 扩展 `--compare baseline,candidate --repeat N` 交替 AB/BA 串行配对；补齐 `reasoningEffort` / `contextWindow` 实际透传与 `manifest.json` 条件指纹；输出 `trials.jsonl` 与逐任务胜/平/负及不完整记录 |
| **单槽位失败恢复提示自进化与 Model-Adaptive Harness** | 📋 规划中 | Self-Evolution (`@tau/evals/src/evolve/`) | 跑通 `mine → propose → lint → dev compare → frozen holdout → human review & rollback` 离线闭环；先做单模型单槽位 `recoveryHint`，再扩展为按模型生成可回滚的声明式 `Model Profile Overlay`（覆盖提示槽位 + 单一有界策略参数） |

### 按瓶颈触发（按需插入增强）

> 不阻塞第一批与第二批最短路径；在真实实验暴露对应瓶颈时按需插入实现。

| 特性（Feature） | 触发信号 | 核心设计要点 |
| :--- | :--- | :--- |
| **滑动窗口 Doom-Loop 旁路实验** | 实测中交替探索绕过连续熔断成为主要耗时来源 | 保留现有连续计数，新增近 6 步滑窗先走 `off → shadow (would_warn) → warn`，严格对照正常恢复反例确保零误停 |
| **跨压缩分支还原与严格离线回放** | 实验排查定位首处分歧成本过高 | 新增只读 `readBranch(leafId)` 跨压缩还原全分支，明确区分时间线 / 严格离线回放（首处分歧即停且零真实工具执行）/ 重新执行 |
| **分角色全量用量对账与共享根预算** | 需要以“降低真实 Token/金额成本”作为策略采纳依据前 | 在 `RetryingProvider` 内侧以轻量装饰器按 `requestId + attempt` 去重统计主模型/摘要/子 Agent 全量用量，并实施请求/工具/时长共享预算 |
| **编码独立判题与失败转最小复现草稿** | 现有编码用例字符串/顺序断言不足以防止作弊或误杀等价解法 | 隔离环境执行外层隐藏输入输出断言；从真实失败轨迹生成脱敏最小复现草稿，人工确认后入开发集（同源事故禁止跨入留出集） |

---

## 2. 已完成（Completed）

### `v0.3.0`（Monorepo、轻量 WebUI、多模型与质量闭环 · 8 项）

| 特性（Feature） | 状态 | 对应知识层 | 详细设计与清单 | 预计增量 |
| :--- | :--- | :--- | :--- | :--- |
| **`pi` 风格 Monorepo 架构演进** | ✅ 已完成 | 工程基建 | 拆分为 `@tau/ai` / `@tau/core` / `@tau/agent` / `@tau/cli` / `@tau/evals` / `@tau/web` pnpm Workspace、TS Project References 与全包分层测试；见 [261209-monorepo-workspace.md](./features/261209-monorepo-workspace.md) | 结构迁移 |
| **轻量自建 WebUI 与 Snapshot-First 控制面** | ✅ 已完成 | L6 全栈与控制面 | Hono 控制面重构、Snapshot-First 持久 SSE、后端统一 Unified Diff 审批与浅色系 `@tau/web` 轻量 SPA（流式渲染 / Diff 审批 / 树状分支 / 双队列输入 / Trace 抽屉）；见 [261209-lightweight-webui.md](./features/261209-lightweight-webui.md) | 后端 ~250 行 + 前端 ~700 行 |
| **WebUI 布局与交互体验改版升级** | ✅ 已完成 | L6 Web 主前端 | 对齐 DeepSeek Harness 三栏范式与表面层级：纯白画布 + 浅灰可折叠图标轨侧栏（支持边缘拖拽调宽）、极简顶栏 + 右侧三 Tab Inspector（概览/分支/安全）、悬浮 Composer（内置模式/模型 + `TodoDock` + `StatusDock` + Hero 居中态）、审批 Takeover 与 `DisclosureRow` 过程流；见 [261212-webui-layout-redesign.md](./features/261212-webui-layout-redesign.md) | 纯前端重构（0 后端改动） |
| **多模型底座、配置体系与多模态输入** | ✅ 已完成 | L2 + L6 | `@earendil-works/pi-ai` 多厂商适配器（保留手写 `OpenAIProvider`）、分层 `tau.config.json` 多 Profile、`/model` 切换、轻重模型路由与内容寻址图片多模态输入（CLI + WebUI）；见 [261209-multi-model-multimodal.md](./features/261209-multi-model-multimodal.md) | ~380 行 |
| **安全护栏二期与交互模式（Bash AST / Diff & Undo / Plan Mode）** | ✅ 已完成 | L3 + L5 | `web-tree-sitter` Bash AST 语义审查、CLI 彩色 Diff 预览、`/backups` & `/undo` 可逆恢复、`code`/`plan` 模式与 `todo_write` / `ask_user`（CLI + Server + WebUI）；见 [261209-security-v2-plan-mode.md](./features/261209-security-v2-plan-mode.md) | ~680 行 |
| **上下文工程深化（Pruner / `/context` / 工具提质）** | ✅ 已完成 | L3 + L4 | Cache 友好的 Tool Result Pruner、`/context` 预算透视（CLI + Server + WebUI）、`tinyglobby` + `ignore` 嵌套 `.gitignore` 与 `web_fetch` 本地 Readability/Markdown 正文清洗（含 DNS/重定向 SSRF 加固与 `.tau/outputs/` 外部化）；见 [261209-context-engineering-v2.md](./features/261209-context-engineering-v2.md) | ~750 行 |
| **全局 CLI 产品化、ACP 二期与 Remote MCP** | ✅ 已完成 | L5 + L6 | `commander`/`tsup` 全局 `tau` 与 `tau -p` 管道模式、`jiti` 扩展热加载、ACP `session/load`/`set_mode`/`set_model`/`available_commands_update` 与 `@modelcontextprotocol/sdk` Streamable HTTP Remote MCP（含 `resources`/`prompts`）；见 [261209-cli-acp-remote-mcp.md](./features/261209-cli-acp-remote-mcp.md) | ~1,400 行 |
| **扩展契约精炼与 Evals 多模型基准台** | ✅ 已完成 | L5 + L6 质量门禁 | `TauError` 结构化错误、Prompt-Cache 友好上下文贡献者、跨 Surface 扩展斜杠命令、10 场景 Trajectory Evals 与 `--profiles` 多模型对比报表；见 [261209-extensions-evals-benchmark.md](./features/261209-extensions-evals-benchmark.md) | ~1,300 行 |

### `v0.2.0`（六层生产闭环 · 6 项）

| 特性（Feature） | 状态 | 对应知识层 | 详细设计与清单 | 预计增量 |
| :--- | :--- | :--- | :--- | :--- |
| **联网搜索与网页抓取工具（DeepSeek / Ollama）** | ✅ 已完成 | L3 + L5 | 可插拔 `WebSearchProvider`（DeepSeek + Ollama）、`web_search` / `web_fetch`（L2 审批 + SSRF/防注入护栏）；见 [261205-web-search-tools.md](./features/261205-web-search-tools.md) | ~240 行 |
| **动态插件加载、Skills 渐进披露与项目记忆** | ✅ 已完成 | L4 + L5 | 动态扩展热加载、Skills 按需披露、`AGENTS.md` / `.tau/memory.md`；见 [261204-extensions-skills-memory.md](./features/261204-extensions-skills-memory.md) | ~380 行 |
| **极简 stdio MCP 客户端** | ✅ 已完成 | L5 生态协议 | 零重型依赖 `stdio` JSON-RPC 2.0 MCP 客户端与工具桥接；见 [261204-stdio-mcp-client.md](./features/261204-stdio-mcp-client.md) | ~350 行 |
| **只读检索、输出外部化、韧性护栏与子 Agent 并发** | ✅ 已完成 | L2 + L3 + L4 | `glob`/`grep`、超长输出落盘、指数退避重试、Doom-Loop 熔断、并发批次与 `delegate_explore`；见 [261204-retrieval-resilience-subagent.md](./features/261204-retrieval-resilience-subagent.md) | ~520 行 |
| **多会话控制面、异步审批与 Docker 沙箱扩展** | ✅ 已完成 | L5 + L6 | `DockerExecutor` 沙箱扩展、多会话控制面与 Web/SSE 异步审批；见 [261204-control-plane-sandbox.md](./features/261204-control-plane-sandbox.md) | ~400 行 |
| **可观测性、离线回放与 Trajectory Evals** | ✅ 已完成 | L6 生产闭环 | TTFT/Token/Cache 追踪、JSONL 离线回放与轨迹评测；见 [261204-observability-evals.md](./features/261204-observability-evals.md) | ~350 行 |

### `v0.1.0 – v0.1.1`（核心基座与安全底线 · 4 项）

| 特性（Feature） | 状态 | 对应知识层 | 详细设计与清单 | 预计增量 |
| :--- | :--- | :--- | :--- | :--- |
| **核心 Harness 基座** | ✅ 已完成 (`v0.1.0`) | L1 – L6 基座 | AI 适配 / Agent Loop / 四件套 / 树状 JSONL / 插件审批 / CLI & SSE；见 [nano-pi-design.md](./archive/nano-pi-design.md) · [architecture.md](./architecture.md) | ~2,700 行 |
| **安全底线与纵深防御** | ✅ 已完成 (`v0.1.1`) | L3 + L5 | 默认拒绝分级策略、物理删除绝对红线、写前自动备份、路径防逃逸与 macOS Seatbelt 沙箱；见 [261204-safety-guardrails.md](./features/261204-safety-guardrails.md) | ~420 行 |
| **审批体验优化与会话级授权** | ✅ 已完成 (`v0.1.1`) | L3 + L5 + L6 | `[y/s/N]` 会话级授权记忆（对齐 ACP 权限语义）+ L0 纯只读管道精准扩容，消除审批疲劳；见 [261204-approval-ux-session-grants.md](./features/261204-approval-ux-session-grants.md) | ~160 行 |
| **ACP Surface 与 Paseo 接入** | ✅ 已完成 (`v0.1.1` MVP) | L6 协议与控制面 | 标准 ACP Surface（`packages/cli/src/surfaces/acp.ts`）与 Paseo Provider 插件（`integrations/paseo-provider-tau/`）；见 [261204-paseo-acp-integration.md](./features/261204-paseo-acp-integration.md) | ~300 行 |

---

## 3. 暂缓（Deferred）

> 以下特性已完成调研或方案评估，基于「保持核心轻量通透 + 单主前端 + 不引入过早维护债」的原则暂缓实施，待满足对应触发条件后再评估重启。

| 特性（Feature） | 状态 | 对应知识层 | 暂缓原因与触发条件 |
| :--- | :--- | :--- | :--- |
| **基于 `pi-tui` 的交互式终端界面（TUI Surface）** | ⏸️ 暂缓（单主前端策略） | L6 Surface | 避免与 `@tau/web` 形成双前端维护债，终端侧以轻量 CLI + `-p` 管道兜底；完整方案留档于 [261209-pi-tui-surface.md](./features/261209-pi-tui-surface.md) |
| **Electron 桌面端界面** | ⏸️ 暂缓（P3） | L6 Surface | 桌面与多 Worktree 工作台优先通过 ACP 接入 Paseo / Orca，未来如需独立桌面端优先评估 Tauri 薄壳包装 WebUI；决策与触发条件见 [261203-electron-desktop-surface.md](./features/261203-electron-desktop-surface.md) |
| **Skill 与有界策略参数自进化扩展** | ⏸️ 暂缓（待单槽位自进化跑通） | Self-Evolution | 先用单槽位 `recoveryHint` 证明离线自进化与留出集证伪流程有效，出现重复 Skill 错选/执行失败或明确策略瓶颈后再启动 |
| **Web Inspector 实验对比视图** | ⏸️ 暂缓（待对照数据稳定） | L6 WebUI | 首阶段以终端 + Markdown/JSON 报告沉淀实证结论；待策略配对实验与分支回放数据契约稳定后再在 `@tau/web` 增加只读脱敏对比页 |
| **跨 Harness ACP 横向评测适配与 Rust Native Runtime 实验** | ⏸️ 暂缓（中长期远景） | L1 Runtime / L6 Eval | 近期保持纯 TypeScript 六包 Monorepo；待白盒实验套件成熟后，再按需评估通过 ACP 适配外部 Harness 横评或用 Rust 实验单一执行引擎模块 |

---

## 4. 明确不做（Non-Goals）

为了保持 Tau 核心精炼可控、可通读可掌控，外围模块允许按需选用聚焦、成熟的轻量依赖（如 `hono`、`diff`、`streamdown` 等），同时避免陷入与 Agent 编排核心无关的重型工程泥潭，以下能力**明确不纳入本仓库**：

1. **重型沙箱基础设施**：不自研 Firecracker MicroVM、Rust/C 级 seccomp/Landlock 封装或云端容器编排集群；仅通过 `CommandExecutor` 接口提供轻量 Docker / macOS Seatbelt 包装以验证沙箱解耦范式。
2. **完整 LSP 客户端集成**：LSP 协议状态同步（文档增量版本、诊断推送、工作区索引）样板代码极重；代码定位优先通过轻量 `glob` + `grep` + `read` + Subagent 解决（LSP 留作阅读 OpenCode 源码时的专题）。
3. **向量数据库 / Embedding RAG**：中小型代码仓库场景下，按需 `grep` / `glob` + `read` + 树状压缩往往比维护向量索引更准确且零外部服务依赖。
4. **重型全屏终端 TUI 框架**：不引入 React Ink / OpenTUI 等重型全屏终端渲染框架；终端侧保持零依赖 `readline` + `-p` 管道底座，复杂多端可视化统一走 Paseo / Orca（经 ACP）或轻量自建 WebUI（`pi-tui` 保持 `⏸️ 暂缓` 留档）。
5. **额外闭源厂商专有适配器**：暂不实现 Anthropic 原生适配器（当前无对应账号，后续若需要可按 `LLMProvider` 接口独立扩展 `packages/ai/src/adapters/anthropic.ts`，不影响核心循环）。
6. **通用大模型智力榜单与重型 Eval 平台**：不追逐 SWE-bench 类大规模通用题库，不引入数据库、常驻评测调度集群或通用 LLM-as-a-Judge 市场；`@tau/evals` 专注轻量、高信噪比的 Agent 循环行为锯齿与 Harness 机制验证。
7. **运行时自改源码、自改安全/评分规则与无审核自动上线**：自进化仅面向声明式配置与受限文本槽位，严格在离线隔离环境验证并由人工审阅启停；严禁自动修改 TypeScript 运行时源码、审批策略、评分器、预算上限或留出集。
