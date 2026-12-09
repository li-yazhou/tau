# 特性设计：上下文工程深化（Tool Result 裁剪、`/context` 透视与工具提质）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Planned`（`v0.3.0` 核心能力 C） |
| **对应知识层** | L3（工具与检索）+ L4（上下文工程与 Prompt Cache 优化） |
| **涉及包** | `@tau/core`、`@tau/agent`、`@tau/cli` |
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
  - 引入轻量正文抽取依赖（`defuddle` 或 `@mozilla/readability` + `linkedom` + `turndown`），支持在无外部 Fetch API Key 或优先本地抓取时，直接把网页 HTML 清洗为干净 Markdown（仍严格经过现有 `validatePublicHttpUrl` SSRF 守卫与防 Prompt Injection 包装）；
  - 接入现有 `output-store.ts`，超长网页正文自动完整落盘 `.tau/outputs/` 并返回头尾预览，避免截断丢信息。

---

## 3. 实现清单

- [ ] 在 `@tau/core` 实现 `ToolResultPruner` 并在 `TauAgent` 请求组装阶段接入（双水位控制 + Cache 前缀稳定单测）
- [ ] 实现 `inspectContextBudget()` 与 CLI/TUI `/context` 命令
- [ ] 在 `@tau/agent` 接入 `tinyglobby` + `ignore` 升级 `glob` 与纯 Node `grep` 回退引擎
- [ ] 在 `@tau/agent` 升级 `web_fetch` 支持本地 HTML→Markdown 正文清洗并接入 `output-store.ts` 外部化落盘
- [ ] 补齐单元测试（Pruner 边界与不破坏原 JSONL、`.gitignore` 嵌套过滤、本地网页清洗与 SSRF 拦截）
