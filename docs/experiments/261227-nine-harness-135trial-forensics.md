# 实验报告：九家开源 Agent Harness 135 场实证——成本、收敛度与工程路线分化

| 字段 | 内容 |
| :--- | :--- |
| **评测对象（9 家）** | **6 家 Coding Harness**：`opencode-v2`（`2.6.7`）、`deepseek-harness`（`0.3.0-rc.4`）、`codex`（`0.180.0`，`responses`）、`mcode`（`0.9.2`）、`tau`（`0.3.0` P2B，`5521d48`）、`pi`（`1.11.0`）<br>**3 家个人助理 / 多通道 Harness**：`hermes`（`1.1.1`）、`openclaw`（`2026.12.21`）、`nanobot`（`0.5.1`，附 `max_tokens=32768` 对照） |
| **统一变量** | `ollama/deepseek-v4.1-flash:1214`（`https://ollama.com/v1`） · `terminal-bench@2.0` Core 5 × `k = 3` = **135 Trials**（Clean Real-4 共 **108 Trials**） |
| **评测与分析栈** | Harbor `0.30.0` + `atif==2.0.0` + Docker + 零 LLM 离线法医包 [`@tau/forensics`](../../packages/forensics/src/cli.ts) |
| **参考价卡口径** | DeepSeek-V4.1 官方 API 参考价：未命中输入 \$0.28 / 缓存命中输入 \$0.028 / 输出 \$0.42 per 1M tokens（`estimated`，非实付账单） |
| **前序关联** | [261224 DSH vs Tau 基线](./261224-harbor-dsh-vs-tau-forensics.md) · [261225 Phase 2 KV Cache 提速](./261225-tau-phase2-kv-cache-ab.md) · [261226 5 家 75 场源码横评](./261226-five-harness-75trial-forensics.md) · [roadmap.md](../roadmap.md) |

> **核心判断（BLUF）**：在把固定模型的同场实证从 5 家扩展到 **9 家 × 15 场 = 135 Trials**（横跨 Coding CLI 与个人助理两大阵营）后，数据给出 4 条反直觉但可复现的工程结论：
> 1. **决定健康 Harness 账单的不是缓存命中率，而是 `步数 × 单步输出长度`**：Clean Real-4 上缓存命中率最高的两家（`nanobot` 95.22%、`tau` 92.34%）恰是单解题最贵的两家（\$0.0515 / \$0.0367），是 `opencode-v2`（88.21%、\$0.0133）的 **2.8×–3.9×**。
> 2. **个人助理型 Agent 并不弱于 Coding CLI，真正分化的是冷启动与可观测性**：`hermes`（\$0.0207）与 `openclaw`（\$0.0225）双双在 Real-4 拿到 `12/12` 且便宜于 `codex`（\$0.0246），但前者冷装 5.3 分钟且缺单步 usage，后者 ATIF 退化为 2 步摘要；`nanobot` 完赛 3 题 `9/9` 且 `ATIF-v1.8` 最白盒，仅受 `0.5.1` 默认 `max_tokens=8192` 阻塞 `WC`。
> 3. **Code Mode 能压步数，但不自动压低成本**：`mcode 0.9.2` 靠 `run_code` 把 `write-compressor` 压到 7.7 步且冷装仅 52.7s，但每步 JS 编排包装代码把 Real-4 均输出推高到 17,896 tokens（`opencode-v2` 的 1.9×），单解题成本（\$0.0269）反而高于 `hermes` / `openclaw` / `codex`。
> 4. **主榜剔除坏裁判题 `configure-git-webserver`**：27 场跨 9 家轨迹取证证实，该题凡干净实现 **100% 判 0（`0/25`）**，总榜唯一的 `14/15`（Hermes `GW 2/3`）全为未清理遗留 `hello.html` 的 Verifier 假阳性，最守规矩清空目录的 `r3` 反而拿了 0 分。

---

## 1. 什么真正决定成本？——Clean Real-4 主榜与 135 场辛普森悖论

在 5 道冻结题中，`configure-git-webserver` 存在明确的 Verifier 假阳性——9 家共 27 场运行中，所有干净实现 **100% 判 0（`0/25`）**，唯一通过的 2 场（Hermes `r1`/`r2`）均因未清理测试遗留 `hello.html` 误触发 HTTP 200。因此主榜剔除此题，在其余 4 道干净题（`cancel-async-tasks`、`custom-memory-heap-crash`、`password-recovery`、`write-compressor`，每家 `n = 12` 场、合计 **108 Trials**）上用统一口径对比。

<details>
<summary>展开查看：`configure-git-webserver` 27 场 Verifier 假阳性法医取证</summary>

| Hermes 轮次 | Agent 在测试后的清理行为 | `verify.sh` 实际执行链路 | 裁判得分 | 法医判定 |
| :---: | :--- | :--- | :---: | :---: |
| **`r1`** | Step 12 推送 `"hello world" > hello.html` 验证后，**未清理** Web 根目录下的 `hello.html` | 用题面未声明的 `git:password` SSH 登录失败 → **未检查 `expect` 退出码** → `curl` 读到残留 `hello.html` 返回 HTTP 200 | **1.0 (PASS)** | **假阳性** |
| **`r2`** | Step 19 自述重置了 `/git/server`，但**特意留着** `/srv/www/hello.html` 提供 `"hello world"` | 同上：SSH 失败被吞 → `curl` 命中残留文件返回 HTTP 200 | **1.0 (PASS)** | **假阳性** |
| **`r3`** | Step 10 严格遵守规范，测试后**同时清空** `/git/server` 与 Web 根目录 | SSH 失败被吞 → `curl` 返回 HTTP 404 | **0.0 (FAIL)** | **假阴性** |

其余 8 家 24 场全为 `0/24`（前序 [261224](./261224-harbor-dsh-vs-tau-forensics.md) / [261226](./261226-five-harness-75trial-forensics.md) 中 `tau` P1/P2 各 1 次通过同样源于未清理兜底文件）。**教训**：Verifier 若同时依赖未声明契约并吞掉前序命令的非零退出码，会系统性地惩罚守规矩的 Agent、奖励留下脏状态的 Agent。

</details>

### 1.1 Clean Real-4 核心记分卡（按有效通过率 → 单解题参考成本排序）

| Harness | 类别 | 有效通过 (调度) | 均执行 *(有效)* | 均步数 *(有效)* | KV Cache | 均输出 *(有效)* | 单解题成本 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `opencode-v2` (`2.6.7`) | Coding | **12/12** *(12)* | **67.3s** | **10.1** | 88.21% | **9,445** | **\$0.0133** |
| `deepseek-harness` (`0.3.0-rc.4`) | Coding | **11/11*** *(12)* | 91.2s | 11.6 | 87.02% | 12,919 | \$0.0188 |
| `hermes` (`1.1.1`) | 个人助理 | **12/12** *(12)* | 126.6s | 12.2 | 91.86% | 12,589 | \$0.0207 |
| `openclaw` (`2026.12.21`) | 个人助理 | **12/12** *(12)* | 117.2s | 14.8† | 91.85% | 14,539 | \$0.0225 |
| `codex` (`0.180.0`, `responses`) | Coding | **12/12** *(12)* | 97.0s | 13.5 | 91.08% | 16,375 | \$0.0246 |
| `mcode` (`0.9.2`) | Coding | **12/12** *(12)* | 97.6s | 11.3† | 91.57% | 17,896 | \$0.0269 |
| `tau` (`p2b`, `5521d48`) | 自研 Coding | 11/12 *(12)* | 134.0s | 19.3 | 92.34% | 26,288 | \$0.0367 |
| `pi` (`1.11.0`) | Coding | 10/12 *(12)* | 71.6s | 11.9 | 85.92% | 12,266 | \$0.0205 |
| `nanobot` (`0.5.1`) | 个人助理 | 9/12‡ *(12)* | 127.3s | 24.8‡ | **95.22%** | 25,920 | \$0.0515 |

> **统计口径说明（消除跨报告偏差）**：
> - `*` **有效运行分母与单解题成本**：`deepseek-harness` 在 `cancel-async-tasks` 有 1 场因 `npm install` 触发 `ECONNRESET` 从未进入执行；本表统一对“均执行 / 均步数 / 均输出”采用**实际进入执行的有效场次分母**（与 [261226](./261226-five-harness-75trial-forensics.md) 完全对齐），`单解题成本 = Real-4 全部调度场次总参考成本 ÷ 通过场次`。
> - `†` **步数来源对齐**：其余 7 家步数取自 ATIF `trajectory.json` 的 agent 轮次；`openclaw` 因 SQLite 迁移致 ATIF 折叠为 2 步摘要，此处取其原生 `openclaw.txt` 中的 `meta.agentMeta.assistantTurns`；`mcode` 不产出 ATIF，此处取 `mcode.jsonl` 的单次推理步计数（`turn.completed` 外层仅 1 轮，内层推理步均值 11.3 / 13.3）。
> - `‡` **异常截断说明**：`nanobot 0.5.1` 在 `CA / HC / PR` 完赛 3 题为 **9/9（100%，完赛均步 31.4 步）**，仅 `WC` 3 场均在第 5 步撞发行版硬编码 `max_tokens=8192` 异常中止（拉低了 12 场均步至 24.8）；单变量补测 `--ak max_tokens=32768` 为 `1/1 PASS`。

### 1.2 九家格局：从“缓存健康”走向“步数 × 输出”竞争

```mermaid
flowchart LR
  subgraph G1["甜点区：高通过 × 低成本（< USD 0.021）"]
    OC2["opencode-v2\n12/12 | 10.1步 | USD 0.0133"]
    DSH["deepseek-harness\n11/11* | 11.6步 | USD 0.0188"]
    HER["hermes 1.1.1\n12/12 | 12.2步 | USD 0.0207"]
  end

  subgraph G2["稳健满分但输出偏重（USD 0.022–0.027）"]
    OCL["openclaw\n12/12 | 14.8步 | USD 0.0225"]
    CDX["codex (responses)\n12/12 | 13.5步 | USD 0.0246"]
    MCD["mcode (Code Mode)\n12/12 | 11.3步 | USD 0.0269"]
  end

  subgraph G3["边界权衡：早停 vs 碎步高缓存"]
    PI["pi 1.11.0\n10/12 | 11.9步 | 早停风险"]
    TAU["tau p2b\n11/12 | 19.3步 | Cache 92.3%"]
    NB["nanobot 0.5.1\n9/12 | 24.8步 | Cache 95.2%"]
  end

  G1 ~~~ G2 ~~~ G3

  classDef sweet fill:#dcfce7,stroke:#16a34a,stroke-width:1.5px,color:#14532d
  classDef steady fill:#e0f2fe,stroke:#0284c7,stroke-width:1.5px,color:#0c4a6e
  classDef warn fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f
  classDef heavy fill:#f3e8ff,stroke:#9333ea,stroke-width:1.5px,color:#581c87

  class OC2,DSH,HER sweet
  class OCL,CDX,MCD steady
  class PI warn
  class TAU,NB heavy
```

在 [261226](./261226-five-harness-75trial-forensics.md) 的 75 场里，我们首次观察到“健康 Harness 里的辛普森悖论”。扩到 135 场后，这个规律不仅继续成立，而且把成本公式的**第二项**也逼了出来：

- **KV Cache 只是前置卫生条件，不是降本终点**：全部 9 家的 KV Cache 命中率都落在健康的 `85.9%–95.2%` 区间，但命中率最高的两家（`nanobot` 95.22%、`tau` 92.34%）恰恰最贵——步数越多，长尾上下文把旧前缀反复重读，命中率被自然推高，但账单同步膨胀。
- **真正的一阶杠杆是 `步数 × 单步输出长度`**：把 `mcode`（11.3 步、17,896 输出、\$0.0269）和 `hermes`（12.2 步、12,589 输出、\$0.0207）并排看最清楚——`mcode` 步数更少，但输出 Token 多出 42%（\$0.42/M，是缓存读价的 15×），最终反而更贵。

<details>
<summary>展开查看：All-5 全 15 场原始总表（含 configure-git-webserver，合计 135 Trials）</summary>

| Harness | All 5 有效通过 | `pass^3` (R4/A5) | 异常 | 均装包 | 均执行 *(有效)* | 均步数 *(有效)* | KV Cache | 15 场总成本 | \$/解题 (A5) | 逐题 `[CA/HC/PR/WC/GW]` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `hermes (1.1.1)` | **14/15*** | 4/4 (4/5) | 0 | 320.1s | 130.0s | 12.5 | 92.32% | \$0.3013 | \$0.0215 | `3/3/3/3/2*` |
| `opencode-v2 (2.6.7)` | 12/14 | 4/4 (4/5) | 1 | 251.7s | **70.6s** | **10.6** | 89.24% | **\$0.2031** | **\$0.0169** | `3/3/3/3/0` |
| `openclaw (2026.12.21)` | 12/15 | 4/4 (4/5) | 0 | 222.6s | 128.6s | 15.2 | 91.92% | \$0.3587 | \$0.0299 | `3/3/3/3/0` |
| `codex (0.180.0)` | 12/15 | 4/4 (4/5) | 0 | 201.6s | 113.5s | 15.0 | 92.02% | \$0.4071 | \$0.0339 | `3/3/3/3/0` |
| `mcode (0.9.2)` | 12/15 | 4/4 (4/5) | 0 | 52.7s | 121.5s | 13.3 | 92.73% | \$0.4657 | \$0.0388 | `3/3/3/3/0` |
| `deepseek-harness` | 11/14 | 3/4 (3/5) | 1 | 257.4s | 98.9s | 11.8 | 87.94% | \$0.2613 | \$0.0238 | `2/3/3/3/0` |
| `tau (p2b)` | 11/15 | 3/4 (3/5) | 0 | **16.0s** | 150.1s | 22.3 | 93.19% | \$0.5251 | \$0.0477 | `2/3/3/3/0` |
| `pi (1.11.0)` | 10/15 | 3/4 (3/5) | 0 | 68.5s | 84.5s | 12.9 | 87.35% | \$0.2809 | \$0.0281 | `1/3/3/3/0` |
| `nanobot (0.5.1)` | 9/15 | 3/4 (3/5) | 3† | 65.6s | 133.6s | 25.7 | **95.27%** | \$0.5406 | \$0.0601 | `3/3/3/0†/0` |

*注：`opencode-v2` 的 1 次异常为 `GW` 装包超时（`AgentSetupTimeoutError`），`deepseek-harness` 的 1 次异常为 `CA` 装包期 `npm ECONNRESET`；均执行与均步数均以实际执行场次（14 场）为分母。*

</details>

---

## 2. 个人助理型 Agent 能打硬核终端任务吗？——Hermes / OpenClaw / Nanobot 三极分化

一个常见假设是：多通道个人助理带着沉重的系统提示、记忆和插件壳子，跑容器级工程题必然又慢又贵。实测打破了这个刻板印象——**`hermes`（\$0.0207）和 `openclaw`（\$0.0225）双双在 Real-4 交出 `12/12`，单解题成本甚至低于专职 Coding CLI `codex`（\$0.0246）**。

真正把三家撕开的不是“能不能解”，而是 **冷启动代价、长程排错收敛度、白盒可观测性** 三个工程取舍：

### 2.1 三家个人助理 6 维工程剖面

| 维度 | Hermes Agent (`1.1.1`) | OpenClaw (`2026.12.21`) | Nanobot (`0.5.1`) |
| :--- | :--- | :--- | :--- |
| **部署栈与冷装均值** | Python + Node TUI · **320.1s**（最慢） | Node 24 + 内置插件面 · 222.6s | 纯 Python 轻量包 · **65.6s**（快 3.4×–4.9×） |
| **Real-4 通过与稳定度** | **12/12**（`pass^3 = 4/4`，0 异常） | **12/12**（`pass^3 = 4/4`，0 异常） | 9/12（`CA/HC/PR` **9/9**；`WC` 受 8192 截断，32768 补测 1/1 过） |
| **收敛效率（Real-4）** | **12.2 步** / 126.6s / **\$0.0207** | 14.8 步 / 117.2s / \$0.0225 | 24.8 步 *(完赛 3 题 31.4 步)* / 127.3s / \$0.0515 |
| **首轮上下文负载** | 中等（无多余记忆注入） | 最重（~13.1K 首轮 + 18 核心 / 47 延迟工具） | 轻中（极简循环 + 工具集） |
| **ATIF 法医可观测性** | `ATIF-v1.2` 分步消息完整，但**缺单步 usage** | **2 步摘要信封**（SQLite 迁移致单步黑盒） | **原生逐轮 `ATIF-v1.8`**（含单步 usage / 思考链），白盒最佳 |
| **最突出短板** | 容器冷装极重；`WC` r2 现 489.4s 长尾 | 过程轨迹黑盒，无法定位单步缓存失效 | 发行版默认 `max_tokens=8192` 偏小；复杂排错步数发散 |

### 2.2 三家逐题横向矩阵（通过 · 均执行 · 均步数 · 单场参考成本）

| 题目 | `hermes (1.1.1)` | `openclaw (2026.12.21)` | `nanobot (0.5.1)` |
| :--- | :--- | :--- | :--- |
| `cancel-async-tasks` | **3/3** · **77.7s** · **8.0 步** · **\$0.0138** | **3/3** · 113.1s · 10.3 步 · \$0.0201 | **3/3** · 137.1s · 22.7 步 · \$0.0343 |
| `custom-memory-heap-crash` | **3/3** · **86.9s** · **13.3 步** · **\$0.0153** | **3/3** · 129.0s · 18.3 步 · \$0.0238 | **3/3** · 195.1s · **51.0 步** · \$0.0788 |
| `password-recovery` | **3/3** · 100.3s · **13.3 步** · **\$0.0227** | **3/3** · 111.8s · 21.3 步 · \$0.0260 | **3/3** · **52.4s** · 20.7 步 · \$0.0263 |
| `write-compressor` | **3/3** · 241.5s · 14.3 步 · \$0.0309 | **3/3** · **115.0s** · **9.0 步** · **\$0.0201** | 0/3 *(8192 截断)* · 124.8s · 5.0 步 · \$0.0152 |
| `configure-git-webserver` | 2/3* *(假阳性)* · 143.4s · 13.3 步 · \$0.0178 | 0/3 · 174.0s · 17.0 步 · \$0.0296 | 0/3 · 158.4s · 29.3 步 · \$0.0257 |

三组数据背后的机制非常清晰：
1. **为什么 ~13.1K 首轮提示的 OpenClaw 单解题成本反而比 1.5K 提示的 Tau 便宜 39%？** 因为首轮重提示只付一次冷预填（`13.1K × $0.28/M ≈ $0.0037`），之后全走 1/10 价格的 KV Cache 读；真正拉开差距的是它在 `write-compressor`（9.0 步 / \$0.0201）与 `heap-crash`（18.3 步 / \$0.0238）上具备 `apply_patch` 与收敛良好的工具调度，没有把任务拆成碎步。
2. **为什么 Nanobot 缓存命中率全场第一却最贵？** 看 `custom-memory-heap-crash` 这一行就够了——Hermes 13.3 步（\$0.0153）、OpenClaw 18.3 步（\$0.0238），而 Nanobot 跑了 **51.0 步（\$0.0788）**。单道题的碎步排查就把整组账单拉飞，再次印证步数收敛优先级远高于把命中率从 91% 刷到 95%。
3. **生态里的“可观测性断层”**：在多框架同场采集轨迹的过程中，只有通过原生 Hook 接管单步事件的 `nanobot` 和 `tau` 能导出完整逐轮 ATIF usage；`hermes` 仅保留会话级 token 总计（无单步 usage），`openclaw` 迁移 SQLite 后直接退化为 2 步汇总，`mcode` 走自有 `mcode.jsonl`。对需要做单步 KV Cache 失效定位的团队来说，**黑盒轨迹比多花 10 秒装包更致命**。

---

## 3. Coding 阵营六家分化：极简、克制、Code Mode 与碎步的边界

6 家专职 Coding Harness 并非铁板一块，它们在「Prompt 约束力度 × 工具形态 × 步数节奏」上划出了四条截然不同的工程路线。

### 3.1 常规原生工具五家核心画像（`opencode-v2` / `deepseek-harness` / `codex` / `pi` / `tau`）

这 5 家均采用常规的“模型直接调用原生 shell/文件工具”循环，但最终单解题成本相差近 3 倍（\$0.0133 → \$0.0367），逐行源码与轨迹归因详见 [261226 五家 75 场深度拆解](./261226-five-harness-75trial-forensics.md)，此处提炼核心差异：

| Harness | 工程路线定位 | Real-4 核心表现 | 关键机制与边界 |
| :--- | :--- | :--- | :--- |
| **`opencode-v2`** | 克制高密度基座 | **12/12** · 10.1 步 · **\$0.0133** | 16 行高密度系统提示（显式要求并行独立工具 + 保持简洁）+ 默认关 `todowrite` + 统一 50 KiB 输出落盘且不中途改写前缀，稳居效率与成本第 1 |
| **`deepseek-harness`** | 高并发稳健甜点 | **11/11*** · 11.6 步 · \$0.0188 | 全场最高多工具并发步占比（30.9%）+ `apply_patch` 批量编辑，进入执行的 Real-4 题 100% 全过（唯一缺失为 `CA` 装包期 `npm ECONNRESET`） |
| **`codex`** *(responses)* | 重提示稳健中档 | **12/12** · 13.5 步 · \$0.0246 | 0 异常稳定满分，但 8.2K 首轮提示与偏高单步输出（1,181 tok/步）抬高账单；另实测暴露离线场景下未关闭内置 `web_search` 会引发 Responses API 多遍计费伪影 |
| **`pi`** | 极简下界标尺 | 10/12 · 11.9 步 · \$0.0205 | 首步最轻（1,655 tok）、端到端墙钟最快，但极简 Prompt 零自测引导导致在需主动构造并发/信号竞态测试的 `cancel-async-tasks` 上 2/3 早停（4–9 步收工） |
| **`tau` (`p2b`)** | 白盒极速冷部署 | 11/12 · 19.3 步 · \$0.0367 | 经 Phase 2 修复缓存雪崩（提速 3.00×）与 Phase 2B 校准容器工具面（降本 25.4%）后前缀零回归、冷装最快（Real-4 均 18.6s / All-5 均 16.0s），但单 hunk `edit` 与习惯先落盘临时脚本再执行仍带来偏碎步数 |

把这 5 家并排对照，可以得到一条非常清晰的**设计边界**：**极简 Prompt（`pi`）标定了安全下界，克制并行 + 明确边界自测（`opencode-v2` / `deepseek-harness`）落入甜点区，而工具粒度偏细（`tau`）或单步输出偏重（`codex`）都会把账单推高 1.8×–2.8×。**

### 3.2 新范式对照：写脚本批量调工具一定更省钱吗？（`mcode 0.9.2` Code Mode）

MiniMax Code（`mcode 0.9.2`）在 6 家 Coding Harness 中走了另一条路：**默认启用 Code Mode（Programmatic Tool Calling）**——模型在 `run_code` 里写一小段 JavaScript，用 `await tools.bash(...)` 在单轮推理内串行/并行组合多次命令。

| 任务 | 通过 | 均装包 | 均执行 | 均推理步 | 均工具调用 | KV Cache | 均输出 Tok | 单场成本 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `cancel-async-tasks` | **3/3** | 51.5s | 124.3s | 11.0 | 25.0 | 90.54% | 26,695 | \$0.0305 |
| `custom-memory-heap-crash` | **3/3** | 56.4s | 102.9s | 14.7 | 35.7 | 93.49% | 11,475 | \$0.0278 |
| `password-recovery` | **3/3** | 53.5s | 65.3s | 12.0 | 27.3 | 90.89% | 12,091 | \$0.0259 |
| `write-compressor` | **3/3** | 61.5s | 97.6s | **7.7** | 19.0 | 90.39% | 21,325 | **\$0.0236** |
| `configure-git-webserver` | 0/3 | 40.7s | 217.3s | 21.3 | **60.0** | 94.84% | 28,996 | \$0.0475 *(占总账 30.6%)* |

放在 6 家 Coding Harness 同一坐标系下看，Code Mode 的**双刃剑**格外鲜明：
- **赢在“单轮高密度动作”与极速外部部署**：`mcode` 在每轮推理里平均打包 **2.3–2.8 次**底层工具调用，把长代码生成题 `write-compressor` 压到并列全场最少的 **7.7 步**（与 `deepseek-harness` 持平，均执行 97.6s），叠加 52.7s 的外部最快冷装，Real-4 端到端墙钟（153.3s）在外部 CLI 中仅次于 `pi`（143.2s），全 9 家中排第 3（仅慢于 `pi` 与 `tau p2b` 的 152.6s）。
- **输在“编排代码输出税”与不可解题试错放大**：把简单命令也包进 JS 编排脚本，叠加思考链，使 `mcode` 的 Real-4 均输出升至 **17,896 tokens**（几乎是 `opencode-v2` 9,445 的 1.9×）——步数比 `hermes` / `openclaw` / `codex` 都少，单解题成本（\$0.0269）却高于三者；更明显的是，在坏题 `GW` 上每场飙到 **60.0 次工具调用**，单这一道题就吞掉它 15 场总成本的 **30.6%**。

---

## 4. 工程启示、局限性边界与 `tau` 止损决策

### 4.1 三条可迁移的 Harness 工程判断

1. **先治缓存病，再压 `步数 × 单步输出`**：前缀不稳时（如 Phase 1 `tau`）修内核能拿 **3× 级杠杆**；进入前缀健康区后，继续追 95% 命中率毫无意义，真正该优化的是**单轮有效信息密度**（少走无意义探索步）与**输出克制度**（避免过度包装和冗长复验）。
2. **工具面不是越小越好，也不是越花哨越好**：`pi` 极简提示零自测护栏导致 `CA` 2/3 早停；`mcode` 用 JS 包装一切抬高输出成本；`opencode-v2`、`deepseek-harness` 与 `hermes` 落在“有明确收敛/验证边界 + 常规原生工具”的甜点区。
3. **区分“无预烤冷装开销”与“生产态执行开销”**：本实验默认在空容器内在线安装 Agent，因此预编译单文件直传的 `tau`（16.0s）和轻量化 `mcode`（52.7s）/ `nanobot`（65.6s）在设施墙钟上大幅领先在线克隆编译的 `hermes`（320.1s）和 `npm` 安装系（202–257s）。但必须客观指出：**在预烤镜像（`--skip-install`）的生产或批量评测场景下，冷装包差距会基本归零**，届时纯执行效率与成本成为主导因素。

### 4.2 局限性边界（Threats to Validity）

- **单模型切片**：135 场全部冻结在 `deepseek-v4.1-flash:1214`，不同推理风格模型（如非思考模型、Claude/GPT 系列）在 Code Mode 或极简 Prompt 上的敏感度可能不同。
- **有效题量已触及天花板**：剔除 `GW` 后仅余 4 道真实题，已有 6 家在有效运行上达到 100%（其中 5 家 `12/12`、`deepseek-harness` `11/11`），无法继续区分头部 Harness 的真实能力上限。
- **跨协议与价卡换算**：`codex` 走 `openai_responses`，其余 8 家走 `openai_chat_completions`；全部成本按统一参考价卡估算，反映 Token 经济性而非 Ollama Cloud 实付账单。
- **单次配置版本快照**：所有结论严格绑定各自锁定版本（例如 `nanobot 0.5.1` 的 `max_tokens=8192` 已在其上游 `main` 修复）。

### 4.3 对 `tau` 下一阶段的止损与聚焦

- **明确止损**：不再在 Core 4 上继续增加第 10 家 Harness，也不再基于这 4 题微调 `tau` 的 Prompt 措辞。
- **守住两项差异化优势**：继续保持 4.3 MB 单文件零重型安装器的基础设施友好度，并把原生逐轮 ATIF v2.0 + 零依赖离线法医包 [`@tau/forensics`](../../packages/forensics/) 打磨成可跨多框架复用的通用诊断引擎。
- **转向真战场**：下一步在剔除坏题后的 **12–20 题高区分度 Terminal-Bench 切片**上建立基准与留出集，重点验证结构化多 hunk / 批量编辑工具对压缩 `tau` 长程排错步数的真实收益，并以此支撑 [roadmap.md](../roadmap.md) 第三批受控策略演进实验。

---

## 附录：评测流程、版本锁定与复现命令

### 评测流程与版本锁定

本次 135 场实证遵循统一的三步流程：**① 冻结变量**（统一模型 `ollama/deepseek-v4.1-flash:1214`、统一题集 `terminal-bench@2.0` Core 5、统一重复度 `k = 3` 与容器执行并发 `n = 2`）→ **② 隔离跑批**（每家每轮在全新 Docker 容器内独立执行，采集 `result.json`、原生日志与 ATIF 轨迹）→ **③ 统一归因**（剔除坏裁判题 `GW` 计算 Clean Real-4，按实际执行场次为分母汇总耗时/步数/输出，并统一按 DeepSeek-V4.1 官方参考价卡核算成本）。

| Harness | 类别 | 锁定版本 | 线缆协议 | 轨迹 / 步数采集口径 |
| :--- | :---: | :---: | :---: | :--- |
| `opencode-v2` | Coding | `2.6.7` | `openai_chat_completions` | ATIF 逐轮 agent step |
| `deepseek-harness` | Coding | `0.3.0-rc.4` | `openai_chat_completions` | ATIF 逐轮 agent step |
| `codex` | Coding | `0.180.0` | `openai_responses` | ATIF 逐轮 agent step |
| `mcode` | Coding | `0.9.2` | `openai_chat_completions` | `mcode.jsonl` 内层推理步 + `stream-json` v1 用量 |
| `tau` | 自研 Coding | `0.3.0` (`5521d48`) | `openai_chat_completions` | 原生 ATIF v2.0 逐轮 agent step |
| `pi` | Coding | `1.11.0` | `openai_chat_completions` | ATIF 逐轮 agent step |
| `hermes` | 个人助理 | `1.1.1` | `openai_chat_completions` | `ATIF-v1.2` 分步消息 + 会话顶层 token/cache 总计 |
| `openclaw` | 个人助理 | `2026.12.21` | `openai_chat_completions` | `openclaw.txt` `meta.agentMeta.assistantTurns` 与汇总用量 |
| `nanobot` | 个人助理 | `0.5.1` | `openai_chat_completions` | 原生 `ATIF-v1.8` 逐轮 agent step 与单步用量 |

<details>
<summary>展开查看：新增 4 家 Harness（hermes / openclaw / nanobot / mcode）复现命令模板</summary>

```bash
TASKS="-i cancel-async-tasks -i custom-memory-heap-crash -i password-recovery -i write-compressor -i configure-git-webserver"
COMMON="-p /path/to/datasets/terminal-bench $TASKS -m ollama/deepseek-v4.1-flash:1214 --base-url https://ollama.com/v1 --api-key-name OLLAMA_API_KEY --api-format openai_chat_completions --atif-version 1,2 --atif-allow-major-conversion --env-file .env -n 2 --jobs-dir /path/to/harbor-jobs"

# 1. hermes (1.1.1)
for r in 1 2 3; do
  harbor run $COMMON -a hermes --agent-setup-timeout-multiplier 2.0 --job-name "p2a-core5-hermes-r${r}"
done

# 2. openclaw (2026.12.21)
for r in 1 2 3; do
  harbor run $COMMON -a openclaw --ak version=2026.12.21 --agent-setup-timeout-multiplier 2.0 --job-name "p2a-core5-openclaw-r${r}"
done

# 3. nanobot (0.5.1；另可用 --ak max_tokens=32768 做 WC 单变量补测)
for r in 1 2 3; do
  harbor run $COMMON -a nanobot --ak version=0.5.1 --job-name "p2a-core5-nanobot-r${r}"
done

# 4. mcode (0.9.2)
for r in 1 2 3; do
  harbor run $COMMON -a mcode --ak version=0.9.2 --job-name "p2a-core5-mcode-r${r}"
done
```

其余 5 家（`opencode-v2` / `deepseek-harness` / `codex` / `pi` / `tau`）复现命令见 [261226-five-harness-75trial-forensics.md](./261226-five-harness-75trial-forensics.md)。

</details>
