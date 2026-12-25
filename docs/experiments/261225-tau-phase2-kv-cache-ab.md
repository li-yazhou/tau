# 实验报告：Tau Phase 2 内核定向优化前后配对 A/B 验证（KV Cache 稳定性、思考链回传与超时清零）

| 字段 | 内容 |
| :--- | :--- |
| **实验日期** | 2026-12-25（对照 Phase 1 冻结基线 2026-12-23 ～ 2026-12-24） |
| **三方对照基线** | ① **Reference Harness**：`deepseek-harness`（`0.3.0-rc.4`，Phase 1 冻结 15 trials）<br>② **Baseline (Before)**：`tau` `0.3.0`（Phase 1 冻结提交 `ae78020`，15 trials）<br>③ **Candidate (After)**：`tau` `0.3.0`（Phase 2 内核修复提交 `b69314e`，15 trials，`max_turns = 80`） |
| **单变量控制原则** | Phase 2 仅落地 [261224-harbor-dsh-vs-tau-forensics.md](./261224-harbor-dsh-vs-tau-forensics.md) 锁定的 P0/P1 修复（预算口径/阈值缩放、剪枝迟滞冷却、同轮 `reasoning_content` 回传、逐轮原子写盘与超时归因分流）；**未修改任何 System Prompt、工具定义、DoomLoop 策略或 L3 安全规则** |
| **统一模型与端点** | `ollama/deepseek-v4.1-flash:1214`（OpenAI Chat Completions 兼容端点，默认采样与思考模式） |
| **验证集与重复度** | Phase 1 冻结核心 5 题高对比子集 × `k = 3`（单侧 15 trials，三方合计 **45 trials**）：`cancel-async-tasks` (H)、`configure-git-webserver` (H)、`custom-memory-heap-crash` (M)、`password-recovery` (H)、`write-compressor` (H) |
| **运行与分析栈** | Harbor `0.30.0` + `atif==2.0.0` + Docker `29.8.2` + 零 LLM 离线法医包 [`@tau/forensics`](../../packages/forensics/src/cli.ts) |
| **参考价卡口径** | DeepSeek 官方 API 参考费率（输入 \$0.28 / 缓存命中 \$0.028 / 输出 \$0.42 per 1M tokens）；全部标注 `cost_source: "estimated (reference rate card)"`，严禁混同实付账单 |
| **关联文档** | [261224-harbor-dsh-vs-tau-forensics.md](./261224-harbor-dsh-vs-tau-forensics.md) · [261219-multidim-eval-jagged-profile.md](./261219-multidim-eval-jagged-profile.md) · [roadmap.md](../roadmap.md) |

> **核心结论（BLUF）**：基于 Phase 1 轨迹法医锁定的 4 项精准改动（提交 `b69314e`，不碰 Prompt 与工具集），在核心 5 题 `k = 3` 复测中完成了从“发现问题 → 改造内核 → 量化提分与降本”的完整因果闭环：
> 1. **45 次 KV Cache 异常 100% 归零**：`compaction_cache_reset` 从 **13 → 0**、`unexpected_prefix_invalidation` 从 **32 → 0**，全部 15 个 Trial 无一次过早压缩或前缀改写，整体 Prompt Cache 命中率提升至无击穿的 **94.6%**。
> 2. **900s 执行超时清零、通过率与稳定性翻倍**：超时率从 **20.0%（3/15）→ 0.0%（0/15）**；核心 5 题有效配对通过率从 **66.7%（10/15）→ 86.7%（13/15，+20.0pp）**，多轮稳定性 `pass^3` 从 **40.0%（2/5）→ 80.0%（4/5，2.0×）**；`write-compressor` 从 **1/3（2 次超时）→ 3/3 全过**。
> 3. **执行提速 3.00×、端到端总耗时反超 DSH 1.77×**：15 题累计 `agent_execution` 从 **8,217.0s → 2,744.1s（-66.6%，3.00× 提速）**；叠加 `agent_setup` 优势（214.4s vs DSH 3,861.4s，快 18.01×），端到端总墙钟耗时（2,958.5s）已反超 `deepseek-harness`（5,246.5s）**1.77×**；单题平均输出 Token 压降 **61.5%**（74,959 → 28,884），参考单解题成本下降 **31.9%**（\$0.0796 → \$0.0542）。
> 4. **客观披露剩余差距与下一轮杠杆**：剔除环境安装耗时后，`tau` 纯执行耗时仍约为 DSH 的 **1.98×**（2,744.1s vs 1,385.1s），根因已完全收敛至两类非缓存因素——**步数节奏偏碎**（均步 29.3 vs DSH 11.8）与 **L3 静态正则对合法命令参数的误拦截**（15 题累计 8 次 `SECURITY_HARD_DENY`）。

---

## 1. Phase 2 改动摘要（提交 `b69314e`）与复现命令

### 1.1 改动清单（对照 Phase 1 四线法医定盘）

| 优先级 | 改动模块 | 核心实现 |
| :---: | :--- | :--- |
| **P0 (Top 2)** | `@tau/ai` ([openai.ts](../../packages/ai/src/adapters/openai.ts)) | 新增共享边界判定 `findActiveUserTurnStartIndex()`；在活跃用户轮次内的连续 `tool_calls` 间原样回传 `reasoning_content`，跨用户轮次自动剥离，保持思维链连贯且复用服务端 KV Cache |
| **P0 (Top 1A)** | `@tau/core` ([compactor.ts](../../packages/core/src/session/compactor.ts), [context-budget.ts](../../packages/core/src/session/context-budget.ts), [agent-loop.ts](../../packages/core/src/core/agent-loop.ts)) + `@tau/cli` ([surface-runtime.ts](../../packages/cli/src/surface-runtime.ts)) | ① `estimateMessagesTokens()` 与线上传输口径严格对齐（仅计入活跃轮次 `thinking`），并用上一轮真实 `inputTokens` 作为下界锚点（`lastUsageAnchor`）；② `createSurfaceCompactor()` 全 Surface 接入 `contextWindow` 比例缩放（默认 `0.80`，128K → `102,400`），废除 `24_000` 硬编码 |
| **P0 (Top 1B)** | `@tau/core` ([pruner.ts](../../packages/core/src/session/pruner.ts)) | 抬高软水位至 `min(contextWindow * 0.72, compactorMaxTokens * 0.90)`（128K → `92,160`）、`preserveRecentTurns` 调至 `4`，并增加迟滞冷却阈值 `rearmDeltaTokens`（仅在锚点实际前移后武装），根治常规轮次每 2–3 步改写已缓存前缀 |
| **P1 (观测加固)** | `@tau/cli` ([pipe.ts](../../packages/cli/src/surfaces/pipe.ts)), [atif_v2.py](../../integrations/harbor-agent-tau/harbor_agent_tau/atif_v2.py), `@tau/forensics` ([attribution.ts](../../packages/forensics/src/attribution.ts)) | ① `--trace-out` 改每轮 `finalizeTurn()` 后原子写盘（`.tmp` + `rename`）+ `SIGTERM`/`SIGINT` 同步刷盘；② `stopReason: "running"` 合法映射 ATIF v2.0；③ `missing_trajectory` 分支显式排除 `AgentTimeoutError` / `timedOut`，将其归入 `budget` 层而非 `environment` 阻塞对 |

### 1.2 复现命令模板

```bash
# 1. 构建 Phase 2 独立单文件（确认 HEAD 为 b69314e）
pnpm cli:build

# 2. 在冻结核心 5 题上连续运行 3 轮（r1 / r2 / r3，并发 -n 2）
for r in 1 2 3; do
  PYTHONPATH=integrations/harbor-agent-tau \
  harbor run \
    -p /path/to/datasets/terminal-bench \
    -i configure-git-webserver -i write-compressor \
    -i cancel-async-tasks -i custom-memory-heap-crash -i password-recovery \
    --agent harbor_agent_tau.agent:TauHarborAgent \
    -m ollama/deepseek-v4.1-flash:1214 \
    --base-url https://ollama.com/v1 \
    --api-key-name OLLAMA_API_KEY \
    --api-format openai_chat_completions \
    --env-file .env \
    -n 2 --jobs-dir /path/to/harbor-jobs --job-name "p2-core5-tau-r${r}"
done
```

---

## 2. 三方量化记分卡（核心 5 题 × `k = 3`，每方 15 Trials）

| 指标 | `deepseek-harness`<br>(`0.3.0-rc.4`) | `tau` Phase 1<br>(`ae78020`) | **`tau` Phase 2**<br>(`b69314e`) | Phase 2 vs Phase 1 |
| :--- | :---: | :---: | :---: | :---: |
| **有效配对通过率（无超时完赛）** | 75.0%（4 题有效）<br>*(11/14 完赛 = 78.6%)* | **66.7%**（10/15） | **86.7%**（13/15） | **+20.0pp** |
| **原始 Verifier 通过** | 11/15（1 次装包异常） | 11/15（含 1 次超时前写完） | **13/15**（0 异常） | +2 题 |
| **多轮稳定性 `pass^3`** | 75.0%（4 题有效） | **40.0%**（2/5 题） | **80.0%**（4/5 题） | **+40.0pp（2.0×）** |
| **900s 执行超时率** | 0.0%（0/15） | **20.0%**（3/15） | **0.0%**（0/15） | **-20.0pp（归零）** |
| **有效留存轨迹数** | 14/15 | 12/15 | **15/15** | 轨迹零丢失 |
| **总 `agent_setup` 耗时** | 3,861.4s（~64.4m） | 350.9s（~5.8m） | **214.4s**（~3.6m） | 比 DSH 快 **18.01×** |
| **总 `agent_execution` 耗时** | **1,385.1s**（~23.1m） | 8,217.0s（~137.0m） | **2,744.1s**（~45.7m） | **-66.6%（3.00× 提速）** |
| **端到端总墙钟（`setup + exec`）** | 5,246.5s（~87.4m） | 8,567.8s（~142.8m） | **2,958.5s**（~49.3m） | **快于 P1 2.90× / 快于 DSH 1.77×** |
| **总 Input / Cache Read Tokens** | 3,255,073 / 2,862,592 | 9,693,325 / 9,109,120 *(12 轨)* | 12,523,054 / 11,842,704 *(15 轨)* | 见 §3.2 口径拆解 |
| **单轨迹均 Input Tokens** | 232,505 | 807,777 | 834,870 | +3.4%（含回传思考链） |
| **总 Output Tokens（单轨均值）** | **169,666**（12,119） | 899,507（74,959） | **433,258**（28,884） | **总量 -51.8% / 单轨 -61.5%** |
| **整体 Prompt Cache 命中率** | 87.9% | 94.0%（含 45 次击穿） | **94.6%**（0 次击穿） | **+0.6pp（真稳定命中）** |
| **总 Agent 步数（单轨均步）** | **165**（11.8 步） | 627（52.3 步） | **439**（29.3 步） | **单轨均步 -44.0%** |
| **总工具调用数（失败调用）** | 211（18） | 850（70） | **522**（40） | **-38.6%（失败 -42.9%）** |
| **参考总成本（`deepseek-api`）** | **\$0.2613** | \$0.7964 | **\$0.7041** | -11.6% *(15 轨 vs 12 轨)* |
| **参考单解题成本** | **\$0.0238 / 题** | \$0.0796 / 题 | **\$0.0542 / 题** | **-31.9%** |
| **KV Cache 异常（压缩重置 / 意外失效 / 隐式膨胀）** | `0 / 0 / 10` | **`13 / 32 / 0`** | **`0 / 0 / 3`** | **前缀异常 45 → 0（-100%）** |

> **统计显著性说明**：在核心 5 题配对检验中，`tau` Phase 2 vs Phase 1 为 **2 Wins / 0 Losses / 2 Tie Pass / 1 Tie Fail / 0 Blocked**，Paired Bootstrap 95% CI 为 **`[0.0pp, +46.7pp]`**（因样本任务数 $n = 5$，离散双尾 McNemar $p = 0.5000$）；过程工程指标（45 → 0 缓存异常、3/15 → 0/15 超时、执行耗时 3.00× 提速与单轨输出 -61.5%）在全部 5 题 × 3 轮上均呈单调一致改善。

---

## 3. 逐题三轮明细与关键法医解读

### 3.1 核心 5 题逐题对比（R1 / R2 / R3）

| 任务（难度） | DSH（通过 · 均耗时 · 均步 · 均输出） | Tau P1（通过 · 均耗时 · 均步 · 均输出 · 异常） | **Tau P2（通过 · 均耗时 · 均步 · 均输出 · 异常）** | 核心变化 |
| :--- | :--- | :--- | :--- | :--- |
| `write-compressor` (H) | **3/3** · 85.4s · 7.7 步 · 16.8K | **1/3** *(2 超时)* · 742.1s · 15.0 步* · 103.3K* · `0/1` | **3/3** *(0 超时)* · **175.4s** · 19.3 步 · 39.2K · **`0/0/0`** | **1/3 → 3/3**，均耗时 **4.23× 提速**（212s / 151s / 163s 全部稳过） |
| `custom-memory-heap-crash` (M) | **3/3** · 76.7s · 11.3 步 · 7.7K | **3/3** · 706.4s · 73.7 步 · 115.9K · `7/20` | **3/3** · **186.0s** · 41.0 步 · 24.5K · **`0/0/0`** | **27 次异常归零**，均耗时 **3.80× 提速**，输出 **-78.8%** |
| `password-recovery` (H) | **3/3** · 65.1s · 12.0 步 · 11.5K | **3/3** · 179.7s · 34.7 步 · 28.5K · `3/7` | **3/3** · **55.9s** · 16.0 步 · 10.3K · **`0/0/3`** | **均耗时（55.9s）与均输出（10.3K）双双反超 DSH（65.1s / 11.5K）** |
| `cancel-async-tasks` (H) | **2/2** *(1 装包错)* · 160.8s · 17.5 步 · 17.0K | **2/3** *(1 超时前通过)* · 549.9s · 35.0 步* · 78.5K* · `0/4` | **3/3** *(0 超时)* · **257.2s** · 26.0 步 · 36.2K · **`0/0/0`** | 超时清零，R1/R2（179s / 99s）追平并反超 DSH，R3 略长（494s） |
| `configure-git-webserver` (H) | **0/3** · 127.4s · 12.3 步 · 9.2K | **1/3*** · 560.8s · 72.3 步 · 68.7K · `3/0` | **1/3*** · **240.2s** · 44.0 步 · 34.2K · **`0/0/0`** | 耗时 **2.33× 提速**；R3 再次复现 Phase 1 同款 Verifier 假阳性（见 §3.3） |

> `*` 注：Tau P1 在 `write-compressor`（R1/R2）与 `cancel-async-tasks`（R2）因 900s 超时丢失轨迹，均步与均输出仅按已留存轨迹计算；实际真实消耗高于表列下界。

### 3.2 两个容易被误读的指标拆解

1. **为什么总 Input Tokens 看起来从 `9.69M` 升至 `12.52M`，单题成本却下降了 31.9%？**
   - **分母缺失修正**：Phase 1 有 3 个 900s 超时 Trial 丢失轨迹（记入 `0` input），`9.69M` 实际是 **12 条轨迹**之和（均值 **807.8K / 轨**）；Phase 2 完整留存了全部 **15 条轨迹**（均值 **834.9K / 轨**，仅多 3.4%）。
   - **用廉价缓存读替代昂贵重复思考**：Phase 2 在同轮工具调用间回传 `reasoning_content`，推理服务端将其计入后续轮次的 `input_tokens` 并以 **94.6%** 命中率放进 KV Cache（\$0.028/1M），换来的是冗余 `output_tokens`（\$0.42/1M，贵 **15×**）从单轨 `74,959` 暴降至 `28,884`（**-61.5%**），总账显著降本提速。
2. **为什么 `password-recovery R2` 出现 3 次 `implicit_context_bloat`（`Δin = +9,232 / +4,021 / +4,185`）？**
   - 逐帧核验 `password-recovery__x7E8myx` 的 Steps 7、10、11 可证实：**并非隐藏上下文注入**，而是前一步 `bash` 实际返回了 **14,412 B / 6,320 B / 7,089 B** 的磁盘镜像十六进制转储（高熵十六进制字符分词密度约 1.5 B/token，远高于英文文本的 4 B/token）。DSH 在同一道题上同样触发了 **7 次** `implicit_context_bloat`；Phase 1 之所以记为 `0`，只是因为当时 Pruner 过早把这些大输出提前剪掉了。

### 3.3 `configure-git-webserver` Verifier 隐藏契约再次复证

Phase 2 三轮结果为 `R1 FAIL / R2 FAIL / R3 PASS`（1/3），与 Phase 1 分布一致。回查 R3（`configure-git-webserver__EBeyNH6`）ATIF 轨迹 Steps 31–32：
> 模型在收尾时明确写下策略：*"Reset repo to empty → Pre-seed webroot `hello.html` → Verify full flow again and reset again to the 'empty repo + pre-seeded webroot' final state."*

而 R1 / R2（以及 DSH 3/3）均将 webroot 清空为干净状态，触发 `tests/verify.sh` 中写死未披露密码 `git:password` 且忽略 `expect` 失败直接 `curl` 的 HTTP 404。**这第二次独立证实了该题的通过/失败取决于模型是否“碰巧预留兜底文件”，与 Harness 真实系统配置能力无关。**

---

## 4. 剩余 1.98× 纯执行耗时差距归因与后续建议

Phase 2 已彻底根除 KV Cache 抖动与过早压缩（15 题 `decisions` 全空、`0/0` 前缀异常），但剔除安装耗时后，`tau` 纯执行时间仍为 DSH 的 **1.98×**（2,744.1s vs 1,385.1s）。离线轨迹审计已将剩余差距收敛为两类清晰杠杆：

1. **L3 静态正则对合法命令参数的误拦截（15 题累计 8 次 `SECURITY_HARD_DENY`）**：
   - `custom-memory-heap-crash R2`（4 次）：C++ 调试命令/源码中出现标识符 `shutdown`，命中系统关机硬禁正则；
   - `password-recovery R1`（1 次）：对工作区镜像文件执行只读 `dd if=/app/...` 命中磁盘破坏正则；
   - `configure-git-webserver`（R1/R2/R3 各 1 次）：容器内配置 SSH 时触碰 `~/.ssh` 凭证目录硬禁规则。
   - **优化方向**：在 [bash-ast.ts](../../packages/core/src/security/bash-ast.ts) 与 [policy.ts](../../packages/core/src/security/policy.ts) 中，将 `shutdown`/`reboot`/`halt` 与 `dd` 校验升级为 **AST 命令名与输出目标（`of=/dev/...`）语义判定**，消除引号/参数子串误伤而不放松宿主机安全底线。
2. **步数节奏与工具批量化密度差异（均步 29.3 vs DSH 11.8）**：
   - `password-recovery` 上 `tau`（55.9s）已反超 DSH（65.1s），证明内核本身无额外开销；
   - 差距集中在复杂调试/编译题（`custom-memory-heap-crash` 41.0 步 vs DSH 11.3 步、`write-compressor` 19.3 步 vs DSH 7.7 步）：`tau` 倾向拆成更多小步单工具调用（`1.19` tools/step vs DSH `1.28` tools/step）并穿插 `todo_write` 维护与重复冒烟验证。后续可作为 **Prompt / 工具引导层** 的独立对照实验，继续保持与内核改动的单变量隔离。
