# Tau 演进设计备忘：Harness 边界、场景评测与自进化方法论

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-14 |
| **定位** | 面向 `v0.3.0` 之后演进的**长期工程备忘与核对清单**（不直接展开为当前批次排期） |
| **关联文档** | [roadmap.md](../roadmap.md) · [261213-harness-observability-halt.md](../features/261213-harness-observability-halt.md) · [261213-multidim-evals-reliability.md](../features/261213-multidim-evals-reliability.md) |

> 本文沉淀从行业实践与 Stanford CS329Z 方法论中提炼的高杠杆工程原则，用于指导后续 `@tau/core` 分层、`@tau/evals` 定制化场景扩展、策略自进化实验及 `docs/experiments/` 实证报告编写。

---

## 1. 架构边界备忘：Harness（策略层）vs Runtime（执行层）

短期继续保持纯 TypeScript 六包 Monorepo，但在迭代 `@tau/core` 时有意识维护两层职责边界，避免把易变的模型策略与稳定的执行不变量揉成一团：

| 层次 | 核心职责 | 典型模块 | 演进规律 |
| :--- | :--- | :--- | :--- |
| **Harness（策略层）** | 决定 Agent 如何思考、组织上下文、选工具与纠错 | `AgentLoop` 决策策略、`Pruner` / `Compactor` 策略、`RecoveryPolicy`、`SkillManager`、`ModelRouter` | 随模型升级变化快；既要会加机制，更要敢通过实验**做减法（Harness Shedding）** |
| **Runtime（执行层）** | 决定行动如何被可靠执行、取消、记录与恢复 | 状态机终止闸门、事件日志、`SessionStore` / 检查点、审批与沙箱边界、并发与预算控制、`ReplayRuntime` | 偏操作系统与分布式系统不变量，复用周期长；后续演进确定性回放或跨语言执行模块均建立在此边界之上 |

---

## 2. 场景化评测方法论清单

### 2.1 外部定制化任务规范（Harbor 风格四元组）

当后续扩展 `@tau/evals` 支持**不改 Tau 源码、挂载外部目录验证实际/定制场景**时，每个评测任务按四元组解耦：

| 组成部分 | 建议载体 | 说明 |
| :--- | :--- | :--- |
| **Request** | `instruction.md` | 任务意图与明确交付要求 |
| **Environment** | `environment/` + `task.toml` | 初始夹具、可控工具/模拟依赖与上下文/预算约束 |
| **Stopping Criteria** | `task.toml` | 最大轮次、请求/工具预算与合法终态定义 |
| **Scorer / Verifier** | `tests/`（及可选 `solution/` 参考解） | 与被测工作区隔离的独立验收程序，禁止被测 Agent 改写测试 |

### 2.2 新增用例四维自检（编写每条可靠性或定制用例前核对）

1. **Reproducibility（可复现）**：工作目录、工具状态、种子与配置指纹隔离，重复运行结果可解释；
2. **Capability（测准目标）**：确实覆盖待测能力或机制，避免“绕过机制也能答对”却计为机制通过；
3. **Task–Verifier Fidelity（判题贴合）**：等价正确解法能过，投机改输出/改测试不能过；
4. **Difficulty（难度有效）**：不过于简单（区分不出模型或策略差异），也不因环境噪音或预算过紧导致无意义失败。

### 2.3 重复实验双口径与轨迹诊断三问

- **稳定性双口径（重复 $k$ 次实验必报）**：
  - `pass@k`（至少成功一次）：衡量能力上限，适合允许重试筛选的离线任务；
  - `pass^k`（连续 $k$ 次全部成功）：衡量生产可靠性（单次 80% 时 `pass@3 = 99.2%`，但 `pass^3 = 51.2%`）。
- **轨迹诊断三问（Trace Analyzer 沉淀方向）**：
  1. **Repeated Effort**：Agent 在哪里反复调用却未推进真实状态？
  2. **Context Consulted**：读取了哪些文件或工具输出，其中多少消耗了 Token 却未被利用？
  3. **Failure Recovery**：遇到报错后采取了哪种路径（有效诊断修正 / 盲目重试 / 无关探查 / 过早放弃）？
- **分层评测成本控制**：随场景增多，区分 **Smoke（离线 Mock）→ Tiny Eval（少量高分歧代表样本，用于候选初筛）→ Full Eval（完整留出集与发版验收）**，避免每次改动都全量消耗高额 API 预算。

---

## 3. 自进化与评审防线

1. **反思式提议（借鉴 GEPA）**：候选生成器不只消费冰冷的通过率数字，而是消费白盒决策流与具体失败因果链，产出的候选必须显式写明 `hypothesis`（触发条件、预期收益、可能误伤的反例）。
2. **多目标保留（帕累托前沿）**：不强行用单一加权总分淘汰所有备选；保留不同权衡点上的非支配候选（例如“步数最省”与“恢复最稳”），由维护者结合业务/模型偏好显式选用。
3. **分层评审与防偏差（后续引入主观/定制文本场景时遵守）**：
   - 优先使用 **Code-based 确定性规则**（价格、格式、状态、禁止副作用）做硬门禁；
   - 语义/风格类维度才引入 **Model-based Judge**，并显式防范位置偏差（Position Bias）、长度偏差（Verbosity Bias）与自我偏好偏差（Self-Preference Bias）；
   - 保留固定人工校准集与对自动通过样本的随机抽检（Meta-Evaluation），防止自进化多轮迭代把裁判偏差越放越大。

---

## 4. 备选对照实验池与「新模型 6 问」模板

### 4.1 值得优先开展的 Harness 对照实验题

- **上下文管理三策略正面对比**：同一套长上下文任务下，对比 `ToolResultPruner`（Observation Masking）、`SessionCompactor`（LLM Compaction）与 `delegate_explore`（Context Isolation）在不同模型上的成功率、Cache 命中率与成本；
- **Tool Engineering 对照**：底层文件操作不变，对比工具接口形态或报错文案结构（如精确错误引导 vs 原始报错）对调用成功率与重试步数的影响；
- **Model-Adaptive Harness & Harness Shedding**：对比「通用配置 vs 模型专属配置 vs 跨模型迁移」，并验证新强模型下哪些旧护栏/提示补丁可以安全删除。

### 4.2 新模型实测 6 问模板（供 `docs/experiments/` 报告复用）

每次接入新模型跑完固定评测套件后，在实验报告末尾按以下 6 问收口：

1. **能力变化**：相比基线模型，哪些维度/场景出现了可量化的提升？
2. **直接受益场景**：哪些既有任务或定制场景表现更稳（`pass^k` / 步数 / 恢复率）？
3. **可简化模块（Harness Shedding）**：哪些旧的 Prompt 补丁、额外护栏或重试策略已经不再需要？
4. **经济性与延迟**：TTFT、端到端耗时、输入/输出 Token 与 Prompt Cache 命中率有何变化？
5. **新失败模式**：暴露了哪些新的行为锯齿（过度探索、过早放弃、工具误用、忽略干预等）？
6. **切换与适配结论**：是否值得切换默认配置，或需要配套哪项最小模型适配策略？
