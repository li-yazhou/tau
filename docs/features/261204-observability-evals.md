# 特性设计：可观测性、离线回放与 Trajectory Evals

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L6（生产可观测与评测闭环） |
| **预计增量** | ~350 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) |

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

## 4. 实现清单

- [x] 实现 `src/observability/types.ts` 与 `src/observability/tracer.ts`（`SessionTracer` 采集 TTFT、耗时、Token、Cache 命中率与工具分解统计 + `.tau/traces.jsonl` 持久化 + `readTraceFile`）
- [x] 实现 `src/observability/replay.ts`（`exportSessionTimeline` / `loadSessionTimeline` JSONL 会话时间线导出与确定性离线 `ReplayProvider`）
- [x] 在 CLI 接入 `SessionTracer` 并新增 `/stats` 命令展示本次会话累计 Token、Cache 命中率与平均 TTFT
- [x] 实现 `evals/types.ts`、`evals/runner.ts` 与 `evals/cases/coding-basic.ts`，在 `package.json` 增加 `pnpm eval`（离线 Mock 回归）与 `pnpm eval:live`
- [x] 编写单元测试 `tests/observability-evals.test.ts` 并全量跑通 `tsc --noEmit`、`vitest run`（72/72）与 `pnpm eval`（3/3）
