# 特性设计：上下文工程深化（Tool Result 裁剪、`/context` 透视与工具提质）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Done`（`v0.3.0` 核心能力 C） |
| **对应知识层** | L3（工具与检索）+ L4（上下文工程与 Prompt Cache 优化） |
| **涉及包** | `@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/web` |
| **关联文档** | [roadmap.md](../roadmap.md) · [261204-retrieval-resilience-subagent.md](./261204-retrieval-resilience-subagent.md) · [261205-web-search-tools.md](./261205-web-search-tools.md) |

---

## 1. 背景与目标

在长会话编码任务中，上下文膨胀的最大元凶往往不是对话文本，而是早期轮次残留的大段 `read` / `grep` / `bash` / `web_fetch` 工具输出。目前 Tau 只有在触发整段 Compaction 阈值时才做 LLM 摘要，存在 3 个提升空间：
1. **缺少轻量化前置瘦身**：早期已消费的大块 `tool_result` 长期滞留上下文，推高延迟与成本；
2. **上下文构成黑盒**：用户看不到 System Prompt、Tools Schema、Skills 索引、历史对话各自占了多少 Token，也难以定位 Prompt Cache 失效原因；
3. **文件检索与网页抓取仍有提质空间**：`glob` 未完整解析嵌套 `.gitignore`；`web_fetch` 强依赖外部搜索厂商的 Fetch API 且未接入 `.tau/outputs/` 外部化落盘。

---

## 2. 核心设计

### 2.1 Prompt-Cache 友好的 Tool Result Pruner（`packages/core/src/session/pruner.ts`）
- 借鉴现代 Harness（如 `deepseek-harness` 的 `tool-result-pruner`）的两级上下文治理：**先轻量 Pruning，再整段 Compaction**；
- **裁剪规则**：
  - 保留最近 $N$ 轮（默认最近 2 轮）的完整 `tool_result`，保证当前推理上下文零损失；
  - 对更早轮次中超过字节阈值（如 `> 4 KB`）的 `tool_result`，将原始内容自动外部化落盘至 `.tau/outputs/`（若尚未落盘），在送往 LLM 的投影消息中替换为紧凑占位摘要（保留工具名、前 200 字符预览与落盘路径供按需 `read`）；
  - **严格保护 Prompt Cache**：裁剪采用**确定性批次边界**（只在总上下文跨过软水位如 60% 时触发一次并锚定裁剪边界），避免每轮都微调前缀导致 KV Cache 逐轮失效；原始 JSONL 历史保持无损。

### 2.2 `/context` 预算拆解与 Cache 诊断
- 在 `@tau/core` 新增 `inspectContextBudget()`：分项统计 `systemPrompt`、`projectMemory`、`skillsIndex`、`toolDefinitions`、`conversationText`、`toolResults` 各自估算 Token 数、占模型上下文窗口百分比，以及最近几轮 `SessionTracer` 的 `cacheHitRate` 变化趋势；
- 在 CLI / TUI 提供 `/context` 命令，在 WebUI 观测抽屉中以紧凑条形图展示。

### 2.3 工具提质（`.gitignore` 精准检索 + 本地网页正文清洗）
- **`glob` / `grep` 升级**：引入 `tinyglobby` + `ignore` 完整遵循仓库 `.gitignore` 规则（同时保留对 `.tau/` 运行时产物与敏感文件的默认屏蔽）；
- **`web_fetch` 升级**：
  - 引入 `@mozilla/readability` + `linkedom` + `turndown`（纯 JS/ESM、零原生编译），支持在无外部 Fetch API Key 或默认 `local-first`（`TAU_WEB_FETCH_MODE=auto|local|provider|none`）模式下直接将网页 HTML 清洗为干净 Markdown，遇反爬/403 等失败且配了外部 `WebSearchProvider` 时自动回退；
  - 本机直连 SSRF 纵深加固（`validatePublicHttpUrlWithDns`）：强制 `dns.lookup(..., { all: true })` 拒绝解析到内网/回环 IP、`redirect: "manual"` 逐跳复检（最多 5 跳）、5 MB 流式响应体上限防 OOM，且 SSRF 拦截（`WebFetchSsrfError`）严禁回退外部 provider；
  - 接入现有 `output-store.ts`，超长网页正文自动完整落盘 `.tau/outputs/` 并返回头尾预览，随后统一包裹在防 Prompt Injection 边界内，避免截断丢信息。

---

## 3. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **`ToolResultPruner` 策略与分层边界** | 方案 A：在 `@tau/core` 定义抽象 `ToolResultExternalizer` 回调（由 `@tau/agent` 注入落盘 `.tau/outputs/`）+ 软水位确定性锚点；方案 B：纯内存头尾截断（不落盘） | **采纳方案 A（可逆外部化 + 双水位）** | 既严守 `@tau/core` 不反向依赖 `@tau/agent` 的分层红线，又保证被裁剪的 4–32 KB 输出仍可通过落盘路径无损 `read`；`SessionCompactor.shouldCompact()` 改为基于裁剪后的投影 Token 判断，真正形成“先 Prune 后 Compact”两级治理 |
| **`web_fetch` 抓取路由模式** | `provider-first`（有 Key 优先外部 API）vs. `local-first`（`auto`，可通过 `TAU_WEB_FETCH_MODE` 覆写） | **采纳 `local-first`，并将 `web_fetch` 与外部搜索 Key 解耦独立注册** | 零 Key 即可开箱抓取网页、零配额消耗；遇 403/反爬且配了外部 Provider 时自动回退，但 **SSRF 拦截（`WebFetchSsrfError`）严禁回退外部 Provider**，防止把外部 API 当 SSRF 跳板 |
| **本地 HTML→Markdown 清洗栈** | `@mozilla/readability` + `linkedom` + `turndown` vs. `defuddle` + `linkedom` | **采纳 `@mozilla/readability` + `linkedom` + `turndown`** | 全纯 JS/ESM、零原生编译依赖、在 Node 24 上稳定成熟 |
| **嵌套 `.gitignore` 解析** | 仅靠 `tinyglobby` vs. `tinyglobby` + `ignore` 逐级目录过滤栈 | **采纳 `tinyglobby` + `ignore` 共享 `GitIgnoreFilter`** | `tinyglobby` 单用无法递归解析嵌套子目录 `.gitignore` 与 `!negation` 反选；共享过滤栈同时覆盖 `glob` 与纯 Node `grep` 回退路径，并叠加 `.git/info/exclude` 与 `.tau` 默认屏蔽 |
| **`/context` 上下文窗口元信息与展示范围** | 硬编码 128K + 仅 CLI 输出 vs. Profile 可配 `contextWindow` + CLI/Server/WebUI 三端贯通 | **三端贯通（Step 1 `57286a0` → Step 2 `4515e79`）** | `modelProfileSchema` 新增可选 `contextWindow`（默认 `128_000`），`composeSystemPromptWithSections` 提供精确分项统计，WebUI `TraceDrawer` 同步直观展示占比条与近期 Cache 趋势 |

### 落地模块与工程坑点
- **核心模块**：
  - `@tau/core`：[packages/core/src/session/pruner.ts](../../packages/core/src/session/pruner.ts)、[packages/core/src/session/context-budget.ts](../../packages/core/src/session/context-budget.ts)、[packages/core/src/session/memory.ts](../../packages/core/src/session/memory.ts)、[packages/core/src/security/url-guard.ts](../../packages/core/src/security/url-guard.ts)
  - `@tau/agent`：[packages/agent/src/tools/gitignore.ts](../../packages/agent/src/tools/gitignore.ts)、[packages/agent/src/tools/glob.ts](../../packages/agent/src/tools/glob.ts)、[packages/agent/src/tools/grep.ts](../../packages/agent/src/tools/grep.ts)、[packages/agent/src/tools/local-web-fetch.ts](../../packages/agent/src/tools/local-web-fetch.ts)、[packages/agent/src/tools/web-search.ts](../../packages/agent/src/tools/web-search.ts)
- **关键坑点**：
  - `ToolResultPruner` 必须在 `checkout()` 与 `compactNow()` 后调用 `reset()` 清空裁剪锚点，且切分预览必须按 Unicode code point 处理（防止截断中文或代理对产生乱码）；已有 `.tau/outputs/` 路径复用不重复写盘；
  - macOS `/var` → `/private/var` 符号链接会导致 `.gitignore` 相对路径错位，`GitIgnoreFilter` 需统一基于 `realpath` 计算；
  - `web_fetch` 必须同时覆盖 `dns.lookup(..., { all: true })` 防 DNS Rebinding、`redirect: "manual"` 逐跳复检（最多 5 跳）与 5 MB 流式读取上限防 OOM；
  - 单测锚点：`packages/core/tests/pruner-context.test.ts`、`packages/agent/tests/resilience-subagent.test.ts`、`packages/agent/tests/web-search.test.ts`。

---

## 4. 实现清单

- [x] 在 `@tau/core` 实现 `ToolResultPruner`（确定性锚点 + Unicode code point 安全切片 + 抽象 `ToolResultExternalizer` 回调 + 已有 `.tau/outputs/` 路径复用）并在 `TauAgent` 请求组装阶段接入（先 Prune 后 Compact 双水位控制 + `checkout`/`compactNow` 自动重置）
- [x] 实现 `composeSystemPromptWithSections` / `inspectContextBudget()` / `modelProfileSchema.contextWindow` 与 CLI `/context`、控制面 `GET /sessions/:id/context`、WebUI `TraceDrawer` 堆叠占比条及近期 Cache 趋势
- [x] 在 `@tau/agent` 接入 `tinyglobby` + `ignore`（目录级 `GitIgnoreFilter`，支持嵌套 `.gitignore`、`!negation`、`.git/info/exclude` 与 macOS realpath 统一）升级 `glob` 与纯 Node `grep` 回退引擎
- [x] 在 `@tau/agent` 升级 `web_fetch` 支持本地 Readability/Markdown 正文清洗、DNS/重定向 SSRF 加固、`local-first` 自动回退外部 provider 与 `output-store.ts` 外部化落盘，并在无搜索 Key 时仍独立注册 `web_fetch`
- [x] 补齐单元测试（Pruner 锚点与无损 JSONL、`/context` 分项与 HTTP 端点、`.gitignore` 嵌套反选过滤、本地 HTML→Markdown 清洗、DNS/3xx 重定向 SSRF 拦截与 5 MB 流式上限）
