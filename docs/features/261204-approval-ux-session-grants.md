# 特性设计：审批体验优化与会话级授权（Approval UX & Session Grants）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（安全护栏二期迭代 · 已落地并通过 31 项单测与严格类型检查） |
| **对应知识层** | L3（内核授权记忆）+ L5（只读策略精准度）+ L6（CLI / ACP 审批交互） |
| **预计增量** | ~160 行 |
| **关联文档** | [261204-safety-guardrails.md](./261204-safety-guardrails.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [261204-safety-guardrails-test-report.md](../archive/261204-safety-guardrails-test-report.md) · [审批链路全景](../notes/261206-approval-interception-chain.md) · [261209-security-v2-plan-mode.md](./261209-security-v2-plan-mode.md) · [roadmap.md](../roadmap.md) |

---

## 1. 背景与问题（实机验收复盘）

在 [P0 安全底线](./261204-safety-guardrails.md) 落地后的首次 `pnpm dev` 实机 dogfooding 中，让 Tau 自主分析代码并撰写一份测试报告（[261204-safety-guardrails-test-report.md](../archive/261204-safety-guardrails-test-report.md)），过程中用户需要连续输入 **30+ 次 `y`**。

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

在坚持 **禁止任何真实文件写重定向（`> file` / `>> file` / `<`）、命令替换（`$(...)` / `` `...` ``）、后台符 `&`、逻辑或 `||` 与工作区外路径** 的前提下，结合真实模型（DeepSeek）实机反馈，精准支持以下零写副作用场景：

1. **零副作用 stderr 重定向剥离**：
   - 仅在引号外精准剥离 `2>/dev/null`（含 `2> /dev/null`）、`2>&1`、`1>&2`；任何指向真实文件的重定向（如 `> out.txt`、`2> err.log`、`>/dev/null`）仍严格拦截。
2. **纯只读复合语句（`&&` / `;`）、纯只读管道（`|`）与同目录无操作 `cd`**：
   - 先执行 L3 绝对红线硬禁检查；
   - 按未加引号的 `;` / `&&` 拆分语句，若某段为 `cd <dir>` 且规范化后**严格等于当前 `cwd`**（常见模型冗余前缀），视为无操作放行（`cd` 到其他目录仍拦）；
   - 每条语句按未加引号的单 `|` 拆分，**仅当全部语句的全部管道段均独立通过 L0 严格只读校验**时放行（例如 `cd <cwd> && git status --short 2>/dev/null | head -30; echo "---"; cat package.json 2>/dev/null | head -40`）。
   - 只要任意一段不属于严格只读（如 `| tee out.txt`、`| sh`、`&& pnpm test`、`| xargs wc -l`），整体立刻退回 L2 审批（或命中 L3 硬禁）。
3. **补充零副作用诊断/检索命令**：
   - 纯文本只读过滤器：`sort`、`uniq`、`cut`、`tr`（禁止 `sort -o` 写文件参数！）
   - 系统环境信息：`sw_vers`
   - 工作区只读 `find`：仅当不含 `-delete`、`-exec`、`-execdir`、`-ok`、`-okdir`、`-fprint`、`-fprint0`、`-fprintf`、`-fls` 且路径不逃逸工作区
   - 纯类型检查：`tsc --noEmit` 与 `./node_modules/.bin/tsc --noEmit`（仅限含 `--noEmit` 且无 `--outDir`/`--emitDeclarationOnly` 等写盘参数）
4. **工具提示词源头减噪**：
   - 在 `src/tools/bash.ts` 工具描述中明确告知模型命令已在工作区根目录执行，避免冗余拼接 `cd <cwd> && ...`，同时 `deriveBashGrantKey` 对仅带单个无操作 `cd <same-cwd> &&` + 无害 `2>&1` 的简单命令仍能正确提取会话前缀 `grantKey`。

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

## 5. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **会话授权存储方式：纯内存 vs. 持久化落盘** | 写入 `.tau/grants.json` 跨会话生效 vs. 驻留在单个 `TauAgent` 实例内存 `Set` | **纯内存 `SessionGrantStore`（重启自动清零，不跨会话持久化）** | 会话级授权定位为消除单次任务中的重复确认疲劳，绝不能演变为跨会话永久提权；且各 `TauAgent` 独立持有，多会话场景下授权严格隔离 |
| **高自由度命令是否允许 `[s]` 会话级免密授权** | 所有非复合 `bash` 均生成 `bash:<cmd>` 授权键 vs. 显式排除高自由度网络/Shell/解释器命令 | **实机验收加固（`0e1f6ec`）：排除 `curl`/`wget`/`nc`/`ssh`/`scp`/`rsync`/`sh`/`bash`/`zsh`/`python*`/`perl`/`ruby`/`osascript`/`sudo`/`xargs` 及 `node`/`tsx`/`bun`/`deno` 的 `-e`/`--eval`/`-p`/`--require`/`--import`，强制单次 `[y/N]`** | 实测抓取内网地址被拒后模型改走 `bash` 调 `curl`，若放开 `bash:curl` 会话授权等价于签发任意外网/内网空白支票；复合命令或含不安全控制符时直接省略 `grantKey`，杜绝“批 A 拼 B 搭便车” |
| **L0 只读 `bash` 精准扩容边界** | 仅允许单条简单命令 vs. 支持引号感知的纯只读管道（`|`）、复合语句（`;`/`&&`）、无害 stderr 重定向（`2>/dev/null`/`2>&1`）与同目录 `cd <cwd>` | **分两步精准扩容（`f38a166` → `3c76b2b`），并在 `bash` 工具描述中从源头提醒无需冗余 `cd`** | 真实模型（DeepSeek）在只读调研时高频输出 `cd <cwd> && git status 2>/dev/null \| head`；仅当每一段独立通过 L0 校验且不含真实写盘参数（如 `sort -o`、`find -exec`、`tsc` 无 `--noEmit`）才放行，从根本上把 30+ 次无效弹窗降为仅高信号变更确认 |
| **`ApprovalHandler` 接口演化策略** | 破坏性改为仅返回 `ApprovalOutcome` vs. 联合兼容 `boolean \| ApprovalOutcome` | **采纳联合类型并向后兼容（`true`=`allow_once`、`false`=`deny`），语义直接对齐 ACP `session/request_permission`** | 零成本兼容已有单测与自定义审批器，同时让 CLI `[y/s/N]`、ACP `allow_always` 与后续 Web 控制面共享同一套授权模型 |
| **用户拒绝审批后的模型行为护栏** | 仅返回通用错误 `isError: true` vs. 在 `[APPROVAL DENIED]` 中内嵌明确停手指令 | **在 `agent-loop.ts` 拒绝文本中明确要求停止换命令绕路并先向用户确认（`0e1f6ec`）** | 实测发现模型被拒绝后会自动换等价命令继续试探（如 `web_fetch` → `lsof` → `curl`）；语义级行为指引能显著切断模型自发绕路行为 |

### 落地模块与工程坑点
- **核心模块**（分阶段落地：`f38a166` → `3c76b2b` → `0e1f6ec`；当前 Monorepo 路径）：
  - `@tau/core`：[packages/core/src/security/grants.ts](../../packages/core/src/security/grants.ts)、[packages/core/src/security/policy.ts](../../packages/core/src/security/policy.ts)、[packages/core/src/security/types.ts](../../packages/core/src/security/types.ts)、[packages/core/src/core/agent-loop.ts](../../packages/core/src/core/agent-loop.ts)
  - `@tau/agent`：[packages/agent/src/tools/bash.ts](../../packages/agent/src/tools/bash.ts)
  - `@tau/cli`：[packages/cli/src/surfaces/cli.ts](../../packages/cli/src/surfaces/cli.ts)
- **关键坑点与演进校准**：
  - **`deriveBashGrantKey` 前导 `cd` 剥离边界**：剥离 `cd <same-cwd> && <cmd>` 时必须确认右侧 `<cmd>` 本身不含二次控制符或重定向，否则整条退回无 `grantKey`（仅单次审批）；
  - **L3 不可绕过的结构保证**：`SessionGrantStore` 仅在 `decision.action === "ask"` 分支内查询，L3 `action === "deny"` 在代码控制流上永远不会触达 grant；
  - **后续演进校准**：`v0.3.0` 已在 [261209-security-v2-plan-mode.md](./261209-security-v2-plan-mode.md) 中以纯 WASM `tree-sitter-bash` AST 替代手写引号/管道词法扫描，完整继承本特性确立的 `SessionGrantStore` 与高自由度命令排除规则；
  - **单测锚点**：[packages/agent/tests/security.test.ts](../../packages/agent/tests/security.test.ts)。

---

## 6. 实现清单

- [x] 在 `src/security/types.ts` 扩展 `ApprovalOutcome`（`"allow_once" | "allow_session" | "deny"`）与 `ApprovalRequest.grantKey`
- [x] 实现 `src/security/grants.ts`（`SessionGrantStore`：`has` / `grant` / `list` / `clear`）
- [x] 升级 `src/security/policy.ts`：支持纯只读管道校验、补齐无副作用只读白名单（含 `sort -o` / `find -exec` / `tsc` 写盘参数防护）并生成精确 `grantKey`
- [x] 在 `src/core/agent-loop.ts` 接入 `SessionGrantStore`（确保 L3 永不命中会话授权、Fail-Closed 不回归）
- [x] 更新 `src/surfaces/cli.ts` 支持 `[y/s/N]` 与 `/grants` / `/grants clear`
- [x] 实机反馈增强：支持零副作用 `2>/dev/null` / `2>&1` 剥离、同目录无操作 `cd <cwd>`、纯只读 `;`/`&&` 复合语句校验，并在 `src/tools/bash.ts` 描述中引导模型避免冗余 `cd`
- [x] 扩充 `tests/security.test.ts`（覆盖只读管道与复合只读语句、真实 DeepSeek 实机命令回归、管道夹带写命令拦截、`2>err.log`/`cd /etc`/`sort -o`/`find -delete` 防绕过、`allow_session` 记忆与 L3 不可绕过、授权撤销）
- [x] 全量跑通 `./node_modules/.bin/tsc --noEmit` 与 `./node_modules/.bin/vitest run`
