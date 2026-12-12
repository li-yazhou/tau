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
- 引入 **`commander`** 统一子命令与参数解析，引入 **`tsup`** 打包 `@tau/cli` 产物至独立 `packages/cli/dist-bin/tau.mjs`（不与 `tsc -b` 的 `dist/` 冲突）并在根与 `@tau/cli` `package.json` 声明 `"bin": { "tau": ... }`（支持 `pnpm link --global` / `npx`）；
- 引入 **`jiti`** 升级 `DynamicExtensionManager`，实现任意工作目录下零痛点热加载 `.tau/extensions/*.ts`（摆脱原生 Node TS 执行器限制）；
- **核心命令形态**：
  - `tau`：默认在当前目录启动交互式 TUI（非 TTY 或 `--plain` 自动降级 `readline`）；
  - `tau -p "<prompt>"`（支持 stdin 管道，如 `git diff | tau -p "review this patch"`）：单轮/完整任务非交互执行，支持 `--output-format text|json` 与 `--mode plan|code`；
  - `tau serve [--port 3030]`：启动 Hono 控制面与轻量 WebUI；
  - `tau acp`：启动标准 ACP stdio 服务；
  - `tau eval [--mock|--live]`：运行轨迹评测。

### 2.2 ACP 二期协议补全（对接 Paseo / Orca）
- 保持自研 `AcpStdioServer`（`packages/cli/src/surfaces/acp.ts`）并与最新 ACP v1 规范严格对齐：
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

## 3. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **`tsup` 打包策略与 `tsc -b` 隔离** | 输出到 `dist/`（与 `tsc -b` 混用）+ 仅内联 `@tau/*` 外置第三方依赖 vs. 独立 `dist-bin/tau.mjs` + 全量内联非 `node:` 依赖 | **输出至 `packages/cli/dist-bin/tau.mjs`，`noExternal: [/^(?!node:).*/]` + CJS `createRequire` banner + `onSuccess` 伴随拷贝 `.wasm`** | `tsc -b` 持续占用 `dist/`；实操验证 pnpm 严格 `node_modules` 隔离下外置传递依赖（如 `jiti` / `web-tree-sitter` / MCP SDK）会导致全局链接运行失败，全量内联 + 伴随拷贝 `.wasm` 实现单产物自包含 |
| **`tau -p` 非交互权限模型** | 默认自动放行（方便脚本）vs. 默认严格 Fail-Closed + 显式 `--yes` | **默认严格 Fail-Closed（仅 L0 只读），显式 `--yes` 仅放行 L2；L3 物理删除、写前备份、敏感路径与 Seatbelt/Docker 沙箱永不绕过** | 管道模式下无 TTY 可做交互审批，必须守住 Fail-Closed 安全底线；同时用 `--mode plan\|code` 与 `--output-format text\|json` 满足 CI 与 Unix 管道场景 |
| **`jiti` 动态加载器的分层放置** | 直接放进 `@tau/core` vs. 核心留接口、外围注入 | **在 `@tau/core` `DynamicExtensionLoaderOptions` 留 `moduleLoader?: ExtensionModuleLoader` 抽象回调，在 `@tau/agent` 实现 `createJitiModuleLoader()` 并在各入口注入** | 保持 `@tau/core` 零重量运行时依赖，同时让所有 Surface 获得一致的零配置 `.ts` 扩展热加载（关闭 `moduleCache`/`fsCache`） |
| **ACP v2 选型（自研 vs. 官方 SDK）** | 方案 A：沿用既有自研 `AcpStdioServer` 增量补齐 ACP v1 方法；方案 B：引入 `@agentclientprotocol/sdk` 重写传输层 | **采纳方案 A（沿用自研 `AcpStdioServer`）** | 改动聚焦、零传输重写风险，且保留协议学习白盒透明度；同步升级 `integrations/paseo-provider-tau` 启动优先级（`TAU_ACP_BIN` > `dist-bin/tau.mjs` > 本地 `tsx` > 全局 `tau acp`） |
| **Remote MCP 架构与安全边界** | 用 SDK 替换掉原有手写 stdio 客户端 vs. 抽统一 `McpClient` 接口双轨并存；是否复用 `web_fetch` 禁私网 IP 规则 | **保留手写 `StdioMcpClient` + 新增 `@modelcontextprotocol/sdk` 的 `RemoteMcpClient`（Streamable HTTP 遇 404/405/501 自动降级 SSE）；允许连接本机/内网 MCP，不套用 `web_fetch` 私网拦截；全部远程工具与资源读取一律保持 `readOnly: false`（L2 Fail-Closed）** | 保留手写 stdio 实现作为协议学习资产与稳定单测基线；允许本地自建 MCP 服务接入，同时通过 L2 审批 + `${ENV_VAR}` 内存插值脱敏守住安全边界；`resources` 通过 `mcp_list_resources`/`mcp_read_resource` 按需暴露，`prompts` 走 `McpManager` + `/mcp`，不膨胀 System Prompt |

### 落地模块与工程坑点
- **核心模块**（分两步交付：Step 1 `32ec2fb` → Step 2 `d230d6a`）：
  - `@tau/cli`：[packages/cli/src/bin.ts](../../packages/cli/src/bin.ts)、[packages/cli/src/surfaces/pipe.ts](../../packages/cli/src/surfaces/pipe.ts)、[packages/cli/src/runtime-paths.ts](../../packages/cli/src/runtime-paths.ts)、[packages/cli/tsup.config.ts](../../packages/cli/tsup.config.ts)、[packages/cli/src/surfaces/acp.ts](../../packages/cli/src/surfaces/acp.ts)
  - `@tau/agent`：[packages/agent/src/extensions/jiti-loader.ts](../../packages/agent/src/extensions/jiti-loader.ts)、[packages/agent/src/mcp/remote-client.ts](../../packages/agent/src/mcp/remote-client.ts)、[packages/agent/src/mcp/stdio-client.ts](../../packages/agent/src/mcp/stdio-client.ts)、[packages/agent/src/mcp/bridge.ts](../../packages/agent/src/mcp/bridge.ts)
  - Paseo 插件：[integrations/paseo-provider-tau/server/provider.ts](../../integrations/paseo-provider-tau/server/provider.ts)
- **关键坑点**：
  - **单文件打包的 `import.meta.url` 自启动陷阱**：`tsup` 把 `cli.ts`/`server.ts`/`acp.ts` 全量内联进 `dist-bin/tau.mjs` 后，它们的 `import.meta.url` 均指向 `tau.mjs`；若只比对 `argv[1] === fileURLToPath(import.meta.url)`，执行 `tau --version` 会误触发所有 Surface 同时启动。必须叠加 `basename(selfPath)` 文件名守卫（仅 `cli.ts`/`server.ts`/`acp.ts` 直接运行时生效）；
  - **打包后 `.wasm` 与 `package.json` 路径解析**：`packages/core/src/security/bash-ast.ts` 增加同级 `.wasm` 探测与向上查找兜底，`packages/core/src/version.ts` 改为向上定位最近的 `tau`/`@tau/*` `package.json`；
  - **ACP `session/load` 历史回放与防路径穿越**：校验 `isValidSessionId` 拒绝 `../` 等非法 ID；在 `@tau/ai` 模型中 `tool_result` 嵌套于 `role: "user"` 的 `content` 数组中，回放 `tool_call_update` 时须扫描 `user` 消息块；
  - **单测非 TTY 管道防卡死**：`cli-pipe.test.ts` 中运行 `runPipePrompt` 需显式传 `stdinText: ""`，避免 Vitest 非 TTY 环境下 `readPipedStdin(process.stdin)` 永久等待 EOF；单测锚点：`packages/cli/tests/cli-pipe.test.ts`、`packages/cli/tests/acp.test.ts`、`packages/cli/tests/mcp.test.ts`。

---

## 4. 实现清单

- [x] 在 `@tau/cli` 引入 `commander` + `tsup`，落地 `tau` 全局 bin、`tau -p`（含 stdin 管道与 `--output-format json`）及 `serve`/`acp`/`eval` 子命令
- [x] 在 `@tau/agent` 引入 `jiti` 升级动态 `.ts` 扩展热加载并补齐回归单测
- [x] 升级 ACP Surface 补齐 `session/load`、`session/set_mode`、`session/set_model`、`available_commands_update` 与图片块透传，并更新 Paseo 插件启动解析
- [x] 接入 `@modelcontextprotocol/sdk` 扩展 Streamable HTTP / SSE 远程 MCP 传输（含 `${ENV}` 请求头插值、`resources`/`prompts` 支持），保留 L2 Fail-Closed 审批与优雅关闭单测
