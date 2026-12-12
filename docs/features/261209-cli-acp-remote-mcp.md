# 特性设计：全局 CLI 产品化、ACP 二期与 Remote MCP

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Done`（`v0.3.0` 核心能力 D） |
| **对应知识层** | L5（MCP 协议生态）+ L6（CLI 分发与 ACP 协议深化） |
| **涉及包** | `@tau/agent`、`@tau/cli`、`integrations/paseo-provider-tau` |
| **关联文档** | [roadmap.md](../roadmap.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [261204-stdio-mcp-client.md](./261204-stdio-mcp-client.md) |

---

## 1. 背景与目标

让 Tau 从“仅在自身仓库通过 `pnpm dev` 启动的实验项目”，跃迁为**可在任意业务仓库全局使用、并在 Paseo / Orca / 远程 MCP 生态中一等集成的实用工具**：
1. **全局可执行 `tau` + Non-interactive `-p` 模式**：任意目录下敲 `tau` 即可开工，并支持 Unix 管道脚本调用；
2. **ACP 二期协议补全**：补齐 `session/load`、`set_mode`、`set_model` 与斜杠命令广播，让 Tau 在 Paseo / Orca / Zed 中具备完整原生体验；
3. **Remote MCP（Streamable HTTP / SSE）**：突破仅本地 `stdio` MCP 的限制，直连远程与云端 MCP 服务。

---

## 2. 核心设计

### 2.1 全局 `tau` CLI 与 `-p` 管道模式（`@tau/cli`）
- 引入 **`commander`** 统一子命令与参数解析，引入 **`tsup`** 打包 `@tau/cli` 产物并声明 `package.json` `"bin": { "tau": "./dist/bin.js" }`（支持 `pnpm link --global` / `npx`）；
- 引入 **`jiti`** 升级 `DynamicExtensionManager`，实现任意工作目录下零痛点热加载 `.tau/extensions/*.ts`（摆脱原生 Node TS 执行器限制）；
- **核心命令形态**：
  - `tau`：默认在当前目录启动交互式 TUI（非 TTY 或 `--plain` 自动降级 `readline`）；
  - `tau -p "<prompt>"`（支持 stdin 管道，如 `git diff | tau -p "review this patch"`）：单轮/完整任务非交互执行，支持 `--output-format text|json` 与 `--mode plan|code`；
  - `tau serve [--port 3030]`：启动 Hono 控制面与轻量 WebUI；
  - `tau acp`：启动标准 ACP stdio 服务；
  - `tau eval [--mock|--live]`：运行轨迹评测。

### 2.2 ACP 二期协议补全（对接 Paseo / Orca）
- 评估引入官方 **`@agentclientprotocol/sdk`**（或与最新 ACP 规范严格对齐）升级 `packages/cli/src/acp.ts`：
  - **`session/load`**：基于 `JsonlSessionStore` 恢复指定历史会话，并向客户端回放历史 `session/update`（解决 Paseo/Orca 重开窗口丢失会话连续性的痛点）；
  - **`session/set_mode`**：桥接 Tau 的 `ExecutionMode`（`code` / `plan`）；
  - **`session/set_model`**：桥接 Tau 多 Profile 模型切换；
  - **`available_commands_update`**：向客户端暴露 `/compact`、`/undo`、`/stats`、`/plan` 等斜杠命令；
  - 同步升级 `integrations/paseo-provider-tau/` 以充分利用上述能力（并在插件清单中指向可配置的 `tau acp` 命令）。

### 2.3 Remote MCP 客户端升级（`@tau/agent`）
- 引入官方 **`@modelcontextprotocol/sdk`** 升级 `packages/agent/src/mcp/`（保留原有极简自研实现的学习笔记记录）：
  - 在 `.tau/mcp.json` 与 ACP `mcpServers` 中同时支持 `type: "stdio"` 与 `type: "http"`（Streamable HTTP / SSE）及自定义 `headers`（支持环境变量插值如 `${MCP_TOKEN}`，禁止明文泄露）；
  - 支持读取远程 MCP 的 `tools`、`resources`（按需只读读取）与 `prompts`；
  - 所有 MCP 工具调用继续统一走 Tau 的 **Fail-Closed L2 审批策略** 与会话级授权（`tool:mcp__<server>__<tool>`），安全边界不打折。

---

## 3. 实现清单

- [x] 在 `@tau/cli` 引入 `commander` + `tsup`，落地 `tau` 全局 bin、`tau -p`（含 stdin 管道与 `--output-format json`）及 `serve`/`acp`/`eval` 子命令
- [x] 在 `@tau/agent` 引入 `jiti` 升级动态 `.ts` 扩展热加载并补齐回归单测
- [x] 升级 ACP Surface 补齐 `session/load`、`session/set_mode`、`session/set_model`、`available_commands_update` 与图片块透传，并更新 Paseo 插件启动解析
- [x] 接入 `@modelcontextprotocol/sdk` 扩展 Streamable HTTP / SSE 远程 MCP 传输（含 `${ENV}` 请求头插值、`resources`/`prompts` 支持），保留 L2 Fail-Closed 审批与优雅关闭单测
