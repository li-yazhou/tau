# Tau 审批与拦截链路全景：`src/security/` ↔ `src/core/agent-loop.ts`

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-06 |
| **基线版本** | `v0.2.0`（`d775e2e`） |
| **核对方式** | 逐文件 `read` + `grep` 行号校验，`tsc --noEmit` exit 0，`vitest run` 75/75 通过 |
| **文档性质** | 专题参考（非特性设计文档），服务于改动安全链路时**不踩回归** |

> 本文回答一个具体问题：一次 LLM 的 `tool_use` 从进入 Agent Loop 到变成 `tool_result` 回灌模型，中间到底经过哪几道闸门、每道闸门在哪个文件哪一行、失败时各自吐什么文本。行号基于 `v0.2.0`，改动后请同步本节。

---

## 1. 三条不变式（改动前先记住）

1. **单点决策**：非批量路径上，安全策略在一次工具调用中**只被求值一次**（`agent-loop.ts:476-481`）。不存在"工具内部再评一次"的隐式二次裁决。
2. **Fail-Closed**：审批器缺失、审批器抛异常、信号已 abort，三种情况一律视为拒绝，且在文本上明确标注 `(Fail-Closed: ...)`。默认配置（不注入任何 `onApproval`）下 L1/L2 全部不可执行。
3. **L3 不可绕过**：会话授权（grant）只在 `decision.action === "ask"` 分支内被查询（`:492-494`），`action === "deny"` 分支直接产出结果，**代码结构上**就不存在 grant 介入的路径。这不是约定，是控制流事实。

---

## 2. 依赖注入：三个注入点与默认值

`agent-loop.ts:86-91`：

| 字段 | 行号 | 未注入时的默认值 | 后果 |
| :--- | :-: | :--- | :--- |
| `securityPolicy` | 86 | `new DefaultSecurityPolicy()` | **永远存在**，每次调用必然被求值，无法"跳过策略" |
| `sessionGrants` | 87 | `new SessionGrantStore()`（每 Agent 独立） | 授权不跨 Agent 泄漏，永不落盘 |
| `approvalHandler` | 89-90 | `undefined` | **缺失即 L1/L2 全拒**（Fail-Closed 的物理落点） |

`getSessionGrants()`（`:94`）把 grant store 以 `SessionGrantReaderWriter` 只读式暴露给 Surface，供 `/grants` 查看与撤销。

各 Surface 的注入实况：

| Surface | 位置 | 注入内容 |
| :--- | :--- | :--- |
| CLI | `cli.ts:264` | `requestCliApproval`（`cli.ts:218`，含 raw mode 挂起/恢复 `:219`） |
| ACP | `acp.ts:467` → `:908` `security: { onApproval }` | `requestClientPermission`（`acp.ts:548`，映射 `session/request_permission`） |
| Headless HTTP/SSE | `server.ts:859` | `createApprovalHandler()`（`approval-coordinator.ts:75`，异步挂起/恢复） |
| 子 Agent | `tools/subagent.ts:80` | **什么都不注入** |

最后一行是设计要点：只读子 Agent 在结构上就**没有**审批能力，即便被诱导也无法执行 L1/L2 动作，不需要额外守卫。

---

## 3. 主链路调用图

```
LLM stream ──► assistantMessage.content
                    │  filter type === "tool_use"            :315-318
                    ▼
            while (i < toolUses.length)                    :370
                    │
        ┌───────────┴────────────────────────────────┐
        │ pre-flight: abort? / steer drained?        │ :377-414
        │   → synthesize tool_result(isError:true)   │ 协议自洽：不留孤儿 tool_use
        │     "Skipped due to user abort/steering"   │
        └───────────┬────────────────────────────────┘
                    ▼
        isConcurrentReadOnlyEligible(tu)                :339-353
          tool.readOnly === true
            AND evaluate(...).action === "allow"        :346-352
                    │
        ┌───────────┴────────────┐
     batch ≥ 2              batch < 2  (或混合)
        │                        │
        ▼                        ▼
 tool_start ×N  :429-436   tool_start    :465-470
 runReadOnlyBatchConcurrently :438  ──────────┐
        │  (glob / grep / read 并发)           │
        │                                      ▼
        │                    evaluate() ─────────────────┐ :476
        │                          │                      │
        │        ┌─────────────────┼──────────────────┐   │
        │     "deny"            "ask"              "allow"│
        │        │                 │                    │
        │        │                 ▼                    │
        │        │      request.grantKey?               │
        │        │        ├── yes & grants.has(key) ────┼──► approved
        │        │        ├── no approvalHandler ──────┼──► DENY (fail-closed)
        │        │        │      :496-498              │
        │        │        └── else onApproval(req,sig) │
        │        │               :501                  │
        │        │               ├── throw ────────────┼──► DENY (fail-closed :509-514)
        │        │               ├── "deny"/aborted ──┼──► DENY
        │        │               ├── "allow_once" ────┼──► allowed
        │        │               └── "allow_session" ─┼──► allowed + grants.grant(key) :506-507
        │        ▼                                      │
        │   result = {`[SECURITY BLOCKED] ${reason}`,  │
        │             isError:true}        :484-487    │
        │                 │                            ▼
        │                 │              ext.runBeforeToolCall  :524-529
        │                 │                   ├── "block" → isError:true :531-535
        │                 │                   └── unknown tool → isError:true :536-540
        │                 │                            ▼
        │                 │              runToolWithProgress → executeToolSafely :542 / :635
        │                 │                            │  zod safeParse 失败 → isError:true (tool.ts:143-152)
        │                 │                            │  execute 抛出      → isError:true (tool.ts:156-163)
        │                 │                            ▼
        │                 │              tool.execute() ──► executor（沙箱）──► spawn
        └─────────────────┴────────────► result
                    ▼
        ext.runAfterToolResult                          :550-555
                    ▼
        tool_end (name, result, durationMs)             :566-571
        observeDoomLoop(name, input, isError)           :572
                    ▼
        toolResultBlocks.push({ type:"tool_result", toolUseId, content, isError })
                    ▼
        appendMessage({ role:"user", content: toolResultBlocks })   → 下一轮 LLM
```

### 3.1 一个易忽略的顺序细节

`tool_start`（`:465-470`）在 `evaluate()`（`:476`）**之前** yield。因此 Surface 一定能看到"模型试图调用某工具"这个事实，即便它随后被 L3 硬拒。这对可观测性很重要：`/stats` 与 `.tau/traces.jsonl` 里被拦截的调用不会凭空消失。

### 3.2 批量路径的策略语义

`runReadOnlyBatchConcurrently`（`:672`）内部**不再求值策略**，只重跑 `extensions.runBeforeToolCall`（`:705-710`）。之所以安全，是因为进入批次的准入条件已经断言过 `evaluate(...).action === "allow"`（`:352`）。换句话说：**批量的安全性由准入谓词承担，而非由批内重检承担**。若将来放宽 `isConcurrentReadOnlyEligible`，必须同步补批内求值。

---

## 4. 拒绝时 `tool_result` 的四种文本形态

| 触发 | 行号 | 内容前缀 | 是否内嵌行为指引 |
| :--- | :-: | :--- | :--- |
| L3 硬拒 | 485 | `[SECURITY BLOCKED] <reason>` | 无（不可恢复） |
| 无审批器 | 498 | `[SECURITY BLOCKED] <reason> (Fail-Closed: no approval handler configured).` | 无 |
| 审批器抛错 | 511 | `[SECURITY BLOCKED] Approval handler failed (Fail-Closed): <msg>` | 无 |
| 用户拒绝 | 505 | `[APPROVAL DENIED] <summary>: user denied approval.` | **有**：`Stop and ask the user how to proceed instead of trying alternative commands or workarounds for the same goal.` |
| 用户中断 / Steering | 384 / 408 | `Skipped due to user abort` / `Skipped due to user steering` | 无 |

第 4 行那句"不要换等价命令绕路"是**行为层护栏**，专门对付 `rm` 被拒后改用 `find -delete` 这类等价变形。它把"拒绝"与"换个写法再来"在语义上切断，比单纯返回 `isError: true` 有效得多。

注意前四种与后一种的区分：abort/steer 的 skip 是流程性跳过（用户主动叫停），不是安全裁决，因此不叫 `DENIED`。

---

## 5. 会话授权的收窄策略（`policy.ts`）

grant 是唯一能实现"隐式放行"的通道，因此被刻意收窄。`policy.ts` 中 `grantKey` 的产出点：

| grantKey | 行号 | 说明 |
| :--- | :-: | :--- |
| `workspace:write` | 811, 841 | write / edit |
| `bash:<cmd>` | 862 → `deriveBashGrantKey` | 见下 |
| `tool:web_search` | 888 | |
| `tool:web_fetch` | 913 | |
| `tool:<name>` | 930 | 其余非只读自定义工具 |

`deriveBashGrantKey`（`policy.ts:693`）的关键收敛：

- `stripHarmlessFdRedirections`（`:699`）先剥掉 `2>&1` 之类无害重定向再归一化。
- 允许剥离单个前导 `cd <same-cwd> && <simple-command>`（`:702-708`），且**必须校验 `stmts[0]` 与 `stmts[1]` 之间的分隔符没被藏在 `stmts[1]` 里的不安全控制符后面**（注释 `:705`）。
- 含不安全 shell 控制符（`hasUnsafeShellControl`, `:710`）或分词失败 ⇒ 返回 `undefined`。
- 返回 `undefined` 时，`policy.ts:871` 用条件展开 `...(grantKey ? { grantKey } : {})` **整个省略** `grantKey` 字段。

推论：**复合命令 / 带重定向的命令永远拿不到 grantKey ⇒ 永远只能 `allow_once`**。不存在"A 命令批过一次，A 拼 B 也自动放行"的口子。同理，`web_search` 曾因高自由度被禁 `[s]` 会话授权（见 `261205-v0.2.0-feature-verification.md` 特性 1 记录）。

`SessionGrantStore`（`grants.ts:8`）是纯内存 `Set`，无持久化、无落盘、跨进程即失效。这是刻意的：会话授权不应成为跨会话的持久提权。

---

## 6. 沙箱：意图闸门 vs 物理闸门

策略决定**意图**，执行器负责**物理边界**。`tools/executor.ts`：

| 组件 | 行号 | 作用 |
| :--- | :-: | :--- |
| `createDefaultCommandExecutor` | 483 | 依 `TAU_SANDBOX` / `TAU_SANDBOX_ALLOW_NETWORK` 选择实现 |
| `SeatbeltExecutor` | 287 | `sandbox-exec -p <profile> /bin/bash -c <cmd>` |
| `buildSeatbeltProfile` | 93 | macOS Seatbelt profile，写权限锁死 `cwd` + `/tmp` |
| `LocalExecutor` | 275 | 无沙箱裸跑（`mode: "none"`） |
| `DockerExecutor` | — | `mode: "docker"` |

三层纵深：

1. **策略层**（`policy.ts`）：意图闸门。Fail-Closed，仅人工明确同意可越过。
2. **路径层**（`path-guard.ts`，经 `src/tools/path-guard.ts` 6 行 re-export 对外）：`realpath` 防符号链接逃逸 + 环境文件 / 私钥保护。
3. **内核层**（Seatbelt / Docker）：即便某条 `bash` 被批准，也无法写到工作区之外。

任一层被误配，其余两层仍然成立——这正是"纵深"的意义：`TAU_SANDBOX=none` 不是安全灾难，只是把最后一层拿掉了。

---

## 7. 校验基线

```
./node_modules/.bin/tsc --noEmit     → exit 0
./node_modules/.bin/vitest run       → 75/75 passed（15 files）
  tests/security.test.ts             → 14 passed
  tests/resilience-subagent.test.ts  → 9 passed
```

文件规模（`wc -l`，用于判断改动面）：`policy.ts` 934、`agent-loop.ts` 774、`executor.ts` 514、`path-guard.ts` 123、`backup.ts` 99、`url-guard.ts` 96、`types.ts` 71、`grants.ts` 37、`index.ts` 29。

---

## 8. 已知待办与潜在加固点

1. **`read.ts` 未接 `externalizeLargeOutput`**：`read.ts:51` 仍走 32KB 硬截断，而 `grep.ts` 已接入输出外部化（落盘 `.tau/outputs/`）。统一后对大文件阅读更友好。
2. **引号字面量 `rm` 误报**：`rm` 检测对引号内的字面量（如 `grep "rm -rf"`）存在误判风险，属可接受但可优化项。
3. **bash 重定向备份快照**：`bash` 经 `>` 覆写文件时不走 `backupBeforeWrite`（仅 `write.ts:18` / `edit.ts:44` 接入），因此 shell 重定向覆写无自动快照。这是当前快照机制的明确盲区。
4. **`erasableSyntaxOnly: true`**：尚未在 `tsconfig` 启用，启用可避免依赖需要转译的 TS 语法。
5. **批量准入谓词与批内重检的耦合**：见 §3.2，若放宽 `isConcurrentReadOnlyEligible` 需同步补批内 `evaluate()`。

---

## 9. 附：工作区同步说明

核对期间工作区存在未提交改动：`src/tools/glob.ts`、`src/tools/grep.ts`、`tests/resilience-subagent.test.ts` 新增 `TAU_RUNTIME_IGNORED_DIRS`（`glob.ts:19`）与 `isTauRuntimeArtifact`（`glob.ts:33-44`），将 `.tau/backups`、`.tau/outputs`、`.tau/sessions`、`.tau/acp-sessions` 以及 `.tau/*.jsonl` 排除出默认检索范围，并在检索根本身位于这些目录内时通过 `includeTauRuntime` 反向允许。

该改动与本安全链路正交，但存在一处有益交互：`.tau/backups` 存放的是写前快照，排除它降低了模型读到过期或含敏感内容副本的概率；`glob.ts:204-207` 同时按文件粒度过滤受保护路径。上述改动存在时 `tsc` 与 75/75 测试均通过。
