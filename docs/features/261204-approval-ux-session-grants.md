# 特性设计：审批体验优化与会话级授权（Approval UX & Session Grants）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Accepted`（安全护栏迭代 · 紧随 P0 安全底线推进，并为 ACP 权限选项对齐接口） |
| **对应知识层** | L3（内核授权记忆）+ L5（只读策略精准度）+ L6（CLI / ACP 审批交互） |
| **预计增量** | ~160 行 |
| **关联文档** | [261204-safety-guardrails.md](./261204-safety-guardrails.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [261204-safety-guardrails-test-report.md](../archive/261204-safety-guardrails-test-report.md) · [roadmap.md](../roadmap.md) |

---

## 1. 背景与问题（实机验收复盘）

在 [P0 安全底线](./261204-safety-guardrails.md) 落地后的首次 `pnpm dev` 实机 dogfooding 中，让 `tau` 自主分析代码并撰写一份测试报告（[261204-safety-guardrails-test-report.md](../archive/261204-safety-guardrails-test-report.md)），过程中用户需要连续输入 **30+ 次 `y`**。

过高频的重复确认会引发**审批疲劳（Approval Fatigue）**——用户形成肌肉记忆盲敲 `y`，反而削弱对真正高危操作的警觉。复盘触发原因集中在两点：

1. **缺少“本会话记住授权（Allow for session）”**：同一文件连续 `edit` 或连续运行同类只读/测试命令，每次都只能 `[y/N]` 逐次放行。
2. **L0 只读 `bash` 判定对无害只读管道与常见诊断命令过严**：如 `cat a.ts | wc -l`、`grep ... | sort`、`find src -type f`、`sw_vers`、`./node_modules/.bin/tsc --noEmit` 均因包含 `|` 或未在极简白名单内而被打入 L2 审批。

---

## 2. 不可妥协的安全不变量

本特性只优化交互信噪比，**不放宽任何一条安全红线**：

- **L3 绝对红线永久硬禁**：任何物理删除（`rm` / `unlink` / `rmdir` / `git clean` / `find -delete` / 脚本删文件等）、破坏性 Git 操作、敏感凭据（`.env*` / `~/.ssh` / 私钥）与内部保护路径（`.git/` / `.tau/backups/`）**永远不可被任何会话授权放行**。
- **写前自动快照不变**：即使开启本会话 `write`/`edit` 放行，覆写已有文件前仍 100% 强制备份至 `.tau/backups/`。
- **OS 级物理边界不变**：macOS Seatbelt（`sandbox-exec`）与 Fail-Closed（无审批器即拒绝）机制保持不变。

---

## 3. 核心设计

### 3.1 结构化审批结果与会话级授权（`SessionGrantStore`）

扩展 `src/security/types.ts` 中的审批返回值，天然兼容即将落地的 **ACP `session/request_permission`**（`allow_once` / `allow_always` / `reject_once`）：

```typescript
export type ApprovalOutcome = "allow_once" | "allow_session" | "deny";

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal: AbortSignal
) => Promise<boolean | ApprovalOutcome> | boolean | ApprovalOutcome;
```

- **向后兼容**：`true` 等价于 `"allow_once"`，`false` 等价于 `"deny"`。
- **作用域推导（`grantKey`）**：
  - `write` / `edit`（L1）：`grantKey = "workspace:write"`——用户选择 `s`（`allow_session`）后，本会话内工作区普通文件的 `write`/`edit` 免重复弹窗（仍受 PathGuard、受保护路径硬禁与写前备份保护）。
  - `bash`（L2）：按规范化的稳定命令前缀生成 `grantKey`（例如 `bash:pnpm test`、`bash:./node_modules/.bin/vitest`、`bash:npx tsc`）；仅对**不含复合写链接（`;`/`&&`/`||`/`>`/`$(`）或完全同前缀**的命令命中记忆，防止通过拼接命令搭便车绕过。
  - 自定义非只读工具：`grantKey = "tool:<toolName>"`。
- **会话级生命周期**：授权记录仅驻留在当前 `TauAgent` 实例内存中（重启进程自动清零，不落盘永久放权）；CLI 提供 `/grants` 查看当前已授予的会话权限、`/grants clear` 一键撤销。

### 3.2 L0 严格只读 `bash` 精准扩容

在坚持 **禁止任何重定向（`>`/`>>`/`<`）、命令替换（`$(...)`/`` `...` ``）、分号/逻辑链（`;`/`&&`/`||`）与工作区外路径** 的前提下，精准支持两类零写副作用场景：

1. **纯只读管道（Read-only Pipeline）**：
   - 允许按未转义/未加引号的 `|` 拆分为多个子命令，**仅当每一段子命令都独立通过 L0 严格只读校验**时放行（例如 `git log --oneline -n 20 | wc -l`、`ls src | sort`、`grep -n foo src/index.ts | head -n 10`）。
   - 只要管道中任意一段不属于严格只读（如 `| sh`、`| tee out.txt`、`| xargs ...`），整体立刻退回 L2 审批（或命中 L3 硬禁）。
2. **补充零副作用诊断/检索命令**：
   - 纯文本只读过滤器：`sort`、`uniq`、`cut`、`tr`（禁止 `sort -o` 写文件参数！）
   - 系统环境信息：`sw_vers`
   - 工作区只读 `find`：仅当不含 `-delete`、`-exec`、`-execdir`、`-ok`、`-okdir`、`-fprint`、`-fprint0`、`-fprintf`、`-fls` 且路径不逃逸工作区
   - 纯类型检查：`tsc --noEmit` 与 `./node_modules/.bin/tsc --noEmit`（仅限含 `--noEmit` 且无 `--outDir`/`--emitDeclarationOnly` 等写盘参数）

### 3.3 CLI 交互升级（`[y/s/N]`）

- 审批提示升级为：
  ```text
  [WRITE APPROVAL] edit (auto-backup enabled) docs/roadmap.md
    ...
    Allow? [y] once / [s] session (<grantKey>) / [N] deny:
  ```
- 复用已验证的 `suspendRawMode()` / `restoreRawMode()`，不破坏 `Ctrl+C` 行为。

---

## 4. 新增与改动模块

```plaintext
src/
├── security/
│   ├── types.ts             # 新增 ApprovalOutcome、ApprovalRequest.grantKey
│   ├── grants.ts            # SessionGrantStore：内存会话级授权记忆与撤销
│   └── policy.ts            # 纯只读管道校验 + 无害诊断命令白名单 + grantKey 推导
├── core/
│   └── agent-loop.ts        # 接入 SessionGrantStore（L3 硬禁优先，仅对 L1/L2 查/写会话授权）
└── surfaces/
    └── cli.ts               # 升级 [y/s/N] 交互与 /grants、/grants clear 命令
```

---

## 5. 实现清单

- [ ] 在 `src/security/types.ts` 扩展 `ApprovalOutcome`（`"allow_once" | "allow_session" | "deny"`）与 `ApprovalRequest.grantKey`
- [ ] 实现 `src/security/grants.ts`（`SessionGrantStore`：`has` / `grant` / `list` / `clear`）
- [ ] 升级 `src/security/policy.ts`：支持纯只读管道校验、补齐无副作用只读白名单（含 `sort -o` / `find -exec` / `tsc` 写盘参数防护）并生成精确 `grantKey`
- [ ] 在 `src/core/agent-loop.ts` 接入 `SessionGrantStore`（确保 L3 永不命中会话授权、Fail-Closed 不回归）
- [ ] 更新 `src/surfaces/cli.ts` 支持 `[y/s/N]` 与 `/grants` / `/grants clear`
- [ ] 扩充 `tests/security.test.ts`（覆盖只读管道放行、管道夹带写命令拦截、`sort -o`/`find -delete` 防绕过、`allow_session` 记忆与 L3 不可绕过、授权撤销）
- [ ] 全量跑通 `./node_modules/.bin/tsc --noEmit` 与 `./node_modules/.bin/vitest run`
