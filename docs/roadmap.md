# Tau 路线图（Roadmap）

> 项目由学习原型 `nano-pi` 演进而来，正式定名为 **Tau（$\tau = 2\pi$，one full turn，寓意从 Pi 起步、面向个人“学习 + 干活”完整闭环的定制化 Agent）**。
>
> 本文作为 Tau 的**统一开发路线图总索引**，以**特性（Feature）**为单位组织演进状态，不预设版本号或固定 Phase 编号，支持按实际需求随时插入和调整优先级。版本号仅用于实际发布的 Git Tag 与 [CHANGELOG.md](../CHANGELOG.md)。
>
> 各特性的详细设计、接口契约与实现清单按 `YYMMDD-<slug>.md` 沉淀在 `docs/features/` 并由本文引用；重大方向评估与暂缓决策留档在 `docs/rfp/`。
>
> 原则延续：**零重型框架依赖、单向分层、强类型契约、每个特性均带单元测试与实机验证路径**。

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
| **Electron 桌面端界面** | ⏸️ 暂缓（P3） | L6 Surface | 评估决策与触发条件；见 [261203-electron-desktop-surface.md](./rfp/261203-electron-desktop-surface.md) | — |

---

## Non-Goals（明确不做的边界说明）

为了保持 Tau 的代码精炼度（整体控制在 ~3,000 行以内、可通读可掌控），避免陷入与 Agent 编排核心无关的重型工程泥潭，以下能力**明确不纳入本仓库**：

1. **重型沙箱基础设施**：不自研 Firecracker MicroVM、Rust/C 级 seccomp/Landlock 封装或云端容器编排集群；仅通过 `CommandExecutor` 接口提供轻量 Docker / macOS Seatbelt 包装以验证沙箱解耦范式。
2. **完整 LSP 客户端集成**：LSP 协议状态同步（文档增量版本、诊断推送、工作区索引）样板代码极重；代码定位优先通过轻量 `glob` + `grep` + `read` + Subagent 解决（LSP 留作阅读 OpenCode 源码时的专题）。
3. **向量数据库 / Embedding RAG**：中小型代码仓库场景下，按需 `grep` / `glob` + `read` + 树状压缩往往比维护向量索引更准确且零外部服务依赖。
4. **复杂终端 TUI 渲染框架**：不引入 React Ink / OpenTUI 等全屏终端渲染层；终端侧保持零依赖 `readline` + ANSI 流式输出，复杂可视化统一走 Paseo（经 ACP）或 Headless Server + Web 控制台。
5. **额外闭源厂商专有适配器**：暂不实现 Anthropic 原生适配器（当前无对应账号，后续若需要可按 `LLMProvider` 接口独立扩展 `src/ai/adapters/anthropic.ts`，不影响核心循环）。
