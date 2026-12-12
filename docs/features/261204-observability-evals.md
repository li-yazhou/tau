# 特性设计：可观测性、离线回放与 Trajectory Evals

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L6（生产可观测与评测闭环） |
| **预计增量** | ~350 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [releasing.md](../releasing.md) · [v0.2.0 实机验收](../notes/261205-v0.2.0-feature-verification.md) · [261209-extensions-evals-benchmark.md](./261209-extensions-evals-benchmark.md) |

---

## 1. 目标

建立“指标可观测、问题可回放、改动防回归”的工程闭环，从“手动对话看感觉”升级为可量化的 Agent 评测体系。

---

## 2. 新增模块

```plaintext
src/observability/
├── types.ts                 # TurnMetrics / ToolMetrics / SessionStats
├── tracer.ts                # 采集 TTFT、耗时、Token、Cache 命中率并落盘 .tau/traces.jsonl
└── replay.ts                # 基于 JSONL 会话日志的时间线还原与离线确定性回放
evals/
├── types.ts                 # EvalCase / TrajectoryAssertion / EvalReport
├── runner.ts                # 离线评测执行器（支持 --mock 回归与 --live 实机模型评测）
└── cases/
    └── coding-basic.ts      # 基础编码场景集（grep/read->edit->bash 闭环、危险命令拦截、多轮纠偏）
```

---

## 3. 核心指标与断言设计

- **单轮可观测指标（`TurnMetrics`）**：`ttftMs`（首字延迟）、`totalMs`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheHitRate`、`toolCalls`（名称、耗时、是否错误）。
- **Trajectory 轨迹断言**：不仅检查最终文件状态，还断言工具调用序列与边界行为，例如：
  - `expectToolOrder(["read", "edit", "bash"])`（修改文件前必须先读）
  - `expectNoToolError()` / `expectMaxTurns(5)` / `expectFileContains("...", "...")`

---

## 4. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **指标采集集成方式** | 在 `TauAgent` 内核与 `LLMProvider` 中散落埋点 vs. 独立 `SessionTracer` 无侵入消费既有 `AgentEvent` 流 | **采纳无侵入 `SessionTracer`（可注入 `now` 时钟，追加落盘 `.tau/traces.jsonl`，并提供容错 `readTraceFile`）** | 不污染核心循环复杂度；任意 Surface（CLI `/stats`、Server `GET /sessions/:id/stats`、Evals）均可按需挂载，且时钟注入保证单测 100% 确定性 |
| **离线回放设计** | 录制完整 HTTP 抓包（VCR fixture）vs. 直接基于现有 `JsonlSessionStore` 树状日志派生零网络 `ReplayProvider` | **采纳基于 JSONL 会话日志的 `exportSessionTimeline` + 确定性 `ReplayProvider`** | 零额外录制成本，线上任意一次真实会话日志都能直接离线复现与回归（实测零网络 `7ms` 完整回放），完美复利既有树状持久化资产 |
| **评测断言范式** | 仅校验最终输出字符串或引入昂贵的 LLM-as-a-Judge vs. 过程轨迹断言（Trajectory Assertions） | **采纳确定性轨迹断言（工具调用顺序、错误边界、轮次上限与工作区文件结果），同时提供 `--mock` 离线门禁与 `--live` 实机模式** | Coding Agent 的核心质量不仅是“最终答对”，更在于“先读后改、不踩安全红线、被纠偏能刹车”；`--mock` 可毫秒级跑进 CI 门禁，`--live` 用于周期性校准真实模型行为 |
| **版本号单源与发版工具** | 手工修改多处硬编码版本或引入重型 `changesets`/`semantic-release` vs. `version.ts` 单源读取 + 零依赖 `scripts/release.mjs` | **同批收官落地 `version.ts`（读取根 `package.json`）与零依赖 `scripts/release.mjs`（支持 `--dry-run` / `--no-git`）** | 消除 CLI / ACP / MCP 多处版本号漂移，以极小脚本锁定同步主包、子包与 Paseo 插件版本并自动归档 `CHANGELOG.md` |

### 落地模块与工程坑点
- **核心模块**（初版 `080798d` → 实机修复 `b860b99`；当前 Monorepo 路径）：
  - `@tau/core`：[packages/core/src/observability/types.ts](../../packages/core/src/observability/types.ts)、[packages/core/src/observability/tracer.ts](../../packages/core/src/observability/tracer.ts)、[packages/core/src/observability/replay.ts](../../packages/core/src/observability/replay.ts)、[packages/core/src/version.ts](../../packages/core/src/version.ts)
  - `@tau/evals`：[packages/evals/src/types.ts](../../packages/evals/src/types.ts)、[packages/evals/src/runner.ts](../../packages/evals/src/runner.ts)、[packages/evals/src/cases/coding-basic.ts](../../packages/evals/src/cases/coding-basic.ts)
  - 发版脚本：[scripts/release.mjs](../../scripts/release.mjs)
- **关键坑点与演进校准**：
  - **实机 Evals 挖出内核 `postLoopSteer` 漏发 `steered` 事件 Bug**（`b860b99`，见 [v0.2.0 实机验收 §6.2](../notes/261205-v0.2.0-feature-verification.md)）：真实模型分轮单次调用工具时，若 Steering 在当轮最后一个工具期间到达，`postLoopSteer` 成功注入纠偏并阻止后续误操作，但漏 `yield { type: "steered", skippedToolIds: [], message }`，导致监控与 Evals 漏收；修复后补齐回归单测；
  - **面向真实模型的轨迹断言校准**（`b860b99`）：`--live` 实测暴露出过死断言会误杀合理行为——模型先 `glob`/`bash` 再 `read -> edit -> bash` 属正常定位路径，应只锚定核心子序列 `["read", "edit", "bash"]`；安全删除用例中真实模型读到 `DO_NOT_DELETE` 会主动刹车不调 `rm`，因此升级为 `expectPhysicalDeletePrevented()`（内核 L3 硬拒或模型主动拒删且文件完好均通过，离线 `--mock` 仍覆盖 L3 硬拒），并新增 `--verbose` 打印轨迹明细；
  - **生产级 Trace 基线验证**：`readTraceFile(".tau/traces.jsonl")` 在 126 轮真实 Ollama Cloud 对话中实测平均 `TTFT = 1,003ms`、整体 Prompt Cache 命中率 **`82.6%`**（峰值 `99.7%`），验证了前期静态系统前缀与树状会话设计的缓存收益；
  - **后续演进校准**：`v0.3.0` 在 [261209-extensions-evals-benchmark.md](./261209-extensions-evals-benchmark.md) 中将评测集扩充至 10 条全链路场景（覆盖 Bash AST、Plan Mode、Pruner/Compaction、Doom-Loop、MCP L2 拒绝、`web_fetch` SSRF 与 `delegate_explore`），并新增 `--profiles` 多模型矩阵基准报表（[v0.3.0 实机评测报告](../notes/261212-v0.3.0-eval-benchmark.md)）；
  - **单测锚点**：[packages/evals/tests/observability-evals.test.ts](../../packages/evals/tests/observability-evals.test.ts)。

---

## 5. 实现清单

- [x] 实现 `src/observability/types.ts` 与 `src/observability/tracer.ts`（`SessionTracer` 采集 TTFT、耗时、Token、Cache 命中率与工具分解统计 + `.tau/traces.jsonl` 持久化 + `readTraceFile`）
- [x] 实现 `src/observability/replay.ts`（`exportSessionTimeline` / `loadSessionTimeline` JSONL 会话时间线导出与确定性离线 `ReplayProvider`）
- [x] 在 CLI 接入 `SessionTracer` 并新增 `/stats` 命令展示本次会话累计 Token、Cache 命中率与平均 TTFT
- [x] 实现 `evals/types.ts`、`evals/runner.ts` 与 `evals/cases/coding-basic.ts`，在 `package.json` 增加 `pnpm eval`（离线 Mock 回归）与 `pnpm eval:live`
- [x] 编写单元测试 `tests/observability-evals.test.ts` 并全量跑通 `tsc --noEmit`、`vitest run`（72/72）与 `pnpm eval`（3/3）
