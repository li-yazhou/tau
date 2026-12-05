# 特性设计：只读检索、输出外部化、韧性护栏与子 Agent 并发

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L2（模型重试）+ L3（编排并发与熔断）+ L4（输出外部化） |
| **预计增量** | ~520 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) |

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

## 5. 实现清单

- [x] 实现 `src/tools/output-store.ts`、`src/tools/glob.ts`、`src/tools/grep.ts`（标记 `readOnly: true`，自动过滤 `.git`/`node_modules`/敏感凭据并接入安全策略），并在 `bash.ts` / `executor.ts` 接入超长输出外部化（`.tau/outputs/`）
- [x] 实现 `src/ai/retry.ts`（`RetryingProvider` 包装器，支持 429/5xx/网络抖动指数退避 + jitter、拒绝 mid-stream 重复重试与 `AbortSignal` 即时取消）
- [x] 实现 `src/core/doom-loop.ts`（`DoomLoopDetector` 参数规范化指纹与警告/熔断阈值），并在 `src/core/agent-loop.ts` 接入只读并发批次调度（写屏障 + 严格 `tool_result` 保序）与 Doom-Loop 熔断（`turn_end(reason: "doom_loop")`）
- [x] 实现 `src/tools/subagent.ts`（`delegate_explore` 隔离上下文、纵深过滤非只读/递归工具、级联 `AbortSignal` 与实时进度透出）
- [x] 在 CLI / Server / ACP Surface 全量接入 `RetryingProvider` 及 `glob` / `grep` / `delegate_explore` 工具
- [x] 编写单元测试 `tests/resilience-subagent.test.ts`（8 组测试覆盖 `glob`/`grep` 双引擎、输出落盘、重试退避与 Abort、Doom-Loop、并发保序与父子级联 Abort；全库 63/63 全绿）
