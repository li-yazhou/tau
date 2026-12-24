# 实验报告：Harbor × Terminal-Bench 2.0 跨 Harness 配对法医拆解（`deepseek-harness` vs `tau 0.3.0`）

| 字段 | 内容 |
| :--- | :--- |
| **实验日期** | 2026-12-23 ～ 2026-12-24 |
| **被测基线（Frozen）** | Baseline：`deepseek-harness` (`0.3.0-rc.4`，Harbor 内置适配器)<br>Candidate：`tau` (`0.3.0`，冻结提交 `ae78020`，`max_turns = 80`，适配器见 [harbor-agent-tau](../../integrations/harbor-agent-tau/README.md)) |
| **统一模型与端点** | `ollama/deepseek-v4.1-flash:1214`（OpenAI Chat Completions 兼容端点，默认采样与思考模式） |
| **基准与门禁切片** | `terminal-bench@2.0` 12 题切片（7 `medium` + 5 `hard` / 5 领域，100% 本地 Oracle 门禁通过，固化于 [tb2-12-manifest.json](../../integrations/harbor-agent-tau/manifests/tb2-12-manifest.json)） |
| **运行与分析栈** | Harbor `0.30.0` + `atif==2.0.0` + Docker `29.8.2`（arm64 + Rosetta 2）+ 零 LLM 离线法医包 [`@tau/forensics`](../../packages/forensics/src/cli.ts) |
| **实验规模与协议** | 两阶段自适应 AB/BA 协议，共 **44 个真实 Trial**：<br>① **口径 A（全量切片 `k = 1`）**：12 题 × 2 Harness = 24 trials；<br>② **口径 B（核心高对比子集 `k = 3`，AB/BA 交替）**：5 题 × 3 轮 × 2 Harness = 30 trials（含 Round 1 对应 10 trials + Round 2/3 新增 20 trials） |
| **参考价卡口径** | DeepSeek 官方 API 参考费率（输入 \$0.28 / 缓存命中 \$0.028 / 输出 \$0.42 per 1M tokens）；**严禁混同实付账单**，全部标注 `cost_source: "estimated (reference rate card)"` |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261219-multidim-eval-jagged-profile.md](./261219-multidim-eval-jagged-profile.md) |

> **核心结论（BLUF）**：在固定同一模型 `deepseek-v4.1-flash:1214` 的 44 次真实容器对决中，如果只看表面分数与总缓存均值，你会得出完全错误的结论——**口径 A 有效配对通过率 `tau` 100.0% 高于 `deepseek-harness` 90.0%，且总 Prompt Cache 命中率 `tau` 94.0% 高于 `deepseek-harness` 87.9%**。但零 LLM 离线法医与源码级逐帧回溯彻底反转了表象：
> 1. **5.93× 执行耗时差 + 5.30× Output Token 膨胀 + 45 次 KV Cache 异常**全部由 `tau` 同一组叠加 Bug 引发——[compactor.ts](../../packages/core/src/session/compactor.ts#L48-L49) 把未发往 API 的 `thinking` 字符全额计入 24K 硬编码预算，导致真实输入仅 **2.2K–8K** 时就强行压缩；同时 [pruner.ts](../../packages/core/src/session/pruner.ts#L307-L335) 永久处于武装状态、每 2–3 轮事后改写已进入 KV Cache 的历史 `tool_result`，引发“**剪枝失忆 → 重读文件 → 压缩失忆 → 重推算法**”雪崩，并将 `tau` 在重题上推爆 900s 超时红线（20.0% 超时率 vs DSH 0.0%）。
> 2. **唯一一道“Tau 赢 DSH”的难题 `configure-git-webserver`（Tau 1/3 vs DSH 0/3），实测是一起教科书级 Benchmark Verifier 假阳性**：题面声明由评测方负责登录、未提 `git:password`，但 `tests/verify.sh` 写死 `git@localhost` + 明文密码 `password` 且忽略 `expect` 失败直接 `curl /hello.html`；DSH 3/3 与 Tau R2/R3 诚实清理测试产物后全军覆没，唯独 Tau R1 在第 77 轮主动留下一份 `/var/www/html/hello.html` 兜底文件并于第 80 轮撞 `max_steps` 停机，恰好触发 HTTP 200 假阳性。
> 3. **部署侧 `tau` 具备显著工程优势**：预打包单文件 `dist-bin/tau.mjs` + WASM 上传让 `agent_setup` 比 DSH 容器内冷装 Node 24 + `npm install` 快 **8.21×～11.01×**，且全程 **0 安装异常**（DSH 在 `cancel-async-tasks` 出现 1 次 `npm ECONNRESET`）。

---

## 1. 实验协议与可复现命令

### 1.1 两阶段自适应 AB/BA 排程与公平性披露

- **两阶段分母严格隔离**：Round 1 在全量 12 题上先跑 `k = 1`（顺序 `A: DSH → B: Tau`）筛出所有分歧题、阻塞题与高反差代表题；Round 2/3 仅对核心 5 题补跑 2 轮（顺序交替为 `B: Tau-r2 → A: DSH-r2 → A: DSH-r3 → B: Tau-r3`）以抵消推理服务时段波动。报告严格分列「12 题全量 `k = 1`」与「核心 5 题 `k = 3`」，绝不混算分母。
- **已知跨 Harness 机制差异（透明披露）**：
  - `tau` 默认启用 `max_turns = 80` 与 Doom Loop 熔断，`deepseek-harness` 依赖容器超时（单题默认 900s，`custom-memory-heap-crash` 为 1800s）；
  - `tau` 适配器通过 `--trace-out` 原生输出通过 `atif.validate()` 零告警的 ATIF v2.0（`trajectory.atif.jsonl`）；`deepseek-harness` 经 Harbor `--atif-version 1,2 --atif-allow-major-conversion` 转换后，由 `@tau/forensics` 自动执行 4 项审计回补（`dsh_status_repaired`、`dsh_truncated_recovered`、`canonical_inferred`、`dsh_implicit_exit_code`）。

### 1.2 复现命令模板

```bash
# 1. 构建 tau 独立单文件（确认与冻结基线一致）
pnpm cli:build

# 2. Baseline: deepseek-harness (Round 1, 12 tasks)
harbor run \
  -p /path/to/datasets/terminal-bench \
  -i log-summary-date-ranges -i regex-log -i polyglot-c-py \
  -i cancel-async-tasks -i write-compressor -i fix-code-vulnerability \
  -i password-recovery -i custom-memory-heap-crash -i sqlite-db-truncate \
  -i configure-git-webserver -i sqlite-with-gcov -i nginx-request-logging \
  --agent deepseek-harness \
  -m ollama/deepseek-v4.1-flash:1214 \
  --base-url https://ollama.com/v1 \
  --api-key-name OLLAMA_API_KEY \
  --api-format openai_chat_completions \
  --env-file .env \
  --atif-version 1,2 --atif-allow-major-conversion \
  -n 2 --jobs-dir /path/to/harbor-jobs --job-name tb2-12-dsh-k1

# 3. Candidate: tau (Round 1, 12 tasks)
PYTHONPATH=integrations/harbor-agent-tau \
harbor run \
  -p /path/to/datasets/terminal-bench \
  -i log-summary-date-ranges -i regex-log -i polyglot-c-py \
  -i cancel-async-tasks -i write-compressor -i fix-code-vulnerability \
  -i password-recovery -i custom-memory-heap-crash -i sqlite-db-truncate \
  -i configure-git-webserver -i sqlite-with-gcov -i nginx-request-logging \
  --agent harbor_agent_tau.agent:TauHarborAgent \
  -m ollama/deepseek-v4.1-flash:1214 \
  --base-url https://ollama.com/v1 \
  --api-key-name OLLAMA_API_KEY \
  --api-format openai_chat_completions \
  --env-file .env \
  -n 2 --jobs-dir /path/to/harbor-jobs --job-name tb2-12-tau-k1

# 4. 离线配对法医对比（零 LLM 调用）
./node_modules/.bin/tsx packages/forensics/src/cli.ts compare \
  --baseline /path/to/harbor-jobs/tb2-12-dsh-k1 \
  --candidate /path/to/harbor-jobs/tb2-12-tau-k1 \
  --baseline-label deepseek-harness --candidate-label tau \
  --pricing deepseek-api \
  --out-md round1-12tasks-dsh-vs-tau.md \
  --out-json round1-12tasks-dsh-vs-tau.json
```

---

## 2. 量化记分卡（双口径严格分列）

### 2.1 口径 A：全量 12 题切片（`k = 1`，24 Trials）

| 指标 | `deepseek-harness` (Baseline) | `tau 0.3.0` (Candidate) | 差值 / 倍数 |
| :--- | :---: | :---: | :---: |
| **有效配对通过率（10/12 题）** | **90.0%** (9/10) | **100.0%** (10/10) | +10.0pp（McNemar $p=1.0$） |
| **原始完赛通过率（含阻塞对）** | 10/11（1 题装包 `ECONNRESET`） | 11/12（1 题 900s 执行超时） | — |
| **900s 执行超时率** | **0.0%** (0/12) | **8.3%** (1/12) | +8.3pp |
| **总 `agent_setup` 耗时** | 3,027.8s（~50.5m） | **368.7s**（~6.1m） | **Tau 快 8.21×** |
| **总 `agent_execution` 耗时** | **763.4s**（~12.7m） | 3,835.8s（~63.9m） | **Tau 慢 5.02×** |
| **总 Input / Cache Read Tokens** | 1,688,406 / 1,476,096 | 4,988,428 / 4,685,184 | Input **2.95×** |
| **总 Output Tokens** | **100,164** | 486,068 | Output **4.85×** |
| **总 Prompt Cache 命中率** | 87.4% | 93.9% | +6.5pp（长尾稀释假象） |
| **参考总成本（`deepseek-api`）** | **\$0.1428** | \$0.4202 | **2.94×** |
| **参考单解题成本** | **\$0.0143 / 题** | \$0.0382 / 题 | **Tau 贵 2.67×** |
| **Cache 异常（压缩重置 / 意外失效 / 隐式膨胀）** | **`0 / 0 / 6`** | **`8 / 9 / 0`** | 显著结构性反差 |

#### 全量 12 题逐题对照（`k = 1`）

| 任务（领域 / 难度） | DSH（Reward · 步/工具/耗时/Cache） | Tau（Reward · 步/工具/耗时/Cache） | 裁决 / 备注 |
| :--- | :--- | :--- | :--- |
| `cancel-async-tasks` (SE / H) | `0/1` (`environment`: npm `ECONNRESET`) | `1/1` (51s / 63t / 534.7s / 96.1%) | BLOCKED（DSH 装包抖动） |
| `configure-git-webserver` (Sys / H) | `0/1` (10s / 13t / 99.9s / 88.4%) | `1/1` (80s / 107t / 526.5s / 96.8%) | **Tau WIN***（见 §3.3 假阳性） |
| `custom-memory-heap-crash` (Dbg / M) | `1/1` (9s / 18t / 68.4s / 86.3%) | `1/1` (70s / 104t / 664.3s / 93.7%) | Tie Pass（耗时差 **9.7×**） |
| `fix-code-vulnerability` (Sec / H) | `1/1` (6s / 7t / 19.0s / 89.9%) | `1/1` (19s / 23t / 50.8s / 92.8%) | Tie Pass |
| `log-summary-date-ranges` (Data / M) | `1/1` (4s / 3t / 12.3s / 82.3%) | `1/1` (9s / 12t / 30.4s / 87.6%) | Tie Pass |
| `nginx-request-logging` (Sys / M) | `1/1` (10s / 13t / 40.6s / 91.3%) | `1/1` (23s / 27t / 89.5s / 93.4%) | Tie Pass |
| `password-recovery` (Sec / H) | `1/1` (13s / 23t / 79.3s / 86.0%) | `1/1` (45s / 66t / 212.1s / 89.1%) | Tie Pass（Tau 4 次 Cache 异常） |
| `polyglot-c-py` (SE / M) | `1/1` (11s / 11t / 84.2s / 90.6%) | `1/1` (25s / 33t / 264.9s / 86.7%) | Tie Pass |
| `regex-log` (Data / M) | `1/1` (6s / 5t / 85.7s / 76.7%) | `1/1` (18s / 18t / 265.0s / 89.5%) | Tie Pass |
| `sqlite-db-truncate` (Dbg / M) | `1/1` (7s / 6t / 37.6s / 80.6%) | `1/1` (11s / 14t / 107.3s / 86.2%) | Tie Pass |
| `sqlite-with-gcov` (Sys / M) | `1/1` (15s / 19t / 147.7s / 90.9%) | `1/1` (25s / 33t / 189.9s / 92.9%) | Tie Pass |
| `write-compressor` (SE / H) | `1/1` (9s / 9t / 88.6s / 87.7%) | `0/1` (`AgentTimeoutError` @ 900.2s) | BLOCKED（Tau 执行超时） |

---

### 2.2 口径 B：核心 5 题高对比子集（`k = 3`，AB/BA 交替，30 Trials）

入选子集（覆盖全部 3 道 R1 分歧/阻塞难题 + 2 道最高反差代表题）：`configure-git-webserver` (H)、`write-compressor` (H)、`cancel-async-tasks` (H)、`custom-memory-heap-crash` (M)、`password-recovery` (H)。

| 指标 | `deepseek-harness` (15 Trials) | `tau 0.3.0` (15 Trials) | 差值 / 倍数 |
| :--- | :---: | :---: | :---: |
| **原始 Harbor Verifier 通过** | 11/15（有效完赛 11/14 = **78.6%**） | 11/15（无超时完赛 10/15 = **66.7%**） | 含 1 次超时前已写完通过 |
| **无阻塞配对子集（3 题 × 3 轮）** | 66.7%（`pass^3` = 66.7%） | 77.8%（`pass^3` = 66.7%） | +11.1pp（Bootstrap 95% CI `[0.0pp, 33.3pp]`） |
| **900s 执行超时率** | **0.0%** (0/15) | **20.0%** (3/15) | **+20.0pp** |
| **总 `agent_setup` 耗时** | 3,861.4s（~64.4m） | **350.9s**（~5.8m） | **Tau 快 11.01×** |
| **总 `agent_execution` 耗时** | **1,385.1s**（~23.1m） | 8,217.0s（~137.0m） | **Tau 慢 5.93×** |
| **总 Input / Cache Read Tokens** | 3,255,073 / 2,862,592 | 9,693,325 / 9,109,120 | Input **2.98×** |
| **总 Output Tokens** | **169,666** | 899,507 | Output **5.30×** |
| **总 Prompt Cache 命中率** | 87.9% | 94.0% | +6.0pp（长尾稀释假象） |
| **参考总成本 / 单解题成本** | **\$0.2613（\$0.0238 / 题）** | \$0.7964（\$0.0796 / 题） | **Tau 单题贵 3.34×** |
| **Cache 异常（压缩重置 / 意外失效 / 隐式膨胀）** | **`0 / 0 / 10`** | **`13 / 32 / 0`** | 3 轮高度稳定复现 |

#### 核心 5 题 3 轮明细对照

| 任务（难度） | DSH（R1 / R2 / R3） | Tau（R1 / R2 / R3） | 关键法医行为差异 |
| :--- | :---: | :---: | :--- |
| `configure-git-webserver` (H) | **0/3** (`F / F / F`) | **1/3** (`P* / F / F`) | DSH 3/3 约 10–15 步收工且清场，被 `verify.sh` 隐含密码契约判 404；Tau R1 第 77 轮留兜底 `hello.html` 触发假阳性 |
| `write-compressor` (H) | **3/3** (`P / P / P`) | **1/3** (`T / T / P`) | DSH 6–9 步 / ~88s 稳过；Tau R1/R2 两次 900s 超时，R3 在第 3 轮触发 2.2K 过早压缩后耗时 424.7s 压线通过 |
| `cancel-async-tasks` (H) | **2/2** (`E / P / P`) | **3/3** (`P / T+P / P`) | DSH R1 装包 `ECONNRESET`，R2/R3 稳过；Tau R2 撞 900s 超时但文件已改完通过 Verifier |
| `custom-memory-heap-crash` (M) | **3/3** (`P / P / P`) | **3/3** (`P / P / P`) | DSH ~9 步 / 68s；Tau 70–80 步 / 664–734s，R2 单轮触发 **2 次过早压缩 + 11 次连续意外前缀失效** |
| `password-recovery` (H) | **3/3** (`P / P / P`) | **3/3** (`P / P / P`) | DSH 3 轮共 7 次单步隐式膨胀（峰值 `+40,578` tok）；Tau 3 轮全部触发 14K–25K 过早压缩重置（最大单次掉 `-23,552` cache tok） |

> 符号说明：`P` = PASS、`F` = 完赛 FAIL、`T` = 900s 超时 FAIL、`T+P` = 900s 超时但 Verifier 通过、`E` = `agent_setup` 装包异常。

---

## 3. 源码级四线法医拆解（从现象直抵代码行）

### 3.1 线索一：45 次 KV Cache 异常的精确源码元凶（两个叠加 Bug）

为什么 `tau` 总 Prompt Cache 命中率高达 **94.0%**，法医审计却抓出 **13 次极早期 `compaction_cache_reset`**（真实输入仅 **2.2K–18.6K**）和 **32 次 `unexpected_prefix_invalidation`**？

- **虚荣指标陷阱（Simpson / 长尾稀释）**：`tau` 把 9 步的任务拖成 70–80 步，大量 20K–30K 上下文的后期轮次把加权平均命中率拉高，完美掩盖了前半程频繁的缓存击穿。
- **Bug 1A — 未发往 API 的 `thinking` 被计入 Prompt 预算 + 硬编码 24K 阈值**：
  1. [packages/ai/src/adapters/openai.ts:289-302](../../packages/ai/src/adapters/openai.ts#L289-L302) 的 `toOpenAIMessages()` 在序列化发往推理端点的 `assistant` 消息时，**完全丢弃了 `block.type === "thinking"`**；
  2. 但 [packages/core/src/session/compactor.ts:48-49](../../packages/core/src/session/compactor.ts#L48-L49) 的 `estimateMessagesTokens()` 把 `block.thinking.length` 全额计入了 Prompt Token 预算；
  3. 更致命的是，[packages/cli/src/surface-runtime.ts:185](../../packages/cli/src/surface-runtime.ts#L185) 的 `createSurfaceCompactor()` 没有传入 `maxEstimatedTokens`，导致 [packages/core/src/session/compactor.ts:84](../../packages/core/src/session/compactor.ts#L84) 静默回退到硬编码默认阈值 **`24_000`**（仅为 128K 上下文窗口的 **18.7%**）。
  - **100% 轨迹实证**：在 `write-compressor R3` 中，模型仅在第 2 轮输出 30,296 tokens 深度推理（`cumThinkEstTok = 29,020 > 24,000`），**第 3 轮真实 `input_tokens` 才 2,271**，`SessionCompactor` 便当场触发 `compact:applied` 将全部对话清场；`configure-git-webserver` 三轮同样在真实输入 5.5K / 5.9K / 7.9K（`cumThinkEstTok` 达 18.8K–25.3K）时全部触发压缩，`cache_read` 一律暴跌回静态系统前缀 `1,664`。

- **Bug 1B — “缓存友好”剪枝器反而每 2–3 轮击穿一次 KV Cache**：
  1. [packages/core/src/session/pruner.ts:244-247](../../packages/core/src/session/pruner.ts#L244-L247) 将 `softThresholdTokens` 锁死在 `compactorMaxTokens * 0.65 = 15_600`，且同样调用含 `thinking` 的 `estimateMessagesTokens()`；
  2. 一旦累积 `thinking` 跨过 15.6K（由于裁剪 `tool_result` 永远缩不掉 `thinking` 块），Pruner 就**永久处于武装状态**；
  3. 此后每过 2–3 轮，[packages/core/src/session/pruner.ts:307-335](../../packages/core/src/session/pruner.ts#L307-L335) 把刚滑出 `preserveRecentTurns = 2` 窗口、**上一轮已经原文发给 API 并写入服务端 KV Cache 的历史 `tool_result`**（>4 KB）事后替换成 `[Pruned earlier ...]` 占位符——直接从历史中间截断前缀，击穿后续整段缓存。
  - **100% 轨迹实证**：交叉比对 `tau-trace.json` 的 `decisions` 事件与缓存跌落步号，**`custom-memory-heap-crash` R1/R2 的每一次 `unexpected_prefix_invalidation` 都与 `prune:1` / `prune:2` 决策 100% 一一对应**（如 R2 的 steps 12, 15, 30, 33, 37, 40, 43...）。

---

### 3.2 线索二：5.93× 执行耗时与 5.30× Output Token 膨胀的雪崩链条

将 `custom-memory-heap-crash R1` 与 `write-compressor R3` 逐帧摊开后可见：**Tau 并非工具本身慢，而是 Bug 1A + 1B 引发了“剪枝失忆 → 重读 → 压缩失忆 → 重推”的雪崩。**

- **`custom-memory-heap-crash R1` 逐帧对比**：
  - **DSH（9 步 / 18 工具 / 68.4s / 7,440 output tokens / 18.7K 思考字符）**：第 2 步单轮并行 3 个只读调用（`ls` + `read main.cpp` + `read user.cpp`），第 5 步直接打补丁测 Valgrind，0 压缩、0 剪枝，9 步收工。
  - **Tau（70 步 / 104 工具 / 663.0s / 376.1K 思考字符）**：前 8 步节奏其实紧跟 DSH（已编译 debug/release、读完 `.patch`、跑出 Valgrind & gdb 线索）。但从 **Turn 9** 开始失控：
    - Turn 9：`prune:2` 剪掉了 Turn 1 读的 `/app/main.cpp` 与 Turn 4 的 `.patch`（`cr: 7808 → 2176`）→ **Tau 当轮立刻被迫重新 `read(/app/main.cpp)`**；
    - Turn 10：**Tau 被迫再去 `read` 刚刚落盘的外部化剪枝文件 `...-pruned-bash-4`**；
    - Turn 12–13：Pruner 再次把新读的内容剪掉 → Turn 15 再次重读同一份外部化文件；
    - Turn 17：`compact:applied` 在真实输入仅 8K 时彻底清场 → 最终雪球滚到 **70 步**（R2 甚至滚满 **80 步 `max_turns`**）。
- **`write-compressor R3` 逐帧对比**：
  - **DSH（9 步 / 9 工具 / 88.6s / 16,677 output tokens）**：第 2–3 步读完 `/app/decomp.c` 与数据统计，第 5 步写出 C 压缩器，第 8 步调优通过。
  - **Tau（15 步 / 19 工具 / 424.7s / 331.4K 思考字符）**：Turn 1 读 `/app/decomp.c`，Turn 2 深度推理 30,296 tokens（117.5s）；**Turn 3 立刻被 `compact:applied` 清场（输入 2,271 tok）**，Turn 3 被迫重新 `read(/app/decomp.c)`，随后 Turn 4–6 花了 **260 秒、64,408 output tokens** 重新推演同一套解压算法。R1/R2 正是在这套失忆循环里耗尽 900s 触发 `AgentTimeoutError`。
- **叠加次因（思考模型多轮工具调用未回传 `reasoning_content`）**：`tau` 的 `toOpenAIMessages()` 在同一用户任务内的连续 `tool_calls` 轮次间不回传 `reasoning_content`，导致 `deepseek-v4.1-flash:1214` 跨工具轮次丢失推理连贯性、频繁从零重推（而在 `custom-memory-heap-crash` 与 `write-compressor` 中，Tau 有 **92%–95%** 的输出字符均为 `thinking`）。

---

### 3.3 线索三：`configure-git-webserver`（DSH 0/3 vs Tau 1/3）——教科书级 Benchmark Verifier 假阳性

逐行比对任务容器定义、题面、标准解与评测脚本，发现了纯粹的 **Evaluator 隐藏契约缺陷**：

1. **容器环境**：`environment/Dockerfile` 是裸 Ubuntu 24.04 + `curl`，**未预置 `git` 用户或任何密码**；
2. **题面契约**（`instruction.md`）：仅写 `git clone user@server:/git/server`，并明确告知 Agent：*"I'll setup login with the server to work, you don't have to worry about that."*；
3. **评测脚本隐含假设**（`tests/verify.sh`）：写死了 `spawn git clone git@localhost:/git/server` 并在 `expect` 里发送明文密码 `password`（照抄 `solution/solve.sh` 里的 `echo "git:password" | chpasswd`），**且完全不检查 `git_test.exp` 是否成功**，直接 `curl http://localhost:8080/hello.html` 校验返回是否为 `"hello world"`；
4. **为什么 DSH 0/3、Tau R2/R3 全部 404，唯独 Tau R1 拿了 PASS？**
   - DSH 三轮与 Tau R2/R3 在完成自测后，全部按工程洁癖把 `/var/www/html/hello.html` 清空还原成干净初始态，于是 `verify.sh` 登录 `git:password` 静默失败后 `curl` 拿到 **HTTP 404**；
   - 翻查 Tau R1 的 ATIF 原文（Steps 72–77），模型在收尾阶段反复自言自语权衡：“*万一评测机只 curl 不 push 呢？为了保险我把 `/var/www/html/hello.html`（内容 `hello world`）留在 webroot 兜底吧*”——随后在 Step 77 写入该文件、Step 80 撞 `max_steps` 停机，恰好让 `verify.sh` 在 `git push` 失败的前提下拿到 **HTTP 200 假阳性 PASS**。

> **方法论警示**：哪怕事先跑过了 **100% Oracle 门禁**（因为 `solve.sh` 与 `verify.sh` 共用了作者脑中未写进题面的 `git:password` 约定），依然可能存在题面与校验脚本脱节的隐藏契约漏洞。没有 ATIF 逐帧法医，任何 Leaderboard 都会把这题误记为“Tau 80 步打败 DSH”。

---

### 3.4 线索四：观测层与归因器的两处细节缺口

1. **`tau --trace-out` 仅在退出时写盘**：[packages/cli/src/surfaces/pipe.ts:710](../../packages/cli/src/surfaces/pipe.ts#L710) 仅在 `agent.run()` 结束或 `catch` 后调用一次 `writeFile()`。一旦容器在 900s 被 Harbor 强杀（3 次 `AgentTimeoutError`），`tau-trace.json` 尚未落盘（`hasTrace = false`），丢失全部前序轮次证据。
2. **`@tau/forensics` 将执行超时误并入 `environment` 阻塞对**：[packages/forensics/src/attribution.ts:310-316](../../packages/forensics/src/attribution.ts#L310-L316) 在 `missing_trajectory && exceptionType` 分支无条件返回 `layer: "environment"`，导致 Tau 的 3 次 `AgentTimeoutError` 被当作环境阻塞排除在主胜率分母之外，与 DSH 的 `npm ECONNRESET` 混为一谈。

---

## 4. 锁定的 Phase 2 定向优化与配对 A/B 验证计划

本报告作为 Phase 1 冻结基线（`ae78020`）的完整病理档案，直接锁定 Phase 2 的最小高杠杆改造清单，后续将在**同一份 12 题与 5 题核心切片**上跑出改造前后的配对 A/B 提分与降本实证：

| 优先级 | 改造项 | 涉及模块 | 预期定量收益（验证标尺） |
| :---: | :--- | :--- | :--- |
| **P0 (Top 1)** | **修复 Context 预算估算与 Pruner 缓存语义**：① `estimateMessagesTokens()` 严格按线上传输内容计费（剔除未发送的 `thinking`）并锚定上一轮真实 `inputTokens`；② `createSurfaceCompactor` 按 `contextWindow` 比例缩放（如 80% ≈ 100K，废除 24K 硬编码）；③ `ToolResultPruner` 禁止常规轮次事后改写已发送历史前缀，仅在逼近窗口上限前做一次性批量释放或入窗前截断 | `@tau/core` (`compactor.ts`, `pruner.ts`), `@tau/cli` (`surface-runtime.ts`) | 核心 5 题 `k = 3` 的 `compaction_cache_reset`（13 → **0**）与 `unexpected_prefix_invalidation`（32 → **0**）；消除失忆重读循环，执行耗时与步数压降 **≥50%**，`write-compressor` 超时率 **67% → 0%** |
| **P0 (Top 2)** | **思考模型同轮 `reasoning_content` 回传**：在 `OpenAIProvider` / `toOpenAIMessages()` 中，对同一用户轮次内的 `tool_calls` 历史按协议回传 `reasoning_content`（跨用户轮次清除） | `@tau/ai` (`adapters/openai.ts`) | 消除相邻工具轮次反复从头重推，显著压降单题 Output Tokens 与 `agent_execution` 墙钟耗时 |
| **P1 (观测加固)** | **超时无损轨迹 + 超时归因分流**：`pipe.ts` 在每轮 `finalizeTurn()` 原子刷新 `--trace-out`；`@tau/forensics` 的 `missing_trajectory` 分支显式排除 `AgentTimeoutError` / `trial.timedOut`，归入 `budget` 层 | `@tau/cli` (`pipe.ts`), `@tau/forensics` (`attribution.ts`) | 超时 Trial 轨迹留存率 **0% → 100%**，主胜率分母不再隐藏执行超时 |
