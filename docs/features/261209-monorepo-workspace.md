# 特性设计：`pi` 风格 5 包 Monorepo 架构演进

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Done`（已完成，通过 `tsc -b`、`tsconfig.check.json`、77/77 单测、3/3 离线 Eval 与 Paseo 插件类型检查） |
| **对应知识层** | 全栈工程基础设施（TypeScript Monorepo / Project References / 分层测试） |
| **预计增量** | 结构迁移 + Workspace / TS / Vitest / CI / Release / Paseo 入口适配（零业务逻辑变更） |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [releasing.md](../releasing.md) · [261209-lightweight-webui.md](./261209-lightweight-webui.md) |

---

## 1. 目标与动机

借鉴 `pi-mono` 的克制粗粒度分包哲学（同时吸收 `deepseek-harness` 的源码直读与 Vitest 分层实践），将 Tau 从单包仓库演进为 **5 包 pnpm Workspace Monorepo**，在引入轻量 WebUI、多模型 `pi-ai` 与 `pi-tui` 之前一次性锁死工程边界：
1. **编译期单向依赖护栏**：通过 `package.json` `workspace:*` 与 TypeScript Project References (`tsc -b`)，从物理上锁死依赖方向（`@tau/core` 无法引用任何 UI/HTTP/CLI 或工具实现）。
2. **多运行时隔离**：纯 Node 内核、可编程 Agent SDK、终端 CLI/TUI/Server、浏览器 DOM/React WebUI 与 Paseo 插件各自拥有独立的 `package.json` 与 `tsconfig.json`，避免依赖和全局类型（如 `DOM`）互相污染。
3. **对齐现代 TS Agent 工程实践**：练透 pnpm workspace、`exports` 条件导出、`composite` 构建、源码直读防双份单例与多包发版同步。

---

## 2. 5 包架构拓扑（精准对齐 `pi-mono`）

```mermaid
flowchart TB
  WEB["@tau/web (packages/web) · 浏览器轻量 SPA (下一步初始化)"]
  CLI["@tau/cli (packages/cli) · tau bin / CLI / pi-tui / ACP / Hono Server"]
  EVALS["@tau/evals (packages/evals) · 私有 Trajectory Evals 基准套件"]
  AGENT["@tau/agent (packages/agent) · Tools / Sandbox / Skills / MCP / SessionManager / Runtime"]
  CORE["@tau/core (packages/core) · TauAgent / Session / Security / Extensions / Observability"]
  AI["@tau/ai (packages/ai) · LLMProvider / Retry / OpenAI & pi-ai 适配 / Multimodal"]

  WEB -.共享类型契约.-> CORE
  CLI --> AGENT
  CLI --> CORE
  CLI --> AI
  EVALS --> AGENT
  EVALS --> CORE
  EVALS --> AI
  AGENT --> CORE
  AGENT --> AI
  CORE --> AI

  classDef ui fill:#e8f4fd,stroke:#3b82f6,color:#1e293b
  classDef app fill:#fef3c7,stroke:#d97706,color:#1e293b
  classDef core fill:#dcfce7,stroke:#16a34a,color:#1e293b
  classDef base fill:#f3e8ff,stroke:#7c3aed,color:#1e293b
  classDef eval fill:#fce7f3,stroke:#db2777,color:#1e293b
  class WEB ui
  class CLI,AGENT app
  class CORE core
  class AI base
  class EVALS eval
```

| 包名 | 目录 | 对标 `pi-mono` | 迁入现有代码 | 允许依赖边界 |
| :--- | :--- | :--- | :--- | :--- |
| **`@tau/ai`** | `packages/ai` | `pi-ai` | `src/ai/` | 仅模型适配相关依赖（如 `pi-ai`），零核心循环依赖 |
| **`@tau/core`** | `packages/core` | `pi-agent-core` | `src/core/`、`src/session/`、`src/security/`、`src/extensions/`、`src/observability/`、`src/version.ts` | 仅依赖 `@tau/ai`、`zod` 及少量安全/解析聚焦库（`diff`、`web-tree-sitter`） |
| **`@tau/agent`** | `packages/agent` | `pi-coding-agent` (SDK) | `src/tools/`、`src/skills/`、`src/mcp/`、`src/surfaces/session-manager.ts`、`src/surfaces/approval-coordinator.ts` + 后续抽离的 `runtime.ts` | 依赖 `@tau/core`、`@tau/ai` 及工具/协议依赖（MCP SDK、`tinyglobby`、`defuddle`、`jiti`）；可作为完整可编程 Agent SDK 独立嵌入 |
| **`@tau/cli`** | `packages/cli` | `pi-coding-agent` (CLI/TUI) | `src/surfaces/{cli,acp,server,banner}.ts` + 后续 `tui.ts`、`event-bus.ts` | 保持极致薄壳，仅承载交互与网关入口；依赖 `@tau/agent`、`@tau/core`、`@tau/ai` 及入口依赖（`commander`、`pi-tui`、`hono`、ACP SDK） |
| **`@tau/web`** | `packages/web` | `pi-web-ui` | 第 0 步不建空壳，紧随下一步「轻量自建 WebUI」特性初始化 | 纯浏览器端依赖（`react`、`streamdown`、`diff`、`lucide-react`），构建产物由 `@tau/cli` 静态托管 |
| **`@tau/evals`** | `packages/evals` | `pi-evals`（最新 `pi` 1.8） | 原根 `evals/` 与 `tests/observability-evals.test.ts` | 私有评测工作区包（`"private": true`），依赖 `@tau/agent` / `@tau/core` / `@tau/ai`，独立隔离评测工具链与多模型基准依赖 |

> 命名与私有策略：根 `package.json`（`"name": "tau"`, `"private": true`）仅作 Workspace Root；内部包统一命名 `@tau/*` 并标记 `"private": true`（未来若公开发布至 npm 再评估 scope 调整）。

---

## 3. 测试分层归属（对齐 `pi-mono` + `deepseek-harness`）

借鉴 `pi-mono`（每包自带测试目录、跨层测试自然归属上层消费包）与 `deepseek-harness`（根 `vitest.config.ts` 统一调度 + 源码路径优先解析），在不拆碎任何既有测试文件的前提下，**15 个既有测试按真实依赖边界 100% 严格单向归位**：

| 测试目录 | 归属测试文件 | 依赖边界与运行环境 |
| :--- | :--- | :--- |
| **`packages/ai/tests/`** | `sse-openai.test.ts` | 仅依赖 `@tau/ai`（Node） |
| **`packages/core/tests/`** | `agent-loop.test.ts`、`queue.test.ts`、`session.test.ts` | 仅依赖 `@tau/core`、`@tau/ai`（Node） |
| **`packages/agent/tests/`** | `tools.test.ts`、`web-search.test.ts`、`skills-memory-loader.test.ts`、`resilience-subagent.test.ts`、`security.test.ts`、`extensions.test.ts` | 验证工具、安全策略与扩展钩子在真实工具上的完整联动；仅依赖 `@tau/agent`、`@tau/core`、`@tau/ai`（Node） |
| **`packages/cli/tests/`** | `banner.test.ts`、`acp.test.ts`、`sandbox-server.test.ts`、`mcp.test.ts`（含 ACP 桥接验证） | 依赖 `@tau/cli` 及下层包（Node） |
| **`packages/web/tests/`** | 后续轻量 WebUI 前端测试 | 独立浏览器 DOM 测试环境（`happy-dom` / `jsdom`），与 Node 包彻底隔离 |
| **`packages/evals/tests/`** | `observability-evals.test.ts` | 归位 `@tau/evals`，横跨可观测与 Trajectory Evals 套件（Node），根目录不再散落 `tests/` 与 `evals/` |

- **运行方式**：根目录提供统一的 `vitest.config.ts`（统一扫描 `packages/*/tests/**/*.test.ts`，支持 `pnpm test` 一次性全跑，也支持 `vitest run packages/core` 或 `pnpm --filter @tau/core test` 按包单跑）；后续各包新增纯单测均就近落入对应 `packages/<pkg>/tests/`。

---

## 4. 关键工程细节

1. **开发/测试期直读源码与杜绝“双份单例”（借鉴 `deepseek-harness`）**：
   - 各包 `package.json` 的 `exports` 在开发期指向 `./src/index.ts`（或通过统一导出条件 + `tsconfig.base.json` `paths` 映射）；
   - 根 `vitest.config.ts` 显式将 `@tau/*` 别名解析至 `packages/*/src/index.ts`，确保改完下层包后**零预构建即刻生效**、IDE `Cmd+Click` 直达 `.ts` 源码，且彻底避免同时加载 `src/` 与构建产物 `dist/` 导致的隐蔽双份模块单例 Bug；
   - 生产打包与分发 `tau` bin 时统一通过 `tsc -b` / `tsup` 输出 `dist/`。
2. **统一根 TS 配置与 Project References**：
   - 新增 `tsconfig.base.json` 承载 `strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`、`module: NodeNext`、`composite: true`；
   - 根 `pnpm-workspace.yaml` 声明 `packages: ["packages/*"]`（保留 `allowBuilds.esbuild: true`）；
   - 根 `package.json` 保留全部既有快捷脚本（`dev`、`serve`、`acp`、`typecheck`、`test`、`test:watch`、`eval`、`eval:live`、`release`），开发体验零割裂。
3. **版本号真相源与同步发版**：
   - `src/version.ts` 迁至 `packages/core/src/version.ts`，通过 `new URL("../package.json", import.meta.url)` 直接读取 `@tau/core/package.json`（打包后不依赖仓库根目录结构）；
   - 升级 `scripts/release.mjs`，同步锁定更新 **根 `package.json`、`packages/*/package.json` 与 `integrations/paseo-provider-tau/package.json`** 的版本号。
4. **Paseo 插件入口同步**：
   - 同步更新 [integrations/paseo-provider-tau/server/provider.ts](../../integrations/paseo-provider-tau/server/provider.ts) 中的 ACP 启动入口路径（由 `src/surfaces/acp.ts` 更新为 `packages/cli/src/surfaces/acp.ts`），并同步更新该插件的 `README.md` 与 `OVERVIEW.md`，确保本机 Paseo 无缝可用。

---

## 5. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **分包粒度与执行时机** | 方案 1：对齐 `pi-mono` 的 5 包粗粒度；方案 2：合并 `ai` 进 `core` 为 4 包；超细粒度（如 `deepseek-harness` 80+ 包） | **方案 1（≤5 核心包）+ 作为 `v0.3.0` 第 0 步前置执行** | 在引入 WebUI / 多模型前先用 `tsc -b` 物理锁死单向分层与 Node/DOM 运行时隔离，同时避免超细粒度带来的 workspace 样板负担 |
| **测试目录归属** | 方案 A：15 个旧测试留在根 `tests/`；方案 B：立刻拆碎并增建 `tests/integration/`；参考 `pi` / `deepseek-harness` 按包就近归位 | **不拆碎文件，按真实单向依赖全部归位 `packages/*/tests/` + 根 `vitest.config.ts` 统一调度** | 实测全部 15 个测试天然契合单向依赖（`ai` 1 / `core` 3 / `agent` 6 / `cli` 4 / `evals` 1），兼顾按包单跑与全量一键回归 |
| **`evals/` 归属** | 留在仓库根目录 `evals/` + `tests/observability-evals.test.ts` | **迁入私有包 `packages/evals`（`@tau/evals`）** | 对标最新 `pi` 的 `pi-evals`，消除根目录散落的 `evals/` 与 `tests/`，隔离后续多模型评测依赖 |
| **`SessionManager` / `ApprovalCoordinator` 位置** | 留在 `@tau/cli` vs. 下沉至 `@tau/agent` | **下沉至 `@tau/agent`** | 两者零 HTTP/CLI 依赖，下沉后 `@tau/agent` 成为完整可编程 Agent SDK，`@tau/cli` 保持纯薄壳 |
| **开发期跨包解析** | 每次改动预构建 `dist/` vs. 源码直读 | **`exports` 指向 `./src/index.ts` + 根 `vitest.config.ts` 源码别名** | 借鉴 `deepseek-harness`，消除跨包改动重构建摩擦，且杜绝 `src/` 与 `dist/` 并存造成的双份模块单例 Bug |
| **`packages/web` 初始化时机** | Step 0 建空壳 vs. 紧随下一步 WebUI 特性初始化 | **延后至下一步「轻量自建 WebUI」特性初始化** | 避免空目录与闲置前端依赖，并将 WebUI 调整为 Monorepo 之后紧接落地的特性 |

### 落地现状校准
- 最终工作区包含 6 个私有包：`packages/{ai,core,agent,cli,evals,web}`（其中 `@tau/web` 已在紧随其后的 WebUI 特性中初始化完成）；
- 类型校验统一收敛为 `tsc -b && tsc --noEmit -p tsconfig.check.json`（覆盖 `src/` 与全部 `packages/*/tests/`），`packages/core/src/version.ts` 在后续全局 CLI 打包时升级为向上查找最近 `package.json` 以兼容 `dist-bin/tau.mjs` 单文件产物。

---

## 6. 验收标准与实现清单

### 验收标准
- `./node_modules/.bin/tsc -b && ./node_modules/.bin/tsc --noEmit -p tsconfig.check.json`（覆盖全包源码与测试）零报错；
- `./node_modules/.bin/vitest run` 全量包内测试（`packages/*/tests/`）100% 通过，且支持按单包过滤运行；
- `./node_modules/.bin/tsx packages/evals/src/runner.ts --mock` 离线回归全绿；
- `integrations/paseo-provider-tau` 的 `tsc --noEmit` 通过且指向新 ACP 入口。

### 实现清单
- [x] 更新 `pnpm-workspace.yaml`、根 `package.json` 与 `tsconfig.base.json` / 根 `tsconfig.json`，建立 `packages/{ai,core,agent,cli,evals}` 工作区包骨架与 TypeScript Project References
- [x] 将现有 `src/` 与 `evals/` 按职责无损迁移至 `packages/{ai,core,agent,cli,evals}/src/`（含 `SessionManager` 与 `ApprovalCoordinator` 归位 `@tau/agent`，`version.ts` 归位 `@tau/core`），补齐各包 `package.json`、`tsconfig.json` 与 `src/index.ts` 导出
- [x] 配置根 `vitest.config.ts`（`@tau/*` 源码直读映射 + 全包 `packages/*/tests/**/*.test.ts` 发现），并将 15 个既有测试按严格单向依赖全部归位至 `packages/{ai,core,agent,cli,evals}/tests/`（顺带补齐 6 个测试文件的严格类型标注）
- [x] 更新根脚本、`integrations/paseo-provider-tau/`（入口路径与文档）、`.github/workflows/ci.yml`（沿用根脚本自动适配）与 `scripts/release.mjs`（锁定同步全包与 Paseo 插件版本）
- [x] 跑通全量 `typecheck`（`tsc -b` + `tsconfig.check.json`）、`vitest run`（全量 15/15 77 tests + 单包验证）、`eval --mock`（3/3）与 `paseo-provider-tau` 类型检查
- [x] 同步更新 `docs/architecture.md` 模块路径、`docs/roadmap.md` 状态与 `CHANGELOG.md` `[Unreleased]` 区块
