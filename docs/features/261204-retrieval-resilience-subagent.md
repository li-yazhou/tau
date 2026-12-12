# 特性设计：只读检索、输出外部化、韧性护栏与子 Agent 并发

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L2（模型重试）+ L3（编排并发与熔断）+ L4（输出外部化） |
| **预计增量** | ~520 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [v0.2.0 实机验收](../notes/261205-v0.2.0-feature-verification.md) · [审批链路全景](../notes/261206-approval-interception-chain.md) · [261209-context-engineering-v2.md](./261209-context-engineering-v2.md) |

---

## 1. 目标

同时补齐“检索效率、上下文防爆、循环韧性与多 Agent 编排”四大核心生产能力：

1. 新增纯只读 `glob` / `grep` 检索工具，告别用 `bash` 找代码；
2. 工具超长输出（> 32KB）不再粗暴丢弃，而是外部化落盘至 `.tau/outputs/<id>.txt` 并返回预览 + 路径供按需 `read`；
3. 为模型请求补齐 **429/5xx 指数退避重试**，为 Agent Loop 补齐 **Doom-Loop 重复失败熔断检测**；
4. 引入 **只读工具并发批次调度** 与 **隔离上下文子 Agent 委派（`delegate_explore`）**。

---

## 2. 改动与新增模块

```plaintext
src/
├── ai/
│   └── retry.ts             # RetryingProvider 装饰器：429/5xx/网络抖动指数退避（感知 AbortSignal）
├── core/
│   ├── tool.ts              # AgentTool 新增可选 readonly readOnly?: boolean
│   ├── doom-loop.ts         # 连续 N 次相同 tool+args 失败/空转检测与纠偏提示
│   └── agent-loop.ts        # 接入只读并发批次（写屏障保序）+ Doom-Loop 熔断
└── tools/
    ├── output-store.ts      # 超长工具输出外部化落盘 .tau/outputs/<id>.txt
    ├── glob.ts              # 工作区文件通配符检索（readOnly: true，自动忽略 .git/node_modules）
    ├── grep.ts              # 代码正则/关键字检索（readOnly: true，优先调用 rg，无 rg 时回退纯 Node）
    └── subagent.ts          # delegate_explore 工具：派生隔离上下文的只读子 TauAgent
```

---

## 3. 核心接口设计

```typescript
// src/ai/retry.ts
export interface RetryPolicy {
  maxRetries?: number;       // 默认 3
  baseDelayMs?: number;      // 默认 500ms（指数退避 + jitter）
  maxDelayMs?: number;       // 默认 8000ms
}

// src/tools/subagent.ts
export interface SubagentToolOptions {
  provider: LLMProvider;
  model: string;
  /** 仅注入只读工具（read / glob / grep），严禁包含 subagent 自身以防递归爆炸 */
  readonlyTools: AgentTool[];
  defaultMaxTurns?: number;
}
```

---

## 4. 关键工程细节

- **写屏障与结果保序**：单轮返回 `[grep A, read B, edit C, read D]` 时，拆分为 `[grep A, read B]`（`Promise.all` 并发）→ `[edit C]`（串行）→ `[read D]`，所有 `tool_result` 严格按原 `tool_use` 顺序组装。
- **全链路级联取消**：`RetryingProvider` 的退避等待 timer 与 `delegate_explore` 的子 `TauAgent` 均严格监听并透传 `AbortSignal`，按 `Ctrl+C` 或外部取消请求毫秒级中止。
- **超长输出外部化**：`read` / `grep` / `bash` 输出超过阈值时写入 `.tau/outputs/<ts>-<id>.txt`，向模型返回头部/尾部预览及相对路径，模型需要时可直接 `read` 任意行段。
- **Doom-Loop 熔断**：记录最近工具调用指纹 `(toolName, canonicalArgs, isError)`；连续 3 次相同失败调用时注入系统纠偏提示，若仍继续重复则终止循环避免空烧 Token。

---

## 5. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **`grep` 检索引擎选型** | 强依赖外部 `rg` 二进制 vs. 仅手写 Node 扫描 vs. 优先 `rg`、缺失自动回退纯 Node | **采纳 `rg` 优先 + 纯 Node 自动回退双引擎（保持一致排序与安全过滤）** | 本机/部分 CI 环境未安装 `rg`（实测纯 Node 扫完仓库仅 `18–19ms`），双引擎保证零外部环境门槛且大仓库有 `rg` 时自动提速 |
| **超长工具输出处理** | 超过 32KB 直接截断丢弃 vs. 落盘 `.tau/outputs/<ts>-<tool>-<id>.txt` 并返回头尾预览与路径 | **采纳 `.tau/outputs/` 外部化落盘，同时将 `executor.ts` 捕获上限提至 4MB** | 避免大段日志或检索结果既撑爆上下文又在截断后永久丢失信息；模型可按需用 `read(offset, limit)` 精读任意行段 |
| **LLM 重试放置层级与流式边界** | 直接塞进 `OpenAIProvider` / `agent-loop.ts` vs. 独立的 `RetryingProvider` 装饰器 | **采纳 `RetryingProvider` 装饰器（429/5xx/网络抖动指数退避 + jitter，严禁 mid-stream 吐字后重试）** | 与具体厂商适配器解耦（后续 `PiAiProvider` 零改动复用）；一旦流已开始吐出增量文本则绝不重试，避免输出重复拼接，同时严格监听 `AbortSignal` 毫秒级取消退避等待 |
| **只读工具并发批次的安全边界** | 全工具并行 vs. 全部串行 vs. 相邻且 `tool.readOnly === true && evaluate().action === "allow"` 并发 + 写操作串行屏障 | **采纳只读并发批次 + 写屏障 + 严格保持原 `tool_use` 结果顺序** | 显著缩短调研阶段的连续 `glob`/`grep`/`read` 延迟，同时保证读写顺序确定性；批量安全性由准入谓词 `isConcurrentReadOnlyEligible` 保障（不放宽准入条件则批内无需二次审批） |
| **`DoomLoopDetector` 判重方式** | 原始 JSON 字符串比较 + 单一硬截断 vs. 递归排序键名规范化指纹 + 双级阈值（错误 3 警 / 5 熔断；空转 5 警 / 7 熔断） | **采纳键序规范化指纹 + 先警告纠偏、再熔断退出（`turn_end(reason: "doom_loop")`）** | 实测模型重试同一错误调用时常微调参数键顺序；先给模型一次明确换策略机会，仍执迷再熔断止损 Token |
| **`delegate_explore` 子 Agent 安全隔离** | 共享父 Agent 工具与审批器 vs. 启动前强制剥离非只读/递归工具且不注入 `onApproval` | **采纳结构性只读子 Agent（默认上限 8 轮 / 最大 15 轮，级联父级 `AbortSignal`）** | 子 Agent 在结构上无审批回调（Fail-Closed）且剥离 `bash` 与自身递归调用，既防止递归爆炸又把冗长探索日志隔离在子上下文之外 |

### 落地模块与工程坑点
- **核心模块**（初版 `f83bb64` → 实机加固 `36a897f`；当前 Monorepo 路径）：
  - `@tau/ai`：[packages/ai/src/retry.ts](../../packages/ai/src/retry.ts)
  - `@tau/core`：[packages/core/src/core/doom-loop.ts](../../packages/core/src/core/doom-loop.ts)、[packages/core/src/core/agent-loop.ts](../../packages/core/src/core/agent-loop.ts)
  - `@tau/agent`：[packages/agent/src/tools/output-store.ts](../../packages/agent/src/tools/output-store.ts)、[packages/agent/src/tools/glob.ts](../../packages/agent/src/tools/glob.ts)、[packages/agent/src/tools/grep.ts](../../packages/agent/src/tools/grep.ts)、[packages/agent/src/tools/read.ts](../../packages/agent/src/tools/read.ts)、[packages/agent/src/tools/subagent.ts](../../packages/agent/src/tools/subagent.ts)
- **关键坑点与演进校准**：
  - **`.tau/` 运行时产物污染全仓库检索**（`36a897f`，见 [v0.2.0 实机验收 §4.2](../notes/261205-v0.2.0-feature-verification.md)）：初版仅排除 `.tau/backups`，导致 `.tau/session.jsonl`（可达 MB 级）与 `.tau/outputs/` 在 ASCII 排序中先于 `src/` 吃满 `maxMatches=100`；新增 `isTauRuntimeArtifact()` 默认跳过运行时目录与 `.jsonl` 日志，同时保留 `.tau/skills/`、`.tau/extensions/`、`.tau/memory.md`、`.tau/mcp.json` 可见，且显式指定 `path` 指向 `.tau/outputs/...` 时反向放行；
  - **`read` 超长单行击穿 32KB 护栏**（`36a897f`）：minified JS / 单行 JSON 第 1 行即可达数百 KB，原逻辑仅在 `formatted.length > 0` 时截断；补齐 `MAX_LINE_CHARS = 8,192` 单行截断保护；
  - **并发批次准入与批内重检耦合**（见 [审批链路全景 §3.2](../notes/261206-approval-interception-chain.md)）：`runReadOnlyBatchConcurrently` 依赖准入谓词已确认 `evaluate().action === "allow"`，后续若放宽准入必须同步补批内策略求值；
  - **后续演进校准**：`v0.3.0` 在 [261209-context-engineering-v2.md](./261209-context-engineering-v2.md) 中升级 `glob`/`grep` 支持 `tinyglobby` + 嵌套 `.gitignore`，并将 `output-store.ts` 复用于 `ToolResultPruner` 与 `web_fetch`；在 [261209-multi-model-multimodal.md](./261209-multi-model-multimodal.md) 中为 `delegate_explore` 接入 `explore` 轻量模型路由；在 [261209-extensions-evals-benchmark.md](./261209-extensions-evals-benchmark.md) 中为 `RetryingProvider` 接入结构化 `TauError` 分类；
  - **单测锚点**：[packages/agent/tests/resilience-subagent.test.ts](../../packages/agent/tests/resilience-subagent.test.ts)。

---

## 6. 实现清单

- [x] 实现 `src/tools/output-store.ts`、`src/tools/glob.ts`、`src/tools/grep.ts`（标记 `readOnly: true`，自动过滤 `.git`/`node_modules`/敏感凭据并接入安全策略），并在 `bash.ts` / `executor.ts` 接入超长输出外部化（`.tau/outputs/`）
- [x] 实现 `src/ai/retry.ts`（`RetryingProvider` 包装器，支持 429/5xx/网络抖动指数退避 + jitter、拒绝 mid-stream 重复重试与 `AbortSignal` 即时取消）
- [x] 实现 `src/core/doom-loop.ts`（`DoomLoopDetector` 参数规范化指纹与警告/熔断阈值），并在 `src/core/agent-loop.ts` 接入只读并发批次调度（写屏障 + 严格 `tool_result` 保序）与 Doom-Loop 熔断（`turn_end(reason: "doom_loop")`）
- [x] 实现 `src/tools/subagent.ts`（`delegate_explore` 隔离上下文、纵深过滤非只读/递归工具、级联 `AbortSignal` 与实时进度透出）
- [x] 在 CLI / Server / ACP Surface 全量接入 `RetryingProvider` 及 `glob` / `grep` / `delegate_explore` 工具
- [x] 编写单元测试 `tests/resilience-subagent.test.ts`（8 组测试覆盖 `glob`/`grep` 双引擎、输出落盘、重试退避与 Abort、Doom-Loop、并发保序与父子级联 Abort；全库 63/63 全绿）
