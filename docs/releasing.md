# Tau 版本号维护与发版指南（Releasing）

> 本文档约定 Tau 仓库的**版本号管理规则、单源同步机制、标准发版命令与回滚速查**。具体每个版本的变更内容见 [CHANGELOG.md](../CHANGELOG.md)。

---

## 1. 唯一真相源与同步范围

为了避免版本号散落在代码和多个配置文件中导致漏改，本仓库采用 **Single Source of Truth + Lockstep 锁步同步**：

| 位置 | 角色 | 维护方式 |
| :--- | :--- | :--- |
| [package.json](../package.json) | **唯一真相源** | 发版时由 `scripts/release.mjs` 统一写入 |
| [packages/core/src/version.ts](../packages/core/src/version.ts) | 运行时唯一入口（导出 `TAU_VERSION` / `getTauVersion()`） | 启动时直接读取根 `package.json`，**严禁在业务代码中硬编码版本号** |
| `packages/*/package.json` & [integrations/paseo-provider-tau/package.json](../integrations/paseo-provider-tau/package.json) | 工作区子包与 Paseo Provider 附属包 | 与根包 **Lockstep 同号同步**，由 `scripts/release.mjs` 自动更新 |
| [CHANGELOG.md](../CHANGELOG.md) | Keep a Changelog 变更记录 | 日常特性追加到 `## [Unreleased]`；发版时自动归档为 `## [X.Y.Z] - YYYY-MM-DD` |

目前引用 `TAU_VERSION` 的运行时入口包括：CLI 启动横幅（`packages/cli/src/surfaces/cli.ts`）、全局 CLI `--version`（`packages/cli/src/bin.ts`）、ACP `agentInfo.version`（`packages/cli/src/surfaces/acp.ts`）、控制面 `/health`（`packages/cli/src/surfaces/server.ts`）与 stdio MCP 客户端 `clientInfo.version`（`packages/agent/src/mcp/stdio-client.ts`）。

---

## 2. SemVer 0.x 升级规则

遵循 [Semantic Versioning 2.0.0](https://semver.org/)，在 `0.x` 演进阶段采用以下口径：

- **日常开发不改版本号**：每完成一个特性或修复，只提交代码并在 [CHANGELOG.md](../CHANGELOG.md) 的 `## [Unreleased]` 下追加摘要。
- **Patch（`0.x.Y`，如 `0.1.0 -> 0.1.1`）**：Bug 修复、安全护栏微调、文档/交互体验小幅优化，无重大能力增量。
- **Minor（`0.X.0`，如 `0.1.1 -> 0.2.0`）**：一组关联特性沉淀为阶段性里程碑，或新增重要协议/控制面能力。
- **Major（`1.0.0`）**：核心 `AgentRuntime` / `LLMProvider` / ACP / MCP / Headless Control Plane 接口长期稳定后再升级。

---

## 3. 标准发版命令（`pnpm release`）

发版脚本位于 [scripts/release.mjs](../scripts/release.mjs)（纯 Node.js 零第三方依赖），内置于 `package.json` 的 `release` 脚本：

```bash
# 1. 先演练预览（不修改任何文件，也不操作 Git）
pnpm release minor --dry-run
# 或指定精确版本号：
pnpm release 0.2.0 --dry-run

# 2. 仅更新 package.json、子包 package.json 与 CHANGELOG.md（自动先跑 tsc + vitest），不自动 commit/tag
pnpm release 0.2.0 --no-git

# 3. 一键完成校验、更新文件、提交 chore(release): vX.Y.Z 并打 annotated tag
pnpm release 0.2.0
```

支持参数一览：

| 参数 | 作用 |
| :--- | :--- |
| `patch` / `minor` / `major` / `X.Y.Z` | 目标版本号（支持自动递增或显式 SemVer，自动忽略前导 `v`） |
| `--dry-run` | 执行离线 lockfile 校验并打印将要变更的文件与归档动作，不落盘、不执行构建/测试与 Git 命令 |
| `--no-git` | 执行完整校验并落盘文件变更，但跳过 `git add` / `git commit` / `git tag` |
| `--skip-checks` | 跳过脚本内置的 `tsc` / CLI & WebUI 构建 / `vitest` / 离线 `eval`（仍保留离线 lockfile 校验；仅限刚手动跑完门禁时使用） |
| `--check-only` | 仅执行离线 `pnpm-lock.yaml` 与全部工作区 `package.json` 一致性校验（等价于 `pnpm check:lockfile`） |

---

## 4. 发版前后检查清单（Checklist）

1. **先绿 `main` 再打 Tag**：先把所有待发布特性提交并推送到 `main`，确认 GitHub Actions CI（`.github/workflows/ci.yml`）在最新 commit 上全绿，再开始切版本。
2. **发版前本地门禁**（`pnpm release` 也会自动内置执行以下全部检查）：
   ```bash
   pnpm check:lockfile
   pnpm typecheck
   pnpm build:cli && pnpm web:build
   pnpm test
   pnpm eval
   ```
3. **检查 [CHANGELOG.md](../CHANGELOG.md)**：确认 `## [Unreleased]` 已涵盖本次发版的全部重要特性与修复，且无临时草稿。
4. **执行发版**：运行 `pnpm release <target> --dry-run` 复核，再执行正式发版命令。
5. **验证生效**：
   - 检查 `git show --stat vX.Y.Z` 与 `git tag -n`；
   - 运行 `node packages/cli/dist-bin/tau.mjs --version` 或启动 `pnpm dev` 确认输出 `vX.Y.Z`；
   - 如本次改动涉及 `integrations/paseo-provider-tau/`，按需重新安装/刷新本机 Paseo 插件。
6. **推送远端（仅在需要同步远端时手动执行）**：
   ```bash
   git push origin main --follow-tags
   ```

---

## 5. 回滚与撤回速查（仅限未 push 之前）

如果刚在本地打完 release commit 与 tag 后发现遗漏，可安全撤回：

```bash
# 删除本地 tag，并将 release commit 回退回工作区（保留文件内容修改）
git tag -d vX.Y.Z
git reset --soft HEAD~1
```

若已经 push 到远端，**不要强推覆盖历史**，直接通过下一个 Patch 版本（如 `vX.Y.(Z+1)`）修复发布。
