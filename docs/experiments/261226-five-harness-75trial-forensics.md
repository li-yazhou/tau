# 实验报告：同模型 5 大开源 Agent Harness 75 场轨迹法医横评（`opencode-v2` / `deepseek-harness` / `pi` / `codex` / `tau`）

| 字段 | 内容 |
| :--- | :--- |
| **实验日期** | 2026-12-23 ～ 2026-12-26 |
| **评测对象（5 Harness）** | ① `opencode-v2`（`2.6.7`，`openai_chat_completions`）<br>② `deepseek-harness`（`0.3.0-rc.4`，`openai_chat_completions`）<br>③ `pi`（`1.11.0`，`openai_chat_completions`）<br>④ `codex`（`0.180.0`，`openai_responses` — 唯一支持的线缆协议）<br>⑤ `tau`（`0.3.0`，Phase 2 内核提交 `b69314e`，`openai_chat_completions`，`max_turns = 80`） |
| **统一模型与端点** | `ollama/deepseek-v4.1-flash:1214`（`https://ollama.com/v1`，默认采样与思考模式） |
| **验证集与样本量** | Phase 1 冻结核心 5 题（`terminal-bench@2.0`）× `k = 3` = **单 Harness 15 trials，5 家合计 75 trials**（另附 1 题 `hermes` 上游适配器阻断复盘）：`cancel-async-tasks` (H)、`configure-git-webserver` (H)、`custom-memory-heap-crash` (M)、`password-recovery` (H)、`write-compressor` (H) |
| **运行与分析栈** | Harbor `0.30.0` + `atif==2.0.0` + Docker `29.8.2` + 零 LLM 离线法医包 [`@tau/forensics`](../../packages/forensics/src/cli.ts)（零代码修改直读全部 5 家 ATIF 轨迹） |
| **协议与成本口径声明** | ① `codex` 仅支持 `openai_responses`，其余 4 家为 `openai_chat_completions`，文中所有跨协议比较均显式标注；<br>② 成本统一采用 DeepSeek 官方 API 参考价卡（输入 \$0.28 / 缓存命中 \$0.028 / 输出 \$0.42 per 1M tokens），全部标注 `estimated (reference rate card)`，严禁混同实付账单 |
| **关联文档** | [261224-harbor-dsh-vs-tau-forensics.md](./261224-harbor-dsh-vs-tau-forensics.md) · [261225-tau-phase2-kv-cache-ab.md](./261225-tau-phase2-kv-cache-ab.md) · [roadmap.md](../roadmap.md) |

> **核心结论（BLUF）**：在固定同一模型、同一容器基准集、同一离线法医引擎的 75 场横向实测中，我们把 5 个主流开源 Coding Agent Harness 拉到同一坐标系下，得到 4 条有源码与轨迹双证的工程判断：
> 1. **“健康 Harness 里的辛普森悖论”在 75 场全样本成立**：只要没有缓存雪崩，**总体 Prompt Cache 命中率与单解题成本呈负相关**。在 4 个真实题 100% 全过的 Harness 中，Cache 命中率从 `deepseek-harness`（87.9%）→ `opencode-v2`（89.2%）→ `codex`（92.0%）→ `tau P2`（94.6%）一路走高，但单题参考成本反而是 **\$0.0238 / \$0.0169 → \$0.0339 → \$0.0542**。前缀健康之后，真正决定延迟与成本的是**步数节奏与工具粒度**，而非把长尾上下文反复刷出 95% 命中率。
> 2. **4 个真实题上，Harness 差异主要体现在“效率-过早收尾”权衡**：`opencode-v2`（12/12，均步 10.6，\$0.0169/题）与 `deepseek-harness`（11/11，均步 11.8，\$0.0238/题）落在**高通过 × 低成本甜点区**；`pi` 端到端墙钟最快（2,294.7s），但极简 Prompt 零自测引导导致其在 `cancel-async-tasks` 上 2/3 轮早停（4–9 步收工未测并发上限边界）；`codex` 处于稳健中档（12/12，均步 15.0，\$0.0339/题）；`tau P2` 部署最快且零异常（`setup` 214.4s，快于同侪 4.8×–18.0×；真实题 12/12），但受限于工具描述反批处理与宿主机习惯泄漏，步数仍偏碎（29.3 步，\$0.0542/题）。
> 3. **已知 Verifier 隐含契约题在 5 家上全面坐实**：`configure-git-webserver` 在 5 家合计仅 **1/14**（`opencode-v2 0/2`、`pi 0/3`、`deepseek-harness 0/3`、`codex 0/3`、`tau P2 1/3`），进一步印证了 Phase 1 的判定——该题 `verify.sh` 写死未在题面声明的 `git:password` 契约，唯一通过的 1 次来自兜底预置 `hello.html`。
> 4. **源码级法医为 `tau` Phase 2B 锁定了清晰、单变量可验证的降步路径**：`tau P2` 单步输出（987 tok/步）与 `opencode-v2`（945 tok/步）、`pi`（976 tok/步）几乎无异，2.8× 的总步数差并非“每步啰嗦”，而是 **5 处明确的 Harness 工程因素**叠加所致（`bash.ts` 反批处理提示与 30s 短超时、`read.ts` 200 行小分页、单 hunk `edit`、无并发提示且去掉了 `Be concise`、宿主机 `.tau/backups/` 措辞与 L3 正则误伤泄漏至容器模式）。

---

## 1. 实验设计、版本锁定与环境记录

### 1.1 复现参数与版本锁定

除 `tau` 使用自建 Harbor 适配器（[`integrations/harbor-agent-tau/`](../../integrations/harbor-agent-tau/)）外，其余 4 家均直接使用 Harbor `0.30.0` 内置适配器并在每轮显式锁定版本号与超时倍率：

| Harness | Harbor Agent 参数 | 线缆协议 | 关键运行参数 |
| :--- | :--- | :--- | :--- |
| `opencode-v2` | `-a opencode-v2`（`@opencode/cli@2.6.7`） | `openai_chat_completions` | R3 起加 `--agent-setup-timeout-multiplier 2.0`（R2 出现 1 次 360s 装包超时） |
| `deepseek-harness` | `-a deepseek-harness`（`0.3.0-rc.4`） | `openai_chat_completions` | Phase 1 冻结基线（15 trials；1 次 npm `ECONNRESET`） |
| `pi` | `-a pi --ak version=1.11.0` | `openai_chat_completions` | `--agent-setup-timeout-multiplier 2.0`，0 异常 |
| `codex` | `-a codex --ak version=0.180.0` | `openai_responses` | `--agent-setup-timeout-multiplier 2.0`（2 次装包实测 380.7s / 382.0s，超过 Harbor 默认 360s） |
| `tau` (Phase 2) | `--agent harbor_agent_tau.agent:TauHarborAgent` | `openai_chat_completions` | 单文件 `dist-bin/tau.mjs`（提交 `b69314e`），`--container --yes --max-turns 80` |

> **上游适配器阻断备忘（`hermes`）**：本次横评原计划纳入 `hermes-agent`，但在 1 题冒烟验证中发现 Harbor `0.30.0` 内置 `hermes.py` 在耗时 ~6m38s 跑完 `install.sh` 后，固定执行 `hermes version` 做安装校验；而 `hermes` `main` 与 `v1.0.7` 均返回 `hermes: 'version' is not a hermes command`（`NonZeroAgentExitCodeError`, exit 2）。因属上游适配器版本不匹配且单容器装包成本过高，本期横评将其暂停，改由 `opencode-v2`、`pi`、`codex` 补齐 5 方谱系。

### 1.2 复现命令模板（以 `pi` 与 `codex` 为例）

```bash
# pi (1.11.0, openai_chat_completions)
for r in 1 2 3; do
  harbor run \
    -p /path/to/datasets/terminal-bench \
    -i configure-git-webserver -i write-compressor \
    -i cancel-async-tasks -i custom-memory-heap-crash -i password-recovery \
    -a pi --ak version=1.11.0 --agent-setup-timeout-multiplier 2.0 \
    -m ollama/deepseek-v4.1-flash:1214 --base-url https://ollama.com/v1 \
    --api-key-name OLLAMA_API_KEY --api-format openai_chat_completions \
    --atif-version 1,2 --atif-allow-major-conversion \
    --env-file .env -n 2 --jobs-dir /path/to/harbor-jobs --job-name "p2a-core5-pi-r${r}"
done

# codex (0.180.0, openai_responses)
for r in 1 2 3; do
  harbor run \
    -p /path/to/datasets/terminal-bench \
    -i configure-git-webserver -i write-compressor \
    -i cancel-async-tasks -i custom-memory-heap-crash -i password-recovery \
    -a codex --ak version=0.180.0 --agent-setup-timeout-multiplier 2.0 \
    -m ollama/deepseek-v4.1-flash:1214 --base-url https://ollama.com/v1 \
    --api-key-name OLLAMA_API_KEY --api-format openai_responses \
    --atif-version 1,2 --atif-allow-major-conversion \
    --env-file .env -n 2 --jobs-dir /path/to/harbor-jobs --job-name "p2a-core5-codex-r${r}"
done
```

---

## 2. 5 Harness（75 场）全景记分卡

### 2.1 宏观总表（每家 15 Trials）

| 指标 | `opencode-v2`<br>(`2.6.7`) | `deepseek-harness`<br>(`0.3.0-rc.4`) | `pi`<br>(`1.11.0`) | `codex`<br>(`0.180.0`, `responses`) | `tau` Phase 2<br>(`b69314e`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **4 道真实题通过** *(剔除 CGW)* | **12/12 (100%)** | **11/11 (100%)** | 10/12 (83.3%) | **12/12 (100%)** | **12/12 (100%)** |
| **5 题有效通过** *(剔除装包异常)* | 12/14 (85.7%) | 11/14 (78.6%) | 10/15 (66.7%) | 12/15 (80.0%) | **13/15*** (86.7%) |
| **装包异常 / 900s 执行超时** | 1 / 0 | 1 / 0 | **0 / 0** | **0 / 0** | **0 / 0** |
| **总 `agent_setup` 耗时** | 3,775.3s | 3,861.4s | 1,027.8s | 3,023.4s | **214.4s** |
| **总 `agent_execution` 耗时** | **988.5s** | 1,385.1s | 1,266.9s | 1,702.2s | 2,744.1s |
| **端到端总墙钟（`setup + exec`）** | 4,763.9s | 5,246.5s | **2,294.7s** | 4,725.6s | **2,958.5s** |
| **首步输入 Token（Prompt+Schema）** | 6,301 | 6,136 | **1,655** | 8,161 | **1,934** |
| **总 Input / Cache Read Tokens** | 2.61M / 2.33M | 3.26M / 2.86M | 3.37M / 2.94M | 6.14M / 5.65M | 12.52M / 11.84M |
| **总体 Prompt Cache 命中率** | 89.24% | 87.94% | 87.35% | 92.02% | **94.57%** |
| **总 Output Tokens（单轨均值）** | **140.8K** (**10,055**) | 169.7K (12,119) | 188.4K (12,560) | 265.7K (17,712) | 433.3K (28,884) |
| **单轨平均 Agent 步数** | **10.6 步** | 11.8 步 | 12.9 步 | 15.0 步 | 29.3 步 |
| **单步平均 Output Tokens** | **945** | 1,028 | 976 | 1,181 | **987** |
| **参考总成本（`deepseek-api`）** | **\$0.2031** | \$0.2613 | \$0.2809 | \$0.4071 | \$0.7041 |
| **参考单解题成本** | **\$0.0169** | \$0.0238 | \$0.0281 | \$0.0339 | \$0.0542 |
| **Cache 异常** *(压缩/失效/膨胀)* | `0 / 1 / 0` | `0 / 0 / 10` | `0 / 0 / 6` | `1* / 0 / 6` | `0 / 0 / 3` |

*\*注：`tau` 5 题 13/15 中包含 1 次 `configure-git-webserver` 兜底预置 `hello.html` 通过；`codex` 唯一的 1 次 `compaction_cache_reset` 经法医确认系 Responses API 服务端 `web_search_call` 多遍计费伪影（详见 §4.3）。*

### 2.2 逐题 5 方横向矩阵（通过 · 均 `exec` · 均步数 · 均输出 · 均成本）

| 题目（难度） | `opencode-v2` | `deepseek-harness` | `pi` | `codex` (`responses`) | `tau` Phase 2 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `cancel-async-tasks` (H) | **3/3** · 92.2s · **7.7 步** · 10.6K · **\$0.0108** | **2/2** *(1 装包错)* · 160.8s · 17.5 步 · 17.0K · \$0.0213 | **1/3** *(早停)* · **76.6s** · 12.7 步 · 10.8K · \$0.0124 | **3/3** · 102.7s · 13.7 步 · 18.5K · \$0.0203 | **3/3** · 257.2s · 26.0 步 · 36.2K · \$0.0508 |
| `custom-memory-heap-crash` (M) | **3/3** · **70.2s** · 15.0 步 · **7.4K** · \$0.0172 | **3/3** · 76.7s · **11.3 步** · 7.7K · **\$0.0137** | **3/3** · 72.1s · 13.7 步 · 8.7K · \$0.0204 | **3/3** · 126.7s · 20.7 步 · 17.2K · \$0.0382 | **3/3** · 186.0s · 41.0 步 · 24.5K · \$0.0505 |
| `password-recovery` (H) | **3/3** · **29.9s** · **9.0 步** · **3.6K** · **\$0.0097** | **3/3** · 65.1s · 12.0 步 · 11.5K · \$0.0258 | **3/3** · 51.5s · 12.7 步 · 9.1K · \$0.0178 | **3/3** · 61.6s · 10.3 步 · 10.2K · \$0.0187 | **3/3** · 55.9s · 16.0 步 · 10.3K · \$0.0196 |
| `write-compressor` (H) | **3/3** · **76.9s** · 8.7 步 · **16.1K** · \$0.0156 | **3/3** · 85.3s · **7.7 步** · 16.8K · **\$0.0154** | **3/3** · 86.3s · 8.7 步 · 20.4K · \$0.0176 | **3/3** · 96.9s · 9.3 步 · 19.6K · \$0.0212 | **3/3** · 175.4s · 19.3 步 · 39.2K · \$0.0500 |
| `configure-git-webserver` (H, 契约争议题) | 0/2 *(1 装包超时)* · 90.3s · 14.0 步 · 13.7K · \$0.0216 | 0/3 · 127.4s · 12.3 步 · 9.2K · \$0.0180 | 0/3 · 135.8s · 16.7 步 · 13.7K · \$0.0254 | 0/3 · 179.6s · 21.0 步 · 23.1K · \$0.0373 | 1/3* · 240.2s · 44.0 步 · 34.2K · \$0.0637 |

---

## 3. 75 场实证规律：健康 Harness 里的辛普森悖论与工程画像

### 3.1 为什么 Cache 命中率最高反而是最贵的？

在 Phase 1 阶段，我们看到的还是“病态缓存”（`tau P1` 45 次前缀击穿导致超时雪崩）；但把 5 个**缓存均已健康**的 Harness 摆在一起，呈现出一个极具反直觉价值的规律：

```mermaid
flowchart LR
  P["pi (1.11.0)\nCache 87.4% | 12.9步\n早停风险 10/12\nWall 最快 2,295s"]
  D["deepseek-harness\nCache 87.9% | 11.8步\n真实题 11/11 | USD 0.0238\n甜点区"]
  O["opencode-v2 (2.6.7)\nCache 89.2% | 10.6步\n真实题 12/12 | USD 0.0169\n执行与成本最优"]
  C["codex (0.180.0)\nCache 92.0% | 15.0步\n真实题 12/12 | USD 0.0339\n稳健中档 responses"]
  T["tau Phase 2 (b69314e)\nCache 94.6% | 29.3步\n真实题 12/12 | USD 0.0542\n装包最快 214s / 步数偏碎"]

  P --> D
  D --> O
  O --> C
  C --> T

  classDef warn fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f
  classDef sweet fill:#dcfce7,stroke:#16a34a,stroke-width:2px,color:#14532d
  classDef mid fill:#e0f2fe,stroke:#0284c7,stroke-width:1.5px,color:#0c4a6e
  classDef heavy fill:#f3e8ff,stroke:#9333ea,stroke-width:1.5px,color:#581c87

  class P warn
  class D,O sweet
  class C mid
  class T heavy
```

算术本质非常直白：一次 Agent 会话的首步永远需要冷启动预填（prefill），后续每多走 1 步，都会把前 $t-1$ 步的完整前缀再读一次缓存。一个 **10 步解题**的 Harness，前几步冷启动占比高，总命中率自然停在 `87%–89%`，但总 Input 只有 **2.6M–3.3M**、总 Output 只有 **140K–170K**；而一个 **29 步解题**的 Harness，把 40K–68K 的上下文连刷 20 多轮，总命中率会被“长尾反复读旧前缀”轻松拉高到 **94.6%**，代价是总 Input 膨胀到 **12.5M**、总 Output 膨胀到 **433K**（\$0.42/1M 的输出与持续增长的步数成为最大成本项）。

因此，**评估 Harness 的 KV Cache 工程质量绝不能只盯总体命中率**：必须把 **前缀健康度**（0 意外失效、0 过早压缩）与 **步数/输出经济性**（单题步数、单题输出 Token、参考单解题成本）绑在一起看。

### 3.2 5 家工具与行为画像（75 场轨迹统计）

| 行为画像指标 | `opencode-v2` | `deepseek-harness` | `pi` | `codex` | `tau` Phase 2 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **总步数 / 总工具调用** | 149 / 178 | 165 / 211 | 193 / 239 | 225 / 287 | 439 / 522 |
| **多工具并发步占比（≥2 tool/step）** | 21.5% | **30.9%** | 29.0% | 23.6% | 21.6% |
| **单步平均输出 Token** | 945 | 1,028 | 976 | 1,181 | **987** |
| **单步平均思考字符 / 可见正文字符** | 2,904 / 41 | 1,972 / 43 | 2,721 / 34 | 3,234 / 114 | 2,651 / 84 |
| **Shell 命令占比 / 复合命令占比** | 85.4% / 92.1% | 88.6% / 92.0% | 92.5% / 93.7% | 99.3% / 83.9% | 81.4% / 91.8% |
| **平均单次工具输出字节（最大字节）** | 1,502 B (27 KB) | 1,709 B (8 KB*) | 2,401 B (51 KB) | 1,772 B (10 KB) | **943 B** (18 KB) |
| **失败工具调用数（含隐式非零退出）** | 0* | 18 | 1* | 25 | **40** |
| **高频原始工具 Top-4** | `shell`(152), `write`(16), `read`(7), `edit`(3) | `bash`(187), `read`(14), `apply_patch`(5), `job_*`(4) | `bash`(221), `edit`(9), `read`(5), `write`(4) | `exec_command`(280), `write_stdin`(5), `apply_patch`(1), `web_search`(1) | `bash`(425), `write`(36), `edit`(35), `read`(18), `todo_write`(7) |

*\*注：`opencode-v2` 与 `pi` 的部分 shell 非零退出封装在纯文本输出中，未映射为 ATIF `exitCode` 字段；`deepseek-harness` 单工具输出在 ATIF 导出或裁剪后封顶 8,192 B。*

一个关键反直觉事实浮出水面：**`tau` 单步并不啰嗦**（987 tok/步 vs `opencode-v2` 945、`pi` 976），真正拖慢 `tau` 的是 **439 步（2.95× 于 `opencode-v2`）的碎步节奏**以及 **40 次失败工具调用**（含 8 次安全拦截与 3 次 30s 超时）。

---

## 4. 四个真实切口的轨迹法医 × 源码级拆解

### 4.1 切口 1：`opencode-v2` 为何能做到 10.6 步零膨胀？其 Step 3 缓存回退从何而来？

#### A. 10.6 步 / \$0.0169 / 0 隐式膨胀的源码成因
对照 `opencode` v2 源码与轨迹，它的高效率并非靠激进压窄工具输出截断，而是 4 项克制设计的合力：
1. **16 行高密度基座 Prompt + 显式并发引导**：`packages/core/src/session/runner/prompt/system.txt:1-16` 明确要求 `"Keep responses clear and concise"` 与 `"Run independent tool calls in parallel. They run at the same time, so they can't depend on each other."`（`system.txt:7`）。`OptimizePlugin`（`packages/core/src/plugin/optimize.ts:24-62`）不匹配 `deepseek-*`，因此 DeepSeek 直接吃干净基座 Prompt，无冗长模型特化模板。
2. **`todowrite` 默认关闭**：`packages/schema/src/config/flag.ts:11,57` 将 `todowrite` 设为 opt-in 默认关闭，完全没有无意义的清单更新轮次。
3. **统一 50 KiB / 2,000 行落盘护栏 + 拒绝中途改写前缀**：`packages/core/src/tool-output.ts:13-14` 与 `session/runner/step.ts:163-179` 对所有工具输出及报错施加统一上限（超限自动落盘 `tool-output/tool_*`）；同时 `config/normalize.ts:400` 显式废弃了 v1 的中途 `compaction.prune`，仅保留满窗触发的全量压缩（`session/compaction.ts:125-131`），常规轮次零前缀扰动。
4. **抑制无效大输出**：`session/system-prompt.ts:19-38` 提示读取大文件优先用 `grep` 并禁止在 `shell` 里拼装大段分隔符噪声；最终 14 条有效轨迹的 `avgToolOutputBytes` 稳定在 **1,502 B**，全程 **0 次** `Δ input_tokens > 4,000` 隐式膨胀。

#### B. Step 3 缓存回退（`-5,760` / `-1,664`）的实证排除与源码隐患定位
在全部 14 场正式轨迹与 1 场冒烟轨迹中，我们逐场检查了前 4 步的 `input_tokens → cache_read_tokens` 演化：
- **13/14 场正式轨迹呈现 100% 单调递增**：Step 2 预热后，Step 3 全部稳定命中 `6,144–6,400` tokens（命中率 73.5%–96.6%），证明 `opencode-v2` 在 Step 2 → Step 3 之间**不存在确定性的 Prompt 改写**。源码核对也证实 `InstructionState` 在 Step 1 冻结初始值存入 SQLite（`session/instruction-state.ts:80-115`），`Snapshot` 仅写入元数据不入 LLM 请求（`runner/step.ts:91`），异步标题生成 `SessionTitle.generate` 走独立请求（`session/title.ts:127-200`）。
- **唯独 1 场正式（`configure-git-webserver__H7YMNoR`）与 1 场冒烟在 Step 3 骤降后于 Step 4 瞬间全额恢复**：
  - `configure-git-webserver__H7YMNoR`：Step 2 `6,265 / 6,144`（98.1%，命中前序容器残留的系统提示缓存）→ Step 3 `6,619 / 384`（5.8%，`-5,760`）→ Step 4 `7,970 / 6,528`（81.9%，恰好等于 Step 3 完整输入向下 64 对齐！）；
  - 冒烟 `custom-memory-heap-crash__XchVK6H`：Step 2 `6,429 / 2,304` → Step 3 `8,601 / 640`（`-1,664`）→ Step 4 `9,802 / 8,576`（87.5%）。
- **结论与源码观察点**：该现象主要归因于 **Ollama Cloud 多副本推理集群的间歇性冷副本路由漂移**（Step 2 落在热副本，Step 3 漂移到冷副本，Step 4 继续粘滞在同一副本从而满额命中 Step 3 前缀）。同时源码审计发现两个在特定条件下会触发前缀失效的潜伏点值得留意：① `tool/plugin/read.ts:159-169` 读取初始 cwd 外部文件时会触发懒发现 `AGENTS.md` 并注入合成 `role: "user"` 消息，在 DeepSeek 模板下会截断此前 assistant 的思考链缓存；② `packages/ai/src/protocols/openai-chat.ts:512-544` 按 `observedField` 回传思考字段（若上游流式字段名为 `delta.reasoning`，回传键为 `"reasoning"` 而非 `"reasoning_content"`）。

---

### 4.2 切口 2：`pi`（`1.11.0`）的极简主义边界——为什么在 `cancel-async-tasks` 上 2/3 早停？

`pi` 交出了全场最快的端到端墙钟耗时（**2,294.7s**，比 `opencode-v2` 快 2.08×，比 `deepseek-harness` 快 2.29×）和最小的首步输入（**1,655 tokens**，仅为 `codex` 的 1/5），却在 4 道真实题中唯一丢分（`10/12`，2 次失分全部集中在 `cancel-async-tasks`）。对照轨迹与源码，`pi` 精准勾勒出了“**极简 Prompt 的下界**”：

| `pi` 轮次 | 结果 | 耗时 / 步数 | 轨迹行为 | Verifier 结果 |
| :--- | :---: | :---: | :--- | :--- |
| **R1** (`WcKmCk7`) | FAIL | 38.5s / 9 步 | Step 8 修改 `/app/run.py` 后，Step 9 仅跑 1 条 49 字节烟雾脚本即收工 | 1/6 通过（破坏 5 项并发与取消测试） |
| **R2** (`y57Yhep`) | FAIL | **20.7s / 4 步** | Step 3 写完 `/app/run.py`，Step 4 仅跑 2 个极短 happy-path 脚本（16 B / 82 B）即宣告完成 | 5/6 通过，**独挂 `test_tasks_cancel_above_max_concurrent`**（未打印 `Cleaned up.`） |
| **R3** (`2N5rGSP`) | **PASS** | 170.7s / 25 步 | Step 12 自测子进程 SIGINT 时真正撞到 `exitCode: 124` 挂死，随后深挖 13 步修通全部竞态 | **6/6 全部通过** |

**源码证据**（`packages/coding-agent/src/core/system-prompt.ts:104-183`）：
- `pi` 的默认系统提示只有 1 句角色定义、4 个工具的一行简介（`read`/`bash`/`edit`/`write`）和几条格式规则（含 `"Be concise in your responses"`），**全文零处提及边界自测、回归验证或失败排查**。
- 当任务本身具备确定性报错信号（如 `custom-memory-heap-crash` 明确 segfault、`write-compressor` 明确 `cmp` 字节校验、`password-recovery` 明确密码验证），`pi` 全部 **3/3** 轻松通过；
- 一旦任务涉及**需要 Agent 主动构造边界测试才能暴露的并发/信号竞态**（如 `cancel-async-tasks` 的“任务数超过 `max_concurrent` 时收到 `SIGINT` 仍须保证清理块执行”），没有 Harness 层“验证边界条件”护栏的 `pi` 就会在第一版看似能跑的草稿上直接收尾。

---

### 4.3 切口 3：`codex`（`0.180.0`，`openai_responses`）的计费伪影与稳健画像

`codex` 在本次 15 场中表现非常稳健（4 道真实题 **12/12**，0 异常，0 超时，均步 15.0），但法医分析揭露了 2 个只有跨协议实跑才能看到的工程细节：

1. **R3 `configure-git-webserver__9bHYYTX` 的“假性压缩重置”实为 Responses API 服务端工具多遍计费伪影**：
   - `@tau/forensics` 在该场 Step 7 报出 `Δ input = +21,397` 隐式膨胀，紧接着在 Step 9 报出 `compaction_cache_reset`（`input 36,397 → 19,281`，`cache_read 28,032 → 16,384`，`-11,648`）。
   - 翻开原始轨迹才发现：**Step 7 根本没有发生大体积工具输出，Step 9 也没有触发任何上下文压缩！** 真相是 `codex` 未在离线评测中禁用内置网页搜索（`disable_web_search` 未开启），模型在 Step 7 触发了 1 次服务端内置 `web_search_call`；在 `openai_responses` 协议下，一次包含服务端搜索的响应内部会执行多遍前向推理并将多次 `input_tokens` / `cached_tokens` 累加到单个 Step 的 `usage` 里（导致 Step 7 账面虚高到 `36,397 / 28,032`），到了 Step 9 恢复单遍调用时（`19,281 / 16,384`），离线差值算法便误判为“上下文缩容 + 缓存重置”。
   - **双向工程启示**：① 离线评测容器运行 `codex` 时建议显式关闭内置网络搜索，避免不可复现的外部搜索与计费干扰；② `@tau/forensics` 后续版本应在缓存差值判定中识别服务端多遍内置工具（如 `web_search_call`），将其标记为 `server_tool_multipass` 而非 `compaction_cache_reset`。
2. **重装包长尾风险**：`codex` 15 次 `npm install -g @openai/codex@0.180.0` 累计耗时 `3,023.4s`，其中 R1 有 2 次达到 **380.7s** 和 **382.0s**；若未加 `--agent-setup-timeout-multiplier 2.0`，这 2 场会直接撞上 Harbor 默认 360s 装包超时。这也反向凸显了 `tau` 预编译单文件分发（15 场总 `setup` 仅 **214.4s**，单场均值 **14.3s**）在大规模离线基准测试中的基础设施优势。

---

### 4.4 切口 4：`tau` Phase 2 为何仍有 29.3 步？逐行对齐 5 个源码杠杆

对照 `custom-memory-heap-crash`（`tau` 41.0 步 vs `DSH` 11.3 / `pi` 13.7 / `opencode-v2` 15.0 / `codex` 20.7）与 `write-compressor`（`tau` 19.3 步 vs 同侪 7.7–9.3 步）的逐轮轨迹和 4 仓源码，`tau` 的额外步数完全收敛到 **5 个具体、可单独消融的源码点**：

| # | 源码位置 | 现状设计 | 轨迹实证后果 | 同侪参照 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | [`packages/agent/src/tools/bash.ts:6,41`](../../packages/agent/src/tools/bash.ts#L6-L41) | 工具描述写死 `"Prefer single read-only commands when inspecting files."`（源于宿主机 L0 审批偏好）；且默认超时仅 `30_000ms` | 诱导模型在容器里把探索拆成大量小步（`avgToolOutputBytes` 仅 943 B，约为同侪一半）；`cancel-async-tasks` 触发 **3 次** `30000ms` 超时重试 | `opencode` / `DSH` 默认 `120_000ms`，无反批处理措辞；`DSH` 仅提示检查 `[exit code: N]` |
| **2** | [`packages/cli/src/surfaces/pipe.ts:492-494`](../../packages/cli/src/surfaces/pipe.ts#L492-L494) | `--container` 覆盖了宿主机 `-p` 的 `"Be concise..."`，改为开放式 `"verify your changes with real commands/tests, and finish cleanly..."`，且**缺少并行只读工具调用指引** | 零早停（12/12），但放任过度复验（`heap-crash__YMAxLBh` 修复后从 Step 30 反复验证到 Step 47）；虽内核 [`tool-dispatcher.ts:165`](../../packages/core/src/core/tool-dispatcher.ts#L165) 支持只读并发，多工具步占比仅 21.6%（低于 `DSH` 30.9%、`pi` 29.0%） | `opencode` (`system.txt:7`) 显式要求并行独立工具 + 保持简洁 |
| **3** | [`packages/agent/src/tools/read.ts:5-6`](../../packages/agent/src/tools/read.ts#L5-L6) & [`edit.ts:40-49`](../../packages/agent/src/tools/edit.ts#L40-L49) | `read` 默认分页 `DEFAULT_LIMIT = 200`（上限 `1000`）；`edit` 仅支持单 hunk `{ path, oldText, newText }` | 读中等源码易多轮翻页；修改分散代码块无法单轮合并（`tau` 累计 `write 36 + edit 35 = 71` 次，是 `opencode-v2` 19 次的 **3.7×**） | `opencode` / `pi` / `DSH` `read` 均为 `2,000` 行 / 50 KiB；`pi` 支持多 hunk `edits[]`，`DSH` 提供多文件 `apply_patch` |
| **4** | [`packages/cli/src/surfaces/pipe.ts:486-487`](../../packages/cli/src/surfaces/pipe.ts#L486-L487) & [`todo.ts:104-105`](../../packages/agent/src/tools/todo.ts#L104-L105) | 容器模式无条件挂载 `todo_write`、`delegate_explore`、`web_fetch`，且 `todo_write` 无“简单任务跳过”护栏 | `write-compressor__PAwd5Kh` Step 9 调用 `todo_write` 耗去 **8,481 输出 Token**，收尾又多花 2 轮（Step 32 还因传 `completed` 触发枚举校验错） | `opencode-v2` 默认关闭 `todowrite`；`DSH` 明确提示 `"skip it for trivial single-step tasks"` |
| **5** | [`packages/agent/src/tools/read.ts:30`](../../packages/agent/src/tools/read.ts#L30) 等 + `b69314e` 旧 L3 规则 | 工具描述在 `--container` 下仍透出 `"Relative path inside the workspace"` 与 `"backs up existing files to .tau/backups/"`；`b69314e` 尚含旧 L3 正则 | 模型额外花步数排查 `.tau/` 残留（`heap-crash__YMAxLBh` Step 45）；15 场触发 **8 次 `SECURITY_HARD_DENY`**（4× `shutdown` C++ 标识符、1× 只读 `dd`、3× `~/.ssh`） | 注：前 5 次 `shutdown`/`dd` 误杀已在提交 `70b2714` 升级 Bash AST 语义判定修复 |

---

## 5. 下一阶段（Phase 2B）单变量实验假设与验收标尺

基于上述 5 项源码级根因，以及 `opencode-v2`（10.6 步 / 12/12）与 `pi`（4–9 步早停失分）共同标定的**安全下界**，我们为 `tau` Phase 2B 制定清晰、克制的单变量改造假设（基于已含 L3 AST 修复的 `70b2714`）：

1. **核心改动（容器模式 Prompt 与工具节奏校准，不改动核心循环与缓存状态机）**：
   - **容器友好工具描述**：在 `--container` 模式下移除 `bash.ts` 的 `"Prefer single read-only commands"` 与各文件工具的宿主机 `.tau/backups/` / 相对路径措辞，并将容器 `bash` 默认超时对齐行业基线（`30s → 120s`）；
   - **并行与简洁护栏**：在 `--container` 基座提示中补回简洁约束 + 独立只读工具并行提示，同时保留“用针对性真实命令/边界测试验证改动后立即收尾”的明确边界（防止退化成 `pi` 式早停）；
   - **阅读与编辑吞吐**：`read` 默认分页由 `200` 提至 `500`–`1000`；`todo_write` 补齐“单目标/小任务跳过”指引（或容器无头模式默认精简 `todo_write` / `web_fetch` 暴露面）。
2. **Phase 2B 量化验收门禁（冻结核心 5 题 × `k = 3`，与 Phase 2 `b69314e` 配对 A/B）**：
   - **质量底线（零回归）**：4 道真实题保持 **12/12（100%）**，`pass^3` 不降级，0 异常、0 超时；
   - **KV Cache 纪律（零回归）**：`compaction_cache_reset = 0`、`unexpected_prefix_invalidation = 0`；
   - **效率目标**：单轨均步从 **29.3 步压降至 ≤ 16 步**，总 `agent_execution` 从 **2,744.1s 压降至 ≤ 1,600s**，参考单解题成本从 **\$0.0542 压降至 ≤ \$0.030**，使 `tau` 在保持 18× 装包速度优势的同时，纯执行效率也进入第一梯队。

---

## 6. 实证补录：Phase 2B 容器 Prompt 与工具节奏校准 A/B 结果（2026-12-26）

在 `70b2714`（L3 AST 修复）基础上，我们按 §5 落地了 Phase 2B 改动（`bash.ts` 容器模式 120s 超时与移除单命令偏好、`read.ts` 500/2000 分页与中性描述、`pipe.ts` 容器简洁+并行+有界自测 Prompt 及裁剪 `todo_write`/`delegate_explore`/`web_fetch` 暴露面，宿主机 CLI/ACP/WebUI 零行为变化，全仓 187/187 单测全绿），并在冻结核心 5 题 × `k = 3` 上执行 15 场配对复测（`p2b-core5-tau-r1..r3`，0 异常、0 超时）。

### 6.1 Phase 2B vs Phase 2（`b69314e`）15 场量化对比

| 指标 | `tau` Phase 2 (`b69314e`) | **`tau` Phase 2B** | 变化 |
| :--- | :---: | :---: | :---: |
| **4 道真实题通过** | 12/12 (100%) | **11/12 (91.7%)** | -1 场 *(R1 `cancel-async-tasks`)* |
| **5 题全部通过** | 13/15 *(含 1 次 CGW 兜底)* | 11/15 *(CGW 0/3)* | -2 场 |
| **装包异常 / 900s 执行超时** | 0 / 0 | **0 / 0** | 持平（零故障） |
| **KV Cache 异常** *(压缩/失效/膨胀)* | `0 / 0 / 3` | **`0 / 0 / 3`** | **0 回归**（总命中率 93.2%） |
| **首步输入（Prompt+Schema）** | 1,934 tok | **1,492 tok** | **-22.9%**（低于 `pi` 的 1,655） |
| **单轨平均步数** | 29.3 步 | **22.3 步** | **-23.9%** |
| **总 `agent_execution` 耗时** | 2,744.1s | **2,251.8s** | **-17.9%** |
| **端到端总墙钟（`setup + exec`）** | 2,958.5s | **2,491.2s** | **-15.8%**（仅慢 `pi` 196s，快 DSH 2.11×） |
| **总 Input Tokens** | 12.52M | **7.96M** | **-36.4%** |
| **总 Output Tokens（单轨均值）** | 433.3K (28,884) | **394.4K (26,292)** | -9.0% |
| **参考总成本 / 单解题成本** | \$0.7041 / \$0.0542 | **\$0.5251 / \$0.0477** | **-25.4% / -12.0%** |
| **L3 安全拦截 / bash 超时** | 8 次 / 3 次 | **2 次 / 1 次** | **-75% / -67%** |

分题明细上，`password-recovery` 降至 **14.3 步 / 48.2s / \$0.0145**（3/3，5 家中跃居第 2，反超 DSH/`pi`/`codex`）；`custom-memory-heap-crash` 降至 **25.0 步 / 137.8s / \$0.0340**（3/3，步数 -39.0%、成本 -32.7%，已便宜于 `codex`）；`cancel-async-tasks` 降至 **17.0 步 / 153.3s / \$0.0266**（2/3，对齐 DSH 的 17.5 步 / 160.8s）；`write-compressor` 受 R1 探索发散（27 步 / 65K 输出）影响均步为 21.0 步（3/3，R3 为 12 步 / 147s）。

### 6.2 客观门禁复盘与核心启示

1. **坦承未达全部预设激进门禁**：Phase 2B 兑现了扎实的净收益（总输入 -36.4%、总成本 -25.4%、步数 -23.9%、安全误杀与超时大幅下降且 Cache 0 回归），但均步（22.3）与单解题成本（\$0.0477）未触及 `≤ 16 步 / ≤ \$0.030` 的激进目标，且 R1 `cancel-async-tasks` 出现 1 次失分（该场实跑 15 步、编写并运行了 5 组独立测试，非 `pi` 式草率早停，失分点仍为 Python 3.13 `asyncio.Runner` 的 `above_max_concurrent` 竞态边界）。
2. **揭示剩下一步结构摩擦**：轨迹对比显示，模型在 `tau` 中仍习惯用 `write` 单独落盘 `/tmp/t_*.py` 临时测试脚本，下一轮再调 `bash` 执行（每次自测天然多花 1 步），而同侪普遍在单条 `bash` 中用 heredoc 一次写完并运行。
3. **验证“内核 Bug 3× vs 健康区 Prompt ~25%”的工程边际收益律**：Phase 2（修复内核 KV Cache 雪崩与思考链断链）带来 **3.00× 提速与 +20pp 胜率跃升**；进入前缀健康区后，Phase 2B 的 Prompt 与工具节奏微调收窄了约 40% 剩余步数差并降本 25.4%，清晰划出了**避免在 5 题小样本上继续过拟合调 Prompt 的止损线**。后续将把主要工程精力转向扩展评测题面与提升核心工具能力，而非继续微调提示词措辞。
