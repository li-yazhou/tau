# AGENTS.md — Tau ($\tau = 2\pi$) 协作与工程规范

> 本文件面向在本仓库协作的 AI Agent 与开发者，记录项目定位、当前进度、架构约束、环境约定与历史踩坑经验，便于任意新会话无缝接续。

---

## 1. 项目定位与当前进度

- **项目名称**：Tau（$\tau = 2\pi$，the full loop），由学习原型 `nano-pi` 演进而来，定位为**面向个人“学习沉淀 + 实战干活”的高度定制化 TypeScript Agent Harness**。
- **已完成基线**：
  - **核心 Harness 基座（`v0.1.0` 里程碑）**：OpenAI-compatible SSE 适配、核心 `TauAgent` 循环与队列控制面、四件套工具、JSONL 树状持久化与摘要压缩、插件钩子、终端 CLI 与 Headless HTTP/SSE 调试台。
  - **安全底线与纵深防御（P0 生命线）**：内核级 Fail-Closed 分级策略（L0/L1/L2/L3）、物理删除绝对红线、写前自动快照（`.tau/backups/`）、`realpath` 防符号链接逃逸与 macOS `SeatbeltExecutor`（见 [docs/features/261204-safety-guardrails.md](docs/features/261204-safety-guardrails.md)）。
  - **审批体验优化与会话级授权**：`[y/s/N]` 内存级 `SessionGrantStore`（对齐 ACP 权限语义，`/grants` 查看与撤销）+ 引号感知的 L0 纯只读管道精准扩容（见 [docs/features/261204-approval-ux-session-grants.md](docs/features/261204-approval-ux-session-grants.md)）。
  - **ACP Surface 与 Paseo 接入（MVP）**：标准 JSON-RPC 2.0 ACP v1 stdio Surface（`packages/cli/src/surfaces/acp.ts`、`pnpm acp`）与 Paseo Provider 插件（`integrations/paseo-provider-tau/`，基于 `runAcpProvider`，见 [docs/features/261204-paseo-acp-integration.md](docs/features/261204-paseo-acp-integration.md)）。
  - **联网搜索与网页抓取工具**：可插拔 DeepSeek / Ollama `WebSearchProvider` 与 `web_search` / `web_fetch`（L2 审批、SSRF 拦截、防 Prompt Injection 包装，见 [docs/features/261205-web-search-tools.md](docs/features/261205-web-search-tools.md)）。
  - **动态插件加载、Skills 渐进式披露与项目记忆**：可逆热加载 `.tau/extensions/`、`SKILL.md` 渐进式披露与 `load_skill`（L0 只读）、`AGENTS.md`/`TAU.md` 自动发现与 `.tau/memory.md`（见 [docs/features/261204-extensions-skills-memory.md](docs/features/261204-extensions-skills-memory.md)）。
  - **极简 stdio MCP 客户端**：零重型依赖 `stdio` JSON-RPC 2.0 MCP 客户端（`packages/agent/src/mcp/`）、`rawInputSchema` 透传、`.tau/mcp.json` 与 ACP `mcpServers` 桥接（L2 审批 + 优雅关闭，见 [docs/features/261204-stdio-mcp-client.md](docs/features/261204-stdio-mcp-client.md)）。
  - **只读检索、输出外部化、韧性护栏与子 Agent 并发**：`glob`/`grep` 只读检索、超长输出落盘 `.tau/outputs/`、`RetryingProvider` 指数退避重试、`DoomLoopDetector` 熔断、相邻只读并发批次与 `delegate_explore` 只读子 Agent（见 [docs/features/261204-retrieval-resilience-subagent.md](docs/features/261204-retrieval-resilience-subagent.md)）。
  - **多会话控制面、异步审批与 Docker 沙箱扩展**：跨平台 `DockerExecutor`（`TAU_SANDBOX=docker`）、`SessionManager` 多会话隔离、`ApprovalCoordinator` 异步审批挂起恢复与新版 Headless SSE Control Plane（见 [docs/features/261204-control-plane-sandbox.md](docs/features/261204-control-plane-sandbox.md)）。
  - **可观测性、离线回放与 Trajectory Evals（`v0.2.0` 六层闭环收官）**：`SessionTracer`（TTFT/Token/Cache 命中率 + `.tau/traces.jsonl` + CLI `/stats`）、JSONL 时间线与确定性离线 `ReplayProvider`、`packages/evals/` Trajectory Evals 框架（`pnpm eval` / `pnpm eval:live`，见 [docs/features/261204-observability-evals.md](docs/features/261204-observability-evals.md)），以及 `packages/core/src/version.ts`（读取根 `package.json`）版本号单源与 `scripts/release.mjs` 发版脚本。
  - **`pi` 风格 Monorepo（`v0.3.0`）**：`@tau/ai` → `@tau/core` → `@tau/agent` → `@tau/cli` 严格单向依赖 + 私有 `@tau/evals` / `@tau/web`，TS Project References（`tsc -b`）编译期锁死分层（见 [docs/features/261209-monorepo-workspace.md](docs/features/261209-monorepo-workspace.md)）。
  - **轻量 WebUI 与 Snapshot-First 控制面（`v0.3.0`）**：Hono 控制面、首帧 `snapshot` 持久 SSE、统一 Unified Diff 审批与 Vite + React 19 的 `@tau/web`（见 [docs/features/261209-lightweight-webui.md](docs/features/261209-lightweight-webui.md)）。
  - **多模型底座、配置体系与多模态（`v0.3.0`）**：`PiAiProvider`（`pi-ai`）、分层 `.tau/config.json` 多 Profile 与 `/model` 切换、`explore`/`compact` 模型路由、内容寻址图片附件（见 [docs/features/261209-multi-model-multimodal.md](docs/features/261209-multi-model-multimodal.md)）。
  - **安全护栏二期与交互模式（`v0.3.0`）**：WASM Bash AST 语义审查、Diff 预览与 `/undo`、`code`/`plan` 模式、`todo_write` / `ask_user`（见 [docs/features/261209-security-v2-plan-mode.md](docs/features/261209-security-v2-plan-mode.md)）。
  - **上下文工程深化与工具提质（`v0.3.0`）**：Prompt-Cache 友好 `ToolResultPruner`、`/context` 预算透视（CLI + Server + WebUI）、`tinyglobby` + `ignore` 嵌套 `.gitignore`、`web_fetch` 本地 Readability/Markdown 清洗与 DNS/重定向 SSRF 加固（见 [docs/features/261209-context-engineering-v2.md](docs/features/261209-context-engineering-v2.md)）。
  - **全局 CLI 产品化、ACP 二期与 Remote MCP（`v0.3.0`）**：`commander` + `tsup` 全局 `tau` 二进制（`packages/cli/dist-bin/tau.mjs`）与 `-p` 非交互管道模式、`jiti` 动态 `.ts` 扩展热加载、ACP `session/load`/`set_mode`/`set_model`/`available_commands_update`/图片透传，以及 `@modelcontextprotocol/sdk` Streamable HTTP/SSE Remote MCP（含 `resources`/`prompts` 与 L2 Fail-Closed 审批，见 [docs/features/261209-cli-acp-remote-mcp.md](docs/features/261209-cli-acp-remote-mcp.md)）。
  - **扩展契约精炼与 Evals 多模型基准台（`v0.3.0` 质量收官）**：全链路结构化 `TauError`、`ExtensionAPI` 的 `registerCommand` 与 Prompt-Cache 友好 `registerContextProvider`（CLI / ACP / Server 接入）、10 场景 Trajectory Evals 与 `--profiles` 多模型矩阵对比报表（见 [docs/features/261209-extensions-evals-benchmark.md](docs/features/261209-extensions-evals-benchmark.md)）。
  - **WebUI 布局与交互体验改版升级（`v0.3.0`）**：对齐 DeepSeek Harness 三栏范式与表面层级（纯白画布 + `#F9FAFB` 可折叠图标轨/拖拽调宽侧栏、极简 `TopBar` + 右侧三 Tab `InspectorPanel`、悬浮 `Composer` + `TodoDock` / `StatusDock` + Hero 居中态、审批 Takeover 与 `DisclosureRow` 过程流，见 [docs/features/261212-webui-layout-redesign.md](docs/features/261212-webui-layout-redesign.md)）。
- **当前状态**：`v0.3.0` 已正式发布并推送 Tag（CI 全绿：23 文件 144 测试 + 10/10 离线 Trajectory Evals + CLI & WebUI 构建门禁）。在具备完整 Agent 基础能力后，Tau 不追求做大而全的通用 Agent，下一阶段聚焦**白盒、可验证、可持续迭代的 Agent Harness**（Agent Harness × 场景化 Agent Eval × 服务于 Harness 持续迭代的 Self-Evolution / Model-Adaptive Harness），先推进第一批「内核纠偏与可信评测底座」（见 [docs/features/261213-harness-observability-halt.md](docs/features/261213-harness-observability-halt.md) 与 [docs/features/261213-multidim-evals-reliability.md](docs/features/261213-multidim-evals-reliability.md)）。
- **特性路线图**：[docs/roadmap.md](docs/roadmap.md) 首轮规划的 L1–L6（`v0.2.1`）及新一轮 **`v0.3.0` 全景蓝图**已全部收官（**✅ 5 包 `pi` 风格 Monorepo 架构演进** → **✅ 轻量自建 WebUI 与 Snapshot-First 控制面** → **✅ 多模型底座（`pi-ai`）、配置体系与多模态输入** → **✅ 安全护栏二期与交互模式（Bash AST / Diff & Undo / Plan Mode / `todo_write` / `ask_user`）** → **✅ 上下文 Pruner、`/context` 与工具提质** → **✅ 全局 `tau` CLI / ACP 二期 / Remote MCP** → **⏸️ `pi-tui` 交互终端（暂缓，单主前端策略）** → **✅ 扩展契约与 Evals 多模型基准台**）。Surface 策略收敛为“Protocol-First + Web 主前端 + 轻量 CLI/`-p` 底座 + ACP 接入 Paseo / Orca”（`pi-tui` 与 Electron 桌面端均保持 `⏸️ 暂缓`，分别留档于 [docs/features/261209-pi-tui-surface.md](docs/features/261209-pi-tui-surface.md) 与 [docs/features/261203-electron-desktop-surface.md](docs/features/261203-electron-desktop-surface.md)）。

---

## 2. 技术栈与验证命令

- **运行时**：Node.js 24+（ESM）+ pnpm 11（`pnpm-workspace.yaml` 已配置 `allowBuilds.esbuild: true`）
- **TypeScript 严格护栏**：`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`、`module: NodeNext`（**所有相对路径导入必须显式带 `.js` 后缀**）。
- **默认联调模型**：Ollama Cloud OpenAI-compatible 接口（`TAU_PROVIDER=ollama-cloud`、`TAU_MODEL=deepseek-v4.1-flash:1017`），API Key 保存在本地 `.env`（已被 `.gitignore` 忽略，**严禁提交任何密钥**）。
- **校验命令**（沙箱环境下直接调用本地二进制，避免 pnpm store 路径差异触发重装提示）：
  ```bash
  ./node_modules/.bin/tsc -b && ./node_modules/.bin/tsc --noEmit -p tsconfig.check.json
  ./node_modules/.bin/vitest run
  ./node_modules/.bin/tsx packages/evals/src/runner.ts --mock
  node scripts/release.mjs --check-only
  pnpm web:build
  ```
- **发版与版本号约定**：以根 `package.json` 为唯一版本号真相源（代码中统一引用 `@tau/core` 导出的 `TAU_VERSION`，实现见 `packages/core/src/version.ts`），通过 `pnpm release <patch|minor|major|X.Y.Z>`（`scripts/release.mjs`）锁定同步根包、`packages/*/package.json` 与 `integrations/paseo-provider-tau/package.json` 并归档 `CHANGELOG.md`（详见 [docs/releasing.md](docs/releasing.md)）。
- **实机启动**：
  - 交互式 CLI：`pnpm dev`
  - Headless 控制面 + 静态 WebUI：`pnpm web:build && pnpm serve`（默认监听 `http://127.0.0.1:3030`，可通过 `TAU_PORT` 覆盖）
  - WebUI 前端热更新调试：`pnpm web:dev`（Vite HMR，自动代理 `/sessions`、`/health` 至 `127.0.0.1:3030`）

---

## 3. 架构硬约束与 Non-Goals

- **单向分层与聚焦依赖策略**：严格遵守 [docs/architecture.md](docs/architecture.md) 中的依赖方向表——核心层（`@tau/core`：`packages/core/src/{core,security,session}/`）保持自研可控、只依赖抽象接口，不耦合具体厂商、存储、沙箱或 UI；外围层（协议适配、Web 控制面、轻量 WebUI、CLI/工具链）允许按需引入成熟、聚焦的轻量依赖，但禁止引入庞大第三方 Agent 编排框架。
- **内核生产级质量基线**：核心层（`@tau/core`）按接近生产级工程标准设计而非玩具原型——避免隐式全局初始化导致的时序耦合与静默退化、确保异步挂起与 WASM/子进程资源零泄漏；先做健壮抽象，待代码量显著膨胀时再做取舍。
- **安全底线红线（不可回归）**：任何文件修改/命令执行默认走 Fail-Closed 审批（未注入审批器即拒绝）、覆写前强制自动备份、物理删除（`rm` / `unlink` / `git clean` 等）永久硬禁、macOS 下默认启用 `SeatbeltExecutor` 锁死工作区写边界（详见 [docs/features/261204-safety-guardrails.md](docs/features/261204-safety-guardrails.md)）。
- **明确不做（Non-Goals）**：
  1. 不做重型沙箱内核（Firecracker / 自研 seccomp / 容器编排集群），仅做轻量 `CommandExecutor` 包装。
  2. 不做完整 LSP 客户端集成。
  3. 不做向量数据库 / Embedding RAG。
  4. 不引入重型全屏终端 TUI 框架（如 React Ink / OpenTUI）；交互终端仅采用轻量内联差分引擎 `pi-tui` 并保留 `readline` 非 TTY 降级。
  5. 暂不做 Anthropic 专有适配器（用户无对应账号）。

---

## 4. 已验证的关键坑点（改动时切勿回归）

1. **CLI 的 `Ctrl+C` 与 TTY Raw Mode**（`packages/cli/src/surfaces/cli.ts`）：
   - 通过 `pnpm dev` 启动时存在 `pnpm -> tsx -> node` 进程树；若轮次执行期间退出 raw mode，按 `Ctrl+C` 会向整个前台进程组发系统 `SIGINT`，导致外层 `pnpm/tsx` 直接杀掉会话。
   - 因此执行轮次期间必须保持 TTY `setRawMode(true)` 在进程内拦截 `\x03` 调用 `agent.abort()`；遇到危险命令交互审批时，必须通过 `suspendRawMode()` / `restoreRawMode()` 临时切回 `readline`。
2. **中断 / Steering 时的 LLM 协议自洽**（`packages/core/src/core/agent-loop.ts`）：
   - 任何被 `abort()` 或 `steer()` 跳过的 `tool_use` 都必须补齐合成 `tool_result(isError: true)`，否则下一轮 LLM 请求会因 `tool_use`/`tool_result` 不配对报 400。
3. **Ollama Cloud 思考链字段兼容**（`packages/ai/src/adapters/openai.ts`）：
   - 必须同时解析 `delta.reasoning_content` 与 `delta.reasoning`。
4. **WebStorm Mermaid 渲染兼容**（`docs/**/*.md`）：
   - 避免嵌套 `subgraph`、子图内 `direction` 指令与节点内联 `:::class` 简写；`sequenceDiagram` 中**禁止使用 `Loop` 作为 participant ID**（与保留关键字 `loop` 冲突）；配色统一使用浅底深字高对比柔和色系。
5. **Bash Tree-sitter WASM 审查与策略异步契约**（`packages/core/src/security/bash-ast.ts`、`policy.ts`）：
   - `tree-sitter-bash` 自带预编译 `tree-sitter-bash.wasm`，`pnpm-workspace.yaml` 须保持 `allowBuilds.tree-sitter-bash: false` 以禁用原生 `node-gyp-build`（同文件的 `protobufjs: false` 为 `pi-ai` 间接依赖的构建脚本禁用项，同样勿删）；
   - `tree-sitter-bash` 解析 `cd ... && cmd 2>/dev/null | head` 时会将 `list` 挂在 `redirected_statement` 下再挂入 `pipeline`，遍历只读 AST 必须递归展开复合节点；
   - 每次 `parser.parse()` 后必须在 `finally` 中调用 `tree.delete()` 释放 WASM 堆内存；`SecurityPolicy.evaluate()` 采用 `PolicyDecision | Promise<PolicyDecision>` 单飞懒加载（入口可选 `warmupBashAstParser()`），切勿退回漏调即静默降级的隐式全局 `init()`。
6. **依赖锁文件同步与 CI 干净环境测试隔离**（`pnpm-lock.yaml`、`.github/workflows/ci.yml`、`packages/*/tests/`）：
   - 只要改动任意工作区 `package.json` 的 `dependencies` / `devDependencies`，当次提交必须同步执行 `pnpm install --lockfile-only` 并提交 `pnpm-lock.yaml`（可用 `node scripts/release.mjs --check-only` 离线快速复核），避免本地因根包依赖提升侥幸通过而 CI `pnpm install --frozen-lockfile` 报 `ERR_PNPM_OUTDATED_LOCKFILE`；
   - 凡是通过 `spawn` 启动子进程测试 CLI / ACP / Server 的集成测试，必须显式传入确定性隔离 `env`（如占位 `OPENAI_API_KEY`、`TAU_PROVIDER`），绝不隐式依赖本机 `.env` 或 `~/.tau/config.json`。

---

## 5. 开发与提交流程

- **文档组织约定**：路线图以特性为单位组织（不预设版本号或 Phase 编号）；中大型特性的详细设计、技术选型与暂缓评估均以 `YYMMDD-<slug>.md` 写入 `docs/features/` 并由 [docs/roadmap.md](docs/roadmap.md) 引用；可复现的对照实验与多模型行为锯齿体检报告放 `docs/experiments/`；学习笔记、架构调研与决策备忘放 `docs/notes/`；历史设计基线放 `docs/archive/`。
- **工作节奏**：
  1. **设计先落盘**：启动中大型特性前，先对齐待讨论项与取舍，并将采纳方案写入对应 `docs/features/YYMMDD-<slug>.md`（含备选对比与理由，便于日后追溯）；
  2. **实现后复盘**：每完成一个特性，先跑通类型检查与测试，再同步更新 [docs/roadmap.md](docs/roadmap.md) 状态、在对应 `docs/features/` 文档中勾选实现清单并补齐「关键设计决策与取舍 / 落地模块与工程坑点」、在 [CHANGELOG.md](CHANGELOG.md) 的 `[Unreleased]` 区块记录摘要。
- **Git 提交与发版纪律**：采用 Conventional Commits（如 `feat(acp): ...`、`fix:`、`docs:`），除非用户明确要求，不要擅自 `git commit` 或 `git push`。日常建议按特性小步推送 `main` 让 GitHub Actions CI 随时兜底；切版本发版前必须先确认 `main` 最新 CI 绿灯，再执行 `pnpm release` 打 Tag。
