# Tau 路线图（Roadmap）

> 项目由学习原型 `nano-pi` 演进而来，正式定名为 **Tau（$\tau = 2\pi$，the full loop，寓意从 Pi 起步、面向个人“学习 + 干活”完整闭环的定制化 Agent）**。
>
> 本文作为 Tau 的**统一开发路线图总索引**，以**特性（Feature）**为单位组织演进状态，不预设版本号或固定 Phase 编号，支持按实际需求随时插入和调整优先级。版本号仅用于实际发布的 Git Tag 与 [CHANGELOG.md](../CHANGELOG.md)。
>
> 各特性的详细设计、接口契约、暂缓评估与实现清单按 `YYMMDD-<slug>.md` 沉淀在 `docs/features/` 并由本文引用；专题调研与架构决策备忘留档在 `docs/notes/`。
>
> 原则演进：**核心自研可控（`src/core/`、`src/security/`、`src/session/`），外围善用聚焦、成熟的轻量依赖（不引入重型 Agent 框架）；单向分层、强类型契约、每个特性均带单元测试与实机验证路径**。
>
> Surface 分工：**轻量 CLI + `-p` 管道底座**负责脚本自动化、CI 与非 TTY 兜底；**Web 技术栈（`@tau/web`）**作为唯一持续打磨的自建主交互前端（Protocol-First，聚焦体感提升、白盒观测与未来插件化 UI 实践）；**标准 ACP Surface** 对接 Paseo / Orca 等专业桌面与远程宿主（重型 TUI 与 Electron 桌面端保持 `⏸️ 暂缓`，完整调研与投入分配决策见 [261212-agent-surface-strategy.md](./notes/261212-agent-surface-strategy.md)）。

---

## 特性总览

| 特性（Feature） | 状态 | 对应知识层 | 详细设计与清单 | 预计增量 |
| :--- | :--- | :--- | :--- | :--- |
| **核心 Harness 基座** | ✅ 已完成 (`v0.1.0`) | L1 – L6 基座 | AI 适配 / Agent Loop / 四件套 / 树状 JSONL / 插件审批 / CLI & SSE；见 [nano-pi-design.md](./archive/nano-pi-design.md) · [architecture.md](./architecture.md) | ~2,700 行 |
| **安全底线与纵深防御** | ✅ 已完成 (`v0.1.1`) | L3 + L5 | 默认拒绝分级策略、物理删除绝对红线、写前自动备份、路径防逃逸与 macOS Seatbelt 沙箱；见 [261204-safety-guardrails.md](./features/261204-safety-guardrails.md) | ~420 行 |
| **审批体验优化与会话级授权** | ✅ 已完成 (`v0.1.1`) | L3 + L5 + L6 | `[y/s/N]` 会话级授权记忆（对齐 ACP 权限语义）+ L0 纯只读管道精准扩容，消除审批疲劳；见 [261204-approval-ux-session-grants.md](./features/261204-approval-ux-session-grants.md) | ~160 行 |
| **ACP Surface 与 Paseo 接入** | ✅ 已完成 (`v0.1.1` MVP) | L6 协议与控制面 | 标准 ACP Surface（`src/surfaces/acp.ts`）与 Paseo Provider 插件（`integrations/paseo-provider-tau/`）；见 [261204-paseo-acp-integration.md](./features/261204-paseo-acp-integration.md) | ~300 行 |
| **联网搜索与网页抓取工具（DeepSeek / Ollama）** | ✅ 已完成 (`v0.2.0`) | L3 + L5 | 可插拔 `WebSearchProvider`（DeepSeek + Ollama）、`web_search` / `web_fetch`（L2 审批 + SSRF/防注入护栏）；见 [261205-web-search-tools.md](./features/261205-web-search-tools.md) | ~240 行 |
| **动态插件加载、Skills 渐进披露与项目记忆** | ✅ 已完成 (`v0.2.0`) | L4 + L5 | 动态扩展热加载、Skills 按需披露、`AGENTS.md` / `.tau/memory.md`；见 [261204-extensions-skills-memory.md](./features/261204-extensions-skills-memory.md) | ~380 行 |
| **极简 stdio MCP 客户端** | ✅ 已完成 (`v0.2.0`) | L5 生态协议 | 零重型依赖 `stdio` JSON-RPC 2.0 MCP 客户端与工具桥接；见 [261204-stdio-mcp-client.md](./features/261204-stdio-mcp-client.md) | ~350 行 |
| **只读检索、输出外部化、韧性护栏与子 Agent 并发** | ✅ 已完成 (`v0.2.0`) | L2 + L3 + L4 | `glob`/`grep`、超长输出落盘、指数退避重试、Doom-Loop 熔断、并发批次与 `delegate_explore`；见 [261204-retrieval-resilience-subagent.md](./features/261204-retrieval-resilience-subagent.md) | ~520 行 |
| **多会话控制面、异步审批与 Docker 沙箱扩展** | ✅ 已完成 (`v0.2.0`) | L5 + L6 | `DockerExecutor` 沙箱扩展、多会话控制面与 Web/SSE 异步审批；见 [261204-control-plane-sandbox.md](./features/261204-control-plane-sandbox.md) | ~400 行 |
| **可观测性、离线回放与 Trajectory Evals** | ✅ 已完成 (`v0.2.0`) | L6 生产闭环 | TTFT/Token/Cache 追踪、JSONL 离线回放与轨迹评测；见 [261204-observability-evals.md](./features/261204-observability-evals.md) | ~350 行 |
| **`pi` 风格 Monorepo 架构演进** | ✅ 已完成 (`v0.3.0`) | 工程基建 | 拆分为 `@tau/ai` / `@tau/core` / `@tau/agent` / `@tau/cli` / `@tau/evals`（+ 待建 `@tau/web`）pnpm Workspace、TS Project References 与全包分层测试；见 [261209-monorepo-workspace.md](./features/261209-monorepo-workspace.md) | 结构迁移 |
| **轻量自建 WebUI 与 Snapshot-First 控制面** | ✅ 已完成 (`v0.3.0`) | L6 全栈与控制面 | Hono 控制面重构、Snapshot-First 持久 SSE、后端统一 Unified Diff 审批与浅色系 `@tau/web` 轻量 SPA（流式渲染 / Diff 审批 / 树状分支 / 双队列输入 / Trace 抽屉）；见 [261209-lightweight-webui.md](./features/261209-lightweight-webui.md) | 后端 ~250 行 + 前端 ~700 行 |
| **多模型底座、配置体系与多模态输入** | ✅ 已完成 (`v0.3.0`) | L2 + L6 | `@earendil-works/pi-ai` 多厂商适配器（保留手写 `OpenAIProvider`）、分层 `tau.config.json` 多 Profile、`/model` 切换、轻重模型路由与内容寻址图片多模态输入（CLI + WebUI）；见 [261209-multi-model-multimodal.md](./features/261209-multi-model-multimodal.md) | ~380 行 |
| **安全护栏二期与交互模式（Bash AST / Diff & Undo / Plan Mode）** | ✅ 已完成 (`v0.3.0`) | L3 + L5 | `web-tree-sitter` Bash AST 语义审查、CLI 彩色 Diff 预览、`/backups` & `/undo` 可逆恢复、`code`/`plan` 模式与 `todo_write` / `ask_user`（CLI + Server + WebUI）；见 [261209-security-v2-plan-mode.md](./features/261209-security-v2-plan-mode.md) | ~680 行 |
| **上下文工程深化（Pruner / `/context` / 工具提质）** | ✅ 已完成 (`v0.3.0`) | L3 + L4 | Cache 友好的 Tool Result Pruner、`/context` 预算透视（CLI + Server + WebUI）、`tinyglobby` + `ignore` 嵌套 `.gitignore` 与 `web_fetch` 本地 Readability/Markdown 正文清洗（含 DNS/重定向 SSRF 加固与 `.tau/outputs/` 外部化）；见 [261209-context-engineering-v2.md](./features/261209-context-engineering-v2.md) | ~750 行 |
| **全局 CLI 产品化、ACP 二期与 Remote MCP** | ✅ 已完成 (`v0.3.0`) | L5 + L6 | `commander`/`tsup` 全局 `tau` 与 `tau -p` 管道模式、`jiti` 扩展热加载、ACP `session/load`/`set_mode`/`set_model`/`available_commands_update` 与 `@modelcontextprotocol/sdk` Streamable HTTP Remote MCP（含 `resources`/`prompts`）；见 [261209-cli-acp-remote-mcp.md](./features/261209-cli-acp-remote-mcp.md) | ~1,400 行 |
| **基于 `pi-tui` 的交互式终端界面（TUI Surface）** | ⏸️ 暂缓（单主前端策略） | L6 Surface | 已完成方案设计留档；为避免与 WebUI 双端维护债，优先聚焦内核、扩展契约、Evals 与 WebUI 体验迭代；见 [261209-pi-tui-surface.md](./features/261209-pi-tui-surface.md) | — |
| **扩展契约精炼与 Evals 多模型基准台** | ✅ 已完成 (`v0.3.0`) | L5 + L6 质量门禁 | `TauError` 结构化错误、Prompt-Cache 友好上下文贡献者、跨 Surface 扩展斜杠命令、10 场景 Trajectory Evals 与 `--profiles` 多模型对比报表；见 [261209-extensions-evals-benchmark.md](./features/261209-extensions-evals-benchmark.md) | ~1,300 行 |
| **Electron 桌面端界面** | ⏸️ 暂缓（P3） | L6 Surface | 评估决策与触发条件；见 [261203-electron-desktop-surface.md](./features/261203-electron-desktop-surface.md) | — |

---

## Non-Goals（明确不做的边界说明）

为了保持 Tau 核心精炼可控、可通读可掌控，外围模块允许按需选用聚焦、成熟的轻量依赖（如 `hono`、`diff`、`streamdown` 等），同时避免陷入与 Agent 编排核心无关的重型工程泥潭，以下能力**明确不纳入本仓库**：

1. **重型沙箱基础设施**：不自研 Firecracker MicroVM、Rust/C 级 seccomp/Landlock 封装或云端容器编排集群；仅通过 `CommandExecutor` 接口提供轻量 Docker / macOS Seatbelt 包装以验证沙箱解耦范式。
2. **完整 LSP 客户端集成**：LSP 协议状态同步（文档增量版本、诊断推送、工作区索引）样板代码极重；代码定位优先通过轻量 `glob` + `grep` + `read` + Subagent 解决（LSP 留作阅读 OpenCode 源码时的专题）。
3. **向量数据库 / Embedding RAG**：中小型代码仓库场景下，按需 `grep` / `glob` + `read` + 树状压缩往往比维护向量索引更准确且零外部服务依赖。
4. **重型全屏终端 TUI 框架**：不引入 React Ink / OpenTUI 等重型全屏终端渲染框架；终端侧采用 `pi` 同源的极简内联差分渲染引擎 `pi-tui`（保留原生回滚与复制）及零依赖 `readline` 非 TTY 降级，复杂多端可视化统一走 Paseo / Orca（经 ACP）或轻量自建 WebUI。
5. **额外闭源厂商专有适配器**：暂不实现 Anthropic 原生适配器（当前无对应账号，后续若需要可按 `LLMProvider` 接口独立扩展 `src/ai/adapters/anthropic.ts`，不影响核心循环）。
