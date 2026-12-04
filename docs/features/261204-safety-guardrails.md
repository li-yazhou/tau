# 特性设计：安全底线与纵深防御（Safety Guardrails）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（P0 生命线 · 已完整落地并通过 29 项单元测试与严格类型检查） |
| **对应知识层** | L3（内核级强制拦截）+ L5（路径守卫、策略引擎、写前备份与 Seatbelt 沙箱） |
| **预计增量** | ~420 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [测试报告](../archive/261204-safety-guardrails-test-report.md) · [261204-approval-ux-session-grants.md](./261204-approval-ux-session-grants.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [261204-control-plane-sandbox.md](./261204-control-plane-sandbox.md) |

---

## 1. 背景与安全红线

在将 `tau` 接入 Paseo 并投入真实代码库与个人资料目录日常使用之前，必须先建立**不可妥协的安全底线**：`tau` 绝不能在未经用户明确授权的情况下随意修改或删除文件，防止因模型幻觉、命令拼接或脚本副作用导致用户永久丢失未提交的宝贵资料。

### 1.1 当前基线（`v0.1.0`）存在的 4 个高危缺口

1. **`write` / `edit` 无审批无备份**：`src/extensions/builtin/approval.ts` 仅拦截 `bash`，文件写入与编辑工具可直接静默覆写或清空已有文件。
2. **`bash` 弱黑名单且无目录物理边界**：仅拦截 7 条正则（如 `rm -rf`），普通 `rm`、`mv`、重定向覆写（`> file`）、`git clean`、`python/node` 脚本删文件均被直接放行，且可越界操作工作区之外的任意用户目录。
3. **路径守卫缺少符号链接与敏感文件防护**：`src/tools/path-guard.ts` 仅做词法 `path.resolve`，未做 `realpath` 校验，未保护 `.git/`、`.env` 等关键路径。
4. **安全策略未强制下沉（Fail-Open）**：审批依赖各 Surface 手动挂载扩展（如 `server.ts` 当前未挂载），任何新 Surface 漏配回调都会导致裸奔。

### 1.2 已拍板的安全红线决策

1. **文件修改（`write` / `edit`）最严默认**：工作区内任何新建或修改操作默认都必须先经人工审批（展示路径、操作类型与变更摘要），**且**覆盖任何已存在文件前强制自动备份到 `.tau/backups/`。
2. **文件删除绝对红线（Hard Deny）**：`tau` 永远不允许直接执行任何文件物理删除（`rm`、`unlink`、`rmdir`、`git clean`、`find -delete`、`shred` 等全部硬拒绝，不提供审批放行）；删除操作必须由用户本人执行（后续如确有清理需求，仅考虑受审批的软删除移入 `.tau/trash/`）。
3. **OS 级写边界物理锁死（并入 macOS Seatbelt）**：将 `CommandExecutor` 与 macOS 原生 `sandbox-exec`（`SeatbeltExecutor`）提前并入本特性，默认开启，将 `bash` 子进程的文件写权限物理限制在当前工作区 `cwd` 与 `/tmp`。

---

## 2. 四层纵深防御架构

```mermaid
graph TB
    REQ["LLM Tool Call 请求 · read / write / edit / bash"]

    subgraph G1["防线 1 · 强制安全策略引擎 (Fail-Closed)"]
        POLICY["PolicyEngine · 风险分级 L0 / L1 / L2 / L3"]
        DENY["L3 红线硬禁 · 物理删除 / 越界 / 敏感路径"]
        APPROVE["统一 ApprovalHandler · CLI / ACP / Server"]
    end

    subgraph G2["防线 2 · 路径与可逆性兜底"]
        PATH["PathGuard · realpath 防符号链接逃逸 + 敏感路径保护"]
        BACKUP["BackupStore · write/edit 覆写前自动快照至 .tau/backups/"]
    end

    subgraph G3["防线 3 · OS 级物理边界"]
        EXEC["CommandExecutor · 默认 macOS Seatbelt sandbox-exec"]
    end

    REQ --> POLICY
    POLICY -->|"L3 命中红线"| DENY
    POLICY -->|"L0 严格只读"| PATH
    POLICY -->|"L1 修改 / L2 命令"| APPROVE
    APPROVE -->|"未配置回调或用户拒绝"| DENY
    APPROVE -->|"用户显式批准"| PATH
    APPROVE -->|"用户显式批准 bash"| EXEC
    PATH -->|"write / edit"| BACKUP

    classDef entry fill:#e0f2fe,stroke:#0284c7,stroke-width:2px,color:#0c4a6e
    classDef guard fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f
    classDef deny fill:#fee2e2,stroke:#dc2626,stroke-width:2px,color:#7f1d1d
    classDef safe fill:#dcfce7,stroke:#16a34a,stroke-width:1.5px,color:#14532d

    class REQ entry
    class POLICY,APPROVE,PATH guard
    class DENY deny
    class BACKUP,EXEC safe
```

### 2.1 防线一：默认拒绝的分级策略引擎（`src/security/policy.ts`）

从“黑名单放行”切换为 **“白名单放行 + 默认审批 + 红线硬禁”**：

| 风险级别 | 覆盖操作 | 策略动作 |
| :--- | :--- | :--- |
| **L0 · 只读** | `read`（以及后续 `glob`/`grep`）；`bash` 仅限严格只读命令白名单（如 `pwd`、`ls`、`cat`、`head`、`tail`、`wc`、`rg`、`git status`、`git diff`、`git log`、`git branch --show-current`，且**禁止**包含重定向 `>`/`>>`、命令替换 `$(...)`/`` `...` ``、子 shell、分号/链式拼接写命令） | 自动放行（仍受路径守卫与敏感文件保护） |
| **L1 · 文件新建与修改** | `write`、`edit`（目标必须在 `cwd` 内且非受保护路径） | **默认必须人工审批**（向用户展示目标相对路径、新建/覆写标记、替换前后片段或行数摘要）；批准后执行写前自动备份 |
| **L2 · 通用命令执行** | 除 L0 严格只读白名单与 L3 红线之外的所有 `bash` 命令（如测试、构建、`pnpm`、`node`、`git add/commit` 等） | **默认必须人工审批**（向用户展示完整命令、当前 `cwd` 与沙箱模式） |
| **L3 · 绝对红线（Hard Deny）** | 1. **任何物理删除**：`rm`、`unlink`、`rmdir`、`shred`、`git clean`、`git rm`、`find ... -delete`、`xargs rm` 等<br>2. **不可逆破坏与提权**：`git reset --hard`、`git checkout --`、`git restore`、`git push --force/-f`、`sudo`、`dd`、`mkfs`、`chmod -R 777`、`curl/wget \| sh`<br>3. **工作区外路径与敏感文件**：任何工作区外写/删、`.git/**` 写操作、`.env` / `.env.*` / `~/.ssh` / `~/.aws` / 私钥文件读写 | **直接硬拒绝（`decision: "deny"`），不弹审批、不给绕过入口** |

> **Fail-Closed 铁律**：若某个 Surface 构造 `TauAgent` 时未提供 `ApprovalHandler` 回调，策略引擎对所有 L1 / L2 请求一律自动返回拒绝（Deny），严禁默认放行。

### 2.2 防线二：路径守卫升级与写前自动备份

1. **升级 `src/tools/path-guard.ts`**：
   - 对目标路径（已存在文件直接 `realpathSync`，新建文件对其最近已存在祖先目录做 `realpathSync`）进行真实路径校验，彻底阻断工作区内符号链接指向 `~/Documents` 等外部目录的逃逸写操作。
   - 保护内置敏感路径（`.git/` 内部文件、`.env` / `.env.*` 密钥文件、`.tau/session.jsonl` 与 `.tau/backups/` 审计目录），阻断模型直接覆写或窃取凭据。
2. **新增 `src/security/backup.ts`（写前自动快照）**：
   - `write` 与 `edit` 在覆写任何已存在文件前，自动先将原文件完整拷贝至 `.tau/backups/<YYYYMMDD-HHMMSS>-<seq>/<relativePath>`。
   - 在工具返回 `details` 中记录 `backupPath`，CLI 也可随时提示或通过后续 `/undo` 找回原件；自动保留最近 N 份（如 50 次写快照）防无限膨胀。

### 2.3 防线三：OS 级物理写边界（`CommandExecutor` + macOS Seatbelt）

应用层静态检查挡得住明面命令，挡不住模型在 `bash` 里运行一行 `python -c`、`node -e` 或外部脚本间接删除文件。因此将 `CommandExecutor` 抽象与 macOS 原生 `SeatbeltExecutor` 提前并入本特性：

- **默认执行器策略**（可通过 `TAU_SANDBOX=seatbelt|none` 配置，macOS 默认启用 `seatbelt`）：
  - **`SeatbeltExecutor`（macOS 原生 `sandbox-exec`）**：
    - 允许读系统基础运行时与工作区文件（拒绝读敏感凭据目录如 `~/.ssh`、`~/.aws` 等常见密钥目录）；
    - **文件写入与删除权限严格仅限当前 `cwd` 与 `/tmp`（及 `/private/tmp`）**，对 `cwd` 之外的一切用户目录（`~/Desktop`、`~/Documents`、`~/Repo` 其他仓库等）由内核直接拒绝（`EPERM`）；
    - 在 `cwd` 内额外**禁止写入 `.git/objects`、`.git/refs`、`.git/HEAD`、`.tau/backups`**（防止脚本破坏 Git 历史与备份快照）；
    - 保持现有 `detached: true` + 负 PID 进程组级联终止，确保超时与 `AbortSignal` 毫秒级清理。
  - **`LocalExecutor`**：非 macOS 环境回退或显式 `TAU_SANDBOX=none` 时使用，保持进程组级联终止。
- 后续在 [261204-control-plane-sandbox.md](./261204-control-plane-sandbox.md) 中再平滑扩展 `DockerExecutor`，无需重构 `bash.ts`。

### 2.4 防线四：内核级强制生效与跨 Surface 统一审批通道

- 安全策略引擎作为内核构造的一等配置接入 `TauAgent`（在所有外部插件 `before_tool_call` **之前**执行，外部插件无法绕过红线硬禁）。
- 统一 `ApprovalRequest` / `ApprovalHandler` 契约：
  - **CLI（`src/surfaces/cli.ts`）**：配合已有的 `suspendRawMode()` / `restoreRawMode()` 展示清晰的结构化审批提示（含工具名、路径/命令、变更摘要、风险原因）。
  - **Headless Server（`src/surfaces/server.ts`）**：默认 Fail-Closed（拒绝需审批操作直至异步审批端点落地），消除当前裸奔漏洞。
  - **ACP Surface（下一步特性）**：无缝桥接到标准 ACP `session/request_permission`，在 Paseo Desktop / 移动端原生弹出审批卡片。

---

## 3. 新增与改动模块

```plaintext
src/
├── security/
│   ├── types.ts             # RiskLevel / PolicyDecision / ApprovalRequest / ApprovalHandler / SafetyConfig
│   ├── policy.ts            # 分级策略引擎：L0 严格只读白名单、L1/L2 审批、L3 绝对红线硬禁
│   └── backup.ts            # 写前自动快照（.tau/backups/）与保留清理
├── tools/
│   ├── path-guard.ts        # 升级：realpath 防符号链接逃逸 + 敏感路径/保护目录校验
│   ├── executor.ts          # CommandExecutor 接口 + LocalExecutor + macOS SeatbeltExecutor
│   ├── write.ts             # 接入写前自动快照（backupBeforeWrite）
│   ├── edit.ts              # 接入写前自动快照（backupBeforeWrite）
│   └── bash.ts              # 重构底层执行使用 CommandExecutor（macOS 默认 Seatbelt）
├── core/
│   └── agent-loop.ts        # 内核级强制挂载安全守卫（先于外部扩展执行，Fail-Closed）
└── surfaces/
    ├── cli.ts               # 接入统一 ApprovalHandler（覆盖 write / edit / bash 审批摘要）
    └── server.ts            # 接入安全守卫默认 Fail-Closed（不再裸奔）
```

---

## 4. 核心接口设计

```typescript
// src/security/types.ts
export type RiskLevel = "read" | "write" | "exec" | "forbidden";

export interface ApprovalRequest {
  readonly toolName: string;
  readonly riskLevel: Exclude<RiskLevel, "read" | "forbidden">;
  readonly summary: string;      // 面向用户的一行摘要，如 `edit src/core/agent-loop.ts`
  readonly details: string;      // 命令全文或变更预览
  readonly reason: string;
  readonly targetPath?: string;
  readonly command?: string;
}

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal: AbortSignal
) => Promise<boolean> | boolean;

export type PolicyDecision =
  | { readonly action: "allow"; readonly riskLevel: "read" }
  | { readonly action: "ask"; readonly request: ApprovalRequest }
  | { readonly action: "deny"; readonly reason: string };

// src/tools/executor.ts
export interface ExecRequest {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onProgress?: (chunk: string) => void;
}

export interface ExecResponse {
  readonly output: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly truncated: boolean;
}

export interface CommandExecutor {
  readonly name: string;
  exec(req: ExecRequest): Promise<ExecResponse>;
}
```

---

## 5. 关键工程细节

- **严格只读命令判定宁紧勿松**：`bash` 命令只要包含任何 shell 元字符（`>`、`>>`、`|` 后接非只读命令、`&&`、`;`、`$(`、`` ` ``、换行多条命令）或不在严格白名单内，一律归为 L2 走人工审批，绝不试图用松散正则猜“它看起来安全”。
- **删除命令全方位硬拦截（L3）**：不仅拦 `rm -rf`，任何形态的 `rm`（包括 `rm a.txt`、`/bin/rm`、`command rm`、`unlink`、`rmdir`、`git clean`、`git rm`、`find ... -delete`、`trash` 以外的破坏性命令）均直接 `deny`，并返回清晰提示告知模型“物理删除被安全策略永久禁止，请提示用户手动删除”。
- **保护 CLI `Ctrl+C` Raw Mode 不回归**：在 CLI 审批 `write` / `edit` / `bash` 时，全部复用已验证的 `suspendRawMode()` / `restoreRawMode()` 机制。
- **macOS `sandbox-exec` 兼容性检测**：启动时探测 `/usr/bin/sandbox-exec` 可用性；在 macOS 下默认启用 `SeatbeltExecutor`，若当前环境（如受限嵌套沙箱容器）导致 `sandbox-exec` 本身不可用，应明确告警并按配置决定拒绝或显式降级，不静默失效。

---

## 6. 实现清单

- [x] 实现 `src/security/types.ts`、`src/security/policy.ts`（L0 只读白名单、L1 写修改审批、L2 命令审批、L3 物理删除与敏感路径绝对硬禁）
- [x] 实现 `src/security/backup.ts`（覆写前自动快照至 `.tau/backups/` 与旧快照清理）
- [x] 升级 `src/tools/path-guard.ts`（重导出自 `src/security/path-guard.ts`：`realpath` 防符号链接逃逸 + `.git/`、`.env*`、`.tau/backups/` 敏感路径保护）
- [x] 实现 `src/tools/executor.ts`（`CommandExecutor`、`LocalExecutor`、`SeatbeltExecutor`）并重构 `src/tools/bash.ts` 使用该接口
- [x] 在 `src/tools/write.ts` 与 `src/tools/edit.ts` 接入写前自动快照
- [x] 在 `src/core/agent-loop.ts` 中将安全守卫下沉为内核级必选防线（Fail-Closed，先于外部插件执行）
- [x] 更新 `src/surfaces/cli.ts` 展示 `write` / `edit` / `bash` 结构化审批提示，更新 `src/surfaces/server.ts` 默认 Fail-Closed
- [x] 编写完备单元测试 `tests/security.test.ts`（覆盖所有 L0/L1/L2/L3 判定、物理删除硬禁、symlink 逃逸拦截、`.env`/`.git` 保护、写前备份恢复、Fail-Closed 拒放行及 `SeatbeltExecutor` profile 与边界隔离验证）
- [x] 全量跑通 `./node_modules/.bin/tsc --noEmit` 与 `./node_modules/.bin/vitest run`
