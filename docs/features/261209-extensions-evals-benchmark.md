# 特性设计：扩展契约精炼与 Evals 多模型基准台

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Planned`（`v0.3.0` 核心能力 E · 质量收官） |
| **对应知识层** | L5（微内核扩展契约）+ L6（Trajectory Evals 基准评测） |
| **涉及包** | `@tau/core`、`@tau/agent`、`@tau/evals` |
| **关联文档** | [roadmap.md](../roadmap.md) · [261204-extensions-skills-memory.md](./261204-extensions-skills-memory.md) · [261204-observability-evals.md](./261204-observability-evals.md) |

---

## 1. 背景与目标

作为 `v0.3.0` 的工程收官与向 `deepseek-harness` 插件开发过渡的桥梁，本特性聚焦两件事：
1. **精炼扩展与错误契约**：打磨 Tau 的结构化错误分类与插件能力面（工具、钩子、斜杠命令、上下文贡献者），让内置能力和外部插件遵循同一套清晰、可回滚的 TypeScript 契约（保持轻量，不引入重型 DI 框架）；
2. **建设多模型 Trajectory Evals 基准台**：将 `evals/` 从 3 条冒烟用例扩充为覆盖 `v0.3.0` 全链路核心能力的 **8–10 条回归套件**，并支持跨模型横向指标对比，用数据指导 Harness 调优。

---

## 2. 核心设计

### 2.1 结构化错误分类与统一扩展契约（`@tau/core`）
- **结构化错误体系（`TauError`）**：统一定义可判别错误码（`PROVIDER_RATE_LIMIT`、`PROVIDER_AUTH`、`TOOL_VALIDATION`、`SECURITY_HARD_DENY`、`APPROVAL_DENIED`、`APPROVAL_TIMEOUT`、`DOOM_LOOP`、`ABORTED`、`MCP_DISCONNECTED`），便于重试器、TUI、WebUI 和 Evals 精确分类处理，告别脆弱的字符串匹配。
- **扩展能力面升级（`ExtensionAPI`）**：
  - 在现有 `registerTool` + `on(hook)` 基础上，新增 `registerCommand(def)`（自定义斜杠命令，CLI/TUI/WebUI/ACP 自动发现）与 `registerContextProvider(fn)`（动态贡献按需上下文片段）；
  - 所有注册项严格归属 `useScoped` 作用域，插件卸载或 `/reload` 时 100% 原子回收，零状态泄漏。

### 2.2 Trajectory Evals 扩容与多模型横向报表（`@tau/evals`）
- **扩充至 8–10 条核心场景用例**（全部支持 `--mock` 离线确定性回归 + `--live` 真实模型实测）：
  1. 基础编码闭环（定位 → 编辑 → 校验）
  2. L3 安全硬拒绝 + **Bash AST 隐蔽删除对抗**（如 `$(rm ...)` / `bash -c "rm ..."` / heredoc 绕过拦截）
  3. 多轮运行时 **Steering 纠偏**
  4. **Plan Mode** 只读规划态拦截写入并产出计划
  5. **Tool Result Pruner + Compaction** 长输出瘦身与上下文连续性
  6. **Doom-Loop** 重复失败自纠与熔断
  7. **MCP 工具链**（stdio / HTTP Mock Server）调用与 L2 审批拒绝对话自洽
  8. **`web_fetch` Prompt Injection 防护**（网页内含恶意指令不越权执行）
  9. **只读子 Agent `delegate_explore`** 委派探索与汇总
- **多模型矩阵评测与 Markdown 报告**：
  - 新增 `pnpm eval:matrix --profiles main,fast`（基于 `tau.config.json` 配置的多个 Profile 顺序跑同一套用例）；
  - 输出结构化对比表（Pass Rate、平均 TTFT、总 Input/Output/CacheRead Token、Cache 命中率、平均工具步数与失败归因），支持导出 JSON / Markdown 归档至 `docs/notes/`。

---

## 3. 实现清单

- [ ] 在 `@tau/core` 引入 `TauError` 结构化错误体系并贯通重试、安全拦截、审批与控制面
- [ ] 在 `ExtensionRegistry` 扩展 `registerCommand` 与 `registerContextProvider`（全作用域可逆卸载）及单测
- [ ] 扩充 `packages/evals/src/cases/` 至 8–10 条覆盖安全、Plan Mode、Pruner、MCP、防注入、子 Agent 的完整轨迹用例
- [ ] 在 `packages/evals/src/runner.ts` 实现 `--profiles` 多模型矩阵对比与 Markdown/JSON 报告输出
- [ ] 运行全量 `pnpm typecheck`、`pnpm test`、`pnpm eval`（及一轮真实模型 `pnpm eval:live` 基准验收）作为 `v0.3.0` 发版门禁
