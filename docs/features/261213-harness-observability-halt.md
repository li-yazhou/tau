# 特性设计：熔断即时止派、空摘要保护与逐轮机制可观测性

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-13 |
| **状态** | `Done`（第一批 · 内核纠偏与白盒可观测底座，2026-12-19 落地） |
| **对应方向** | Agent Harness 内核（L3 执行循环 + L4 上下文治理 + L6 机制观测） |
| **涉及包** | `@tau/core`（可选小改动透传至 `@tau/evals` 消费） |
| **关联文档** | [roadmap.md](../roadmap.md) · [261213-multidim-evals-reliability.md](./261213-multidim-evals-reliability.md) · [261212-v0.3.0-eval-benchmark.md](../notes/261212-v0.3.0-eval-benchmark.md) |

---

## 1. 背景与源码实证

对 `v0.3.0`（`main` `44ce2a5`）内核代码逐行核验后，发现三处直接影响执行可靠性与评测可信度的底层缺口：

1. **熔断触发后未阻断同轮剩余工具派发（内核正确性 Bug）**
   - 在 [agent-loop.ts](../../packages/core/src/core/agent-loop.ts) 的 `while (i < toolUses.length)` 工具执行循环中，`observeDoomLoop()` 在串行工具结束或只读并发批次收齐后会设置 `doomHaltMessage`，但循环体内从未检查 `doomHaltMessage`，而是直到循环尾部才返回 `turn_end(reason: "doom_loop")`。
   - 后果：若同一条助手消息包含 `[failing_tool(触达 halt), write_file(...)]`，后面的写入工具仍会触发审批请求甚至真正落盘；此外，当 `steeredMessage` 与 `doomHaltMessage` 同时出现时，尾部逻辑会把 steer 文本写入消息历史后直接 `doom_loop` 返回，导致纠偏意图静默丢失。
2. **摘要异常或空输出时静默覆盖会话上下文（上下文数据安全隐患）**
   - 在 [compactor.ts](../../packages/core/src/session/compactor.ts) 中，`compact()` 若遇到模型返回空文本或流异常终止，会兜底生成 `"(empty summary)"` 并由 `compactNow()` 推进 `leafId`、清空当前内存消息与 Pruner 状态，造成不可逆的上下文丢失。
3. **机制触发证据在压缩重置后丢失，评测无法还原逐轮因果（白盒观测缺口）**
   - 在 [agent-loop.ts](../../packages/core/src/core/agent-loop.ts) 中，每轮先执行 `pruner.project()`、可能触发 `compactNow()`（其内部会调用 `pruner.reset()` 清空 `frozenRecords` 与 `savedEstimatedTokens` 快照），随后才发出 `turn_start`。
   - 评测 Runner 仅在运行结束后读取一次 `agent.getPruner()?.getStats()`，无法回答“哪一轮触发了裁剪、当时省了多少估算 Token、裁剪后是否被压缩重置、循环告警是否真正送达下一次模型请求”。

本特性按 **「熔断即时止派 → 压缩提交前保护 → 逐轮机制可观测性」** 顺序全部在 `@tau/core` 内闭环落地，保持外部 `AgentEvent`、CLI、ACP、SSE 协议 100% 向后兼容。

---

## 2. 核心设计

### 2.1 熔断即时止派与边界信号优先级

1. **只进不退的停止态与统一派发前闸门**
   - 在 `while (i < toolUses.length)` 顶部（每次准备派发下一批只读并发工具或单个串行工具之前）统一按固定优先级检查终止信号：
     **`signal.aborted`（取消） > `doomHaltMessage !== undefined`（熔断） > `controlQueue.drainSteer()`（纠偏）**。
   - 一旦命中 `abort` 或 `doom_loop`，立即对尚未启动的 `toolUses[i..length-1]` 按原 `toolUseId` 逐一合成 `tool_result(isError: true)`：
     - `abort`：`content: "Skipped due to user abort"`
     - `doom_loop`：`content: "Skipped due to doom-loop halt"`
     - `steer`：`content: "Skipped due to user steering"`
   - 严禁对未启动的工具发起 `securityPolicy.evaluate()` 之外的任何审批请求（`approvalHandler` 调用次数严格为 `0`）、插件 `before_tool_call` 或工具执行；跳过项**不喂给** `DoomLoopDetector`，也不计入实际工具执行或失败次数。
2. **已启动只读并发批次的收尾语义**
   - 已经并发启动的只读批次只收尾一次，按模型声明顺序（`slot = 0..batch.length-1`）依次写入真实 `tool_result` 并调用 `observeDoomLoop()`，绝不将已执行项伪装成跳过；若其中某一项触发 `halt`，批次内其余已并发跑完的只读结果保留真实输出，但紧随该批次之后的下一项（如写入工具）会在下一轮循环检查闸门被立即跳过。
3. **尾部收敛与 Steering 不静默丢失**
   - 若本轮因 `doom_loop` 终止，**禁止**再消费 `controlQueue.drainSteer()`（或若已在更早边界取出则不可与 `doom_loop` 混写：一旦进入 `steer` 分支并跳出循环，本轮不再触发 `doom_loop` 覆盖 `steeredMessage`；反之若 `doom_loop` 先于 `steer` 生效，队列中尚存的 steer 保留在 `controlQueue` 中，留待后续轮次或调用方显式感知，不静默丢弃）。
   - 全轮只提交**一条**包含所有 `tool_result`（含真实结果与合成跳过结果）的 `user` 消息，保证每个 `tool_use` 恰有唯一对应的 `tool_result`，且只发出一次 `turn_end`。

```mermaid
flowchart TD
    S["进入 toolUses[i] 派发前检查"] --> C1{"signal.aborted?"}
    C1 -->|是| A1["为剩余项合成 skipped(abort)<br/>提交一条 user 消息 → turn_end(aborted)"]
    C1 -->|否| C2{"doomHaltMessage 已置位?"}
    C2 -->|是| HALT1["为剩余项合成 skipped(halt)<br/>不消费待处理 steer<br/>提交一条 user 消息 → turn_end(doom_loop)"]
    C2 -->|否| C3{"drainSteer() 非空?"}
    C3 -->|是| T1["为剩余项合成 skipped(steer)<br/>附带 steer 文本 → 继续下一轮"]
    C3 -->|否| EXEC["执行只读并发批次或单个串行工具<br/>按声明顺序写入真实结果并 observeDoomLoop()"]
    EXEC --> NEXT["i 推进至下一项"]
    NEXT --> S

    classDef check fill:#fef3c7,stroke:#d97706,color:#78350f
    classDef stop fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    classDef ok fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e

    class C1,C2,C3 check
    class A1,HALT1 stop
    class T1,EXEC,NEXT ok
```

### 2.2 压缩提交前保护（空摘要 / 取消不覆写上下文）

在 [compactor.ts](../../packages/core/src/session/compactor.ts) 与 [agent-loop.ts](../../packages/core/src/core/agent-loop.ts) `compactNow()` 中加入最小防御性校验（不提前展开为完整分角色用量与预算系统）：

1. **`SessionCompactor.compact()` 提交前校验**：
   - 若流式读取期间 `params.signal.aborted` 变为 `true`，抛出 `TauError("ABORTED", ...)`，绝不构造占位摘要；
   - 若 `summary.trim().length === 0`，返回结构化错误或抛出 `TauError("INVALID_STATE", "Compaction produced an empty summary")`（不再兜底写入 `"(empty summary)"`）。
2. **`TauAgent.compactNow()` 原子性保证**：
   - 仅当 `compactor.compact()` 返回非空有效摘要时，才调用 `sessionStore.append(entry)`、更新 `this.leafId`、替换 `this.messages` 并执行 `this.pruner?.reset()`；
   - 在自动压缩路径（`agent-loop.ts` 中 `shouldCompact()` 分支）下：
     - 若因 `signal.aborted` 中断，记录 `compact(outcome: "cancelled")` 后直接交由循环既有 abort 分支退出（`turn_end(aborted)`），保留原会话不变；
     - 若因空摘要或 Provider 失败抛错，**不推进 `leafId`、不清空原上下文、不重置 Pruner**，记录一条 `compact` 决策事件（`outcome: "empty" | "failed"`），并**沿未压缩的原上下文（已过 Pruner）继续执行当前轮**；若确实触及物理窗口上限，则由下游 `provider.stream()` 显式报错并体面结束，确保历史不被静默抹除。
   - 手动调用 `agent.compactNow()` 遇到空摘要/失败时维持原状态并向外暴露明确错误（调用方如 CLI `/compact` 或 Server `POST /compact` 可如实提示失败而不损坏会话）。

### 2.3 逐轮机制决策可观测性（`onDecision`）

1. **为什么选择可选同步回调而非扩展 `AgentEvent`？**
   - `AgentEvent` 被 CLI、ACP、HTTP/SSE 控制面、WebUI 与既有测试广泛消费；首版机制明细主要服务于单元测试、Trace 与 `@tau/evals` 归因。
   - 在 `AgentLoopConfig` 新增可选只读观察回调 `onDecision?: (decision: HarnessDecision) => void`（普通会话不传则零开销，外部协议零破坏）。
2. **结构化决策事件契约（导出于 `@tau/core`）**

```ts
export type HarnessDecision = {
  readonly v: 1;
  readonly runId: string;
  readonly turnId: string;
  readonly seq: number;
} & (
  | {
      readonly kind: "prune";
      readonly prunedThisPass: number;
      readonly totalPrunedBlocks: number;
      readonly activeSavedTokens: number;
    }
  | {
      readonly kind: "compact";
      readonly outcome: "applied" | "empty" | "failed" | "cancelled";
      readonly reason?: string;
    }
  | {
      readonly kind: "loop";
      readonly toolUseId: string;
      readonly toolName: string;
      readonly source: "streak" | "window";
      readonly action: "would_warn" | "warn" | "halt" | "delivered";
      readonly count: number;
    }
  | {
      readonly kind: "skipped";
      readonly toolUseId: string;
      readonly toolName: string;
      readonly reason: "abort" | "steer" | "halt";
    }
  | {
      readonly kind: "observer_error";
      readonly failedKind: string;
      readonly message: string;
    }
);
```

3. **关键时序与口径约束（不可回归）**
   - **`runId` 与 `turnId` 生成时点**：
     - 在 `run()` 入口分配 `runId = randomUUID()` 与单调递增序号 `seq`（从 `1` 开始，排序以 `seq` 为准，不依赖墙钟时间）；
     - **每轮在 `pruner.project()` 之前生成 `turnId = randomUUID()`**，使本轮的 `prune`、`compact`、随后的 `turn_start`、`loop` 与 `skipped` 全部共享同一个 `turnId`；
     - **`yield { type: "turn_start", turnId }` 的发出位置严格保持在 `provider.stream()` 之前不变**，确保 `SessionTracer` 的 TTFT 计算口径零变化。
   - **`prune` 口径**：每轮保留 `pruner.project()` 返回值，**仅当 `projection.prunedThisPass > 0` 时发出 `prune` 事件**（后续轮次沿用冻结裁剪块且无新增裁剪时不重复刷屏）；`prunedThisPass` 为本轮新增裁剪块数，`activeSavedTokens` 为当前生效快照（跨轮报告可取峰值，**禁止跨轮相加充当计费节省**）。
   - **`compact` 口径**：`applied` 仅在新上下文提交成功后发出；空摘要发 `empty`、取消发 `cancelled`、异常发 `failed`。
   - **`loop` 区分决策与送达**：检测器判定时在当前轮发出 `warn` 或 `halt`；若告警文本真正被附加并随下一轮模型请求发出（未被 `abort` / `max_turns` / `steer` 覆盖，且在进入 `provider.stream()` 前仍实际存在于 `callMessages` 中、未被随后的 `compact` 替换），则以**送达轮（第 `T+1` 轮）的 `turnId`** 额外发出 `action: "delivered"`（保留原 `toolUseId` / `toolName` / `count` 以关联回原 `warn`）。
   - **观察器故障隔离**：用 `try/catch` 包裹 `onDecision()` 调用；若回调抛错，绝不中断主循环、不改变发往模型的消息与工具顺序，且**不再重入调用抛错的 `onDecision`**——改由 `TauAgent` 内部累加本次运行的 `observerErrorCount` 并记录脱敏 `observer_error` 明细（经 `agent.getLastDecisionReport()` 供上层评测确定性读取，并支持可选独立 `onDecisionError` 回调，后者同样 `try/catch` 兜底）。

---

## 3. 分步实施计划与验收矩阵

### Step 1：熔断即时止派 + 压缩提交前保护（`@tau/core`）
- [x] 修改 `packages/core/src/core/agent-loop.ts`：在工具派发循环顶部增加 `abort > doom_loop > steer` 统一闸门，未启动项合成 `tool_result(isError: true)` 且零审批/零执行
- [x] 修改 `packages/core/src/session/compactor.ts` 与 `TauAgent.compactNow()`：为流取消与空摘要增加提交前校验，失败/空摘要时保持原 `leafId`、原 `messages` 与原 `pruner` 状态不覆写
- [x] 新增内核回归单测（内存计数器，不碰真实文件），覆盖以下 6 项矩阵：

| 回归场景 | 必须满足的不变量 |
| :--- | :--- |
| 串行失败触达 `halt`，同消息后接模拟写入工具 | 写入次数 = `0`，`approvalHandler` 调用次数 = `0`，`stopReason === "doom_loop"`，合成 `tool_result` ID 一一配对 |
| 两个只读并发工具乱序结束（其一触发 `halt`），后接模拟写入 | 两个只读结果按模型声明顺序保留真实输出，不伪装跳过；后续写入与审批均为 `0` |
| 失败触达 `halt` 与 `abort` / `steer` 在同一边界相遇 | 优先级严格为 `abort > doom_loop > steer`；每个 `tool_use` 恰有 1 个结果，无孤立 ID，队列中未消费 steer 不静默丢失 |
| 正常只读批次后接获批写入 | 保留既有写屏障语义，写入恰好执行 `1` 次 |
| 压缩流返回空文本或空白字符 | 原 `messages` 与 `leafId` 保持不变，不落盘 `"(empty summary)"` |
| 压缩流期间触发 `AbortSignal` | 抛出/归类为 `ABORTED`，原上下文完好无损 |

### Step 2：逐轮 `onDecision` 机制可观测性（`@tau/core`）
- [x] 在 `packages/core/src/core/decisions.ts` 定义 `HarnessDecision`、`DecisionObserver`、`DecisionErrorObserver`、`RunDecisionReport` 并从 `@tau/core` 导出，在 `AgentLoopConfig` 暴露可选 `onDecision` / `onDecisionError` 与 `TauAgent.getLastDecisionReport()`
- [x] 在 `packages/core/src/core/agent-loop.ts` 提前生成每轮 `turnId`（保持 `turn_start` 发出时点不变），接入 `prune`、`compact`、`loop`（含 `delivered`）与 `skipped` 决策发射及 `try/catch` 隔离
- [x] 新增单元测试验证：
  - 构造「第 1 轮裁剪 1 块 → 第 2 轮沿用不重复计新增 → 摘要压缩触发并重置 Pruner → 最终 `getStats().prunedBlockCount === 0`」：通过 `onDecision` 序列仍可准确还原首次触发的 `turnId`、`prunedThisPass: 1`、`activeSavedTokens > 0` 以及随后的 `compact(applied)`，顺序由 `seq` 唯一确定；
  - 开关 `onDecision` 前后（以及 `onDecision` 内部抛错时），发往 `provider.stream()` 的消息、工具调用顺序、既有 `AgentEvent` 序列及 `SessionTracer` 统计口径完全一致。

### Step 3：门禁校验
- [x] 运行 `./node_modules/.bin/tsc -b && ./node_modules/.bin/tsc --noEmit -p tsconfig.check.json`
- [x] 运行 `./node_modules/.bin/vitest run`（24 文件 154 测试全绿）与 `./node_modules/.bin/tsx packages/evals/src/runner.ts --mock`（10/10 绿灯）

---

## 4. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **机制明细承载方式** | 扩充 `AgentEvent` 联合类型 vs. 新增 `AgentLoopConfig.onDecision` 同步回调 | **采用可选 `onDecision` 同步回调** | 零破坏 CLI / ACP / HTTP SSE / WebUI 既有消费者，普通会话无序列化开销，评测与单测按需挂载 |
| **`turnId` 生成与 `turn_start` 时点** | 提前发出 `turn_start` vs. 提前生成 `turnId` 但维持 `turn_start` 发出时点 | **仅提前生成 `turnId`，`turn_start` 位置不动** | 既能让 `prune / compact` 与当轮 `turn_start` 共用 `turnId` 关联因果，又严格保护 `SessionTracer` 的 TTFT 口径不漂移 |
| **压缩保护的范围切分** | 等完整分角色用量与预算治理一起做 vs. 先落空摘要提交前保护 | **先落 ~20 行空摘要/取消提交前保护** | 收益高、改动极小，立刻堵住上下文静默清空风险，且可直接被第一批 `prune-then-compact` 反例验证 |
| **决策日志隐私边界** | 在 `HarnessDecision` 记录完整工具入参与文本 vs. 仅记录 ID、工具名、计数与枚举 | **默认只记录脱敏结构化字段（ID / 名称 / 计数 / 枚举）** | 便于后续直接落盘 `.tau/evals/.../decisions.jsonl` 与公开发布实证报告，无密钥/路径泄漏风险 |
| **自动压缩失败后的轮次行为** | 直接 `turn_end(error)` Fail-Fast vs. 保留原上下文继续执行当前轮 | **记录 `compact(empty/failed)` 后沿原上下文继续当前轮** | 自动压缩阈值偏保守（远小于物理窗上限），不应因辅助摘要偶发空输出中断主任务；真爆窗时由主模型流明确报错 |
| **观察器抛错的上报机制** | 把 `observer_error` 再次塞回同一 `onDecision` vs. 不重入，落内部计数 + `getLastDecisionReport()` + 可选 `onDecisionError` | **禁止重入原回调，暴露 `getLastDecisionReport()` + 可选 `onDecisionError`** | 杜绝回调二次抛错或递归风险，同时确保 `@tau/evals` 100% 确定性拿到 `observerErrorCount` |
| **`loop(delivered)` 归属与 `prune` 发射时机** | `delivered` 挂触发轮 vs. 送达轮；每轮发 `prune` vs. 仅 `prunedThisPass > 0` 发 | **`delivered` 挂送达轮 `turnId` 并核验文本仍在请求内；`prune` 仅新增裁剪时发射** | 既准确表达“告警送达了哪次模型调用”并防压缩吞掉后误报，又避免未裁剪轮次刷屏噪音 |

---

## 5. 落地模块与验收结果

- **新增模块**：
  - `packages/core/src/core/decisions.ts`：定义 `HarnessDecision` v1 联合类型（`prune` / `compact` / `loop` / `skipped` / `observer_error`）、`DecisionObserver`、`DecisionErrorObserver`、`RunDecisionReport`，并由 `packages/core/src/index.ts` 统一导出。
  - `packages/core/tests/observability-halt.test.ts`：10 项全内存单测覆盖熔断止派、并发只读保序、边界信号优先级（`abort > doom_loop > steer` 且队列不静默丢失）、写屏障兼容、空摘要/取消摘要保护、`prune -> compact` 跨重置因果还原、`loop(delivered)` 诚实送达与观察器抛错零副作用隔离。
- **核心改动**：
  - `packages/core/src/session/compactor.ts`：`compact()` 增加流前/流中/流后 `AbortSignal` 归类（`TauError("ABORTED")`）与空/纯空白摘要拒收（`TauError("INVALID_STATE")`），移除 `"(empty summary)"` 静默兜底。
  - `packages/core/src/core/agent-loop.ts`：工具派发循环顶部与尾部收敛统一按 `abort > doom_loop > steer` 执行止派与单条 `user` 消息合包；`compactNow()` 增加提交前二次防御；`run()` 提前生成 `turnId` 并接入 `onDecision` / `onDecisionError` 与 `getLastDecisionReport()`。
- **验证门禁**：`tsc -b && tsc --noEmit -p tsconfig.check.json`、`vitest run`（24 文件 154 测试）、`runner.ts --mock`（10/10）与 `release.mjs --check-only` 全绿。
