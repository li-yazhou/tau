# 特性设计：极简 stdio MCP 客户端（JSON-RPC 2.0）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L5（生态协议与工具桥接） |
| **预计增量** | ~350 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) · [v0.2.0 实机验收](../notes/261205-v0.2.0-feature-verification.md) · [261209-cli-acp-remote-mcp.md](./261209-cli-acp-remote-mcp.md) |

---

## 1. 目标

不依赖庞大 SDK，直接用 Node.js `child_process` + `stdio` 实现标准的 **JSON-RPC 2.0 MCP Client**，完成 `initialize` → `tools/list` → `tools/call` 全流程，并通过 `ExtensionRegistry` 零侵入桥接为 `AgentTool`。落地后还可直接承接 ACP `session/new` 与 Paseo `agent.open.before` 注入的 `mcpServers`。

---

## 2. 新增模块

```plaintext
src/mcp/
├── types.ts                 # JSON-RPC 2.0 帧、MCPToolDef、MCPServerConfig
├── stdio-client.ts          # StdioMcpClient：子进程通信、请求关联表、超时与退出清理
└── bridge.ts                # createMcpExtension：自动发现 MCP 工具并包装为 AgentTool
```

---

## 3. 核心接口设计

```typescript
// src/mcp/types.ts
export interface MCPServerConfig {
  readonly name: string;
  readonly command: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface MCPToolDef {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}
```

---

## 4. 关键工程细节

- **JSON Schema 原始透传**：MCP Server 下发的工具已自带标准 `inputSchema`，需在 `AgentTool` 上扩展可选 `rawInputSchema?: Record<string, unknown>`，让 `toJSONSchemaToolDef()` 优先透传，避免转回 Zod 时丢失字段描述。
- **防 Promise 永久悬挂**：维护 `pending: Map<number, { resolve, reject, timer }>`，一旦子进程意外 `exit` 或超时，立即批量 reject 所有在途请求。
- **命名空间防冲突**：桥接工具默认命名为 `mcp__<server>__<tool>`，并在 CLI / Server / ACP 退出钩子中统一 `close()` 所有 MCP 子进程。
- **配置约定**：支持从 `.tau/mcp.json`（兼容 `{ mcpServers: { ... } }` 格式）自动挂载本地 MCP Server。

---

## 5. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **stdio 传输层实现：手写 vs. 官方 SDK** | 首版直接引入 `@modelcontextprotocol/sdk` vs. 用 Node `child_process` 零重型依赖手写 stdio JSON-RPC 2.0 客户端 | **首版采纳手写 `StdioMcpClient`（零新增运行时依赖，~450 行）** | 当时坚持单依赖学习与掌控原则，手写能彻底掌握 NDJSON 分帧、请求 ID 关联表、分页游标、取消通知与子进程退出回收；到 `v0.3.0` 扩展 Remote HTTP/SSE 时再抽象统一 `McpClient` 接口双轨保留手写 stdio 实现 |
| **MCP 工具参数 Schema 处理** | 把 MCP JSON Schema 动态反推为 Zod Schema vs. 在 `AgentTool` 扩展可选 `rawInputSchema` 原样透传 | **采纳 `rawInputSchema` 原样透传** | 外部 MCP 工具常含复杂嵌套对象、枚举与字段描述，反推 Zod 既臃肿又易丢失约束；`toJSONSchemaToolDef()` 优先透传 `rawInputSchema` 保证模型准确调参 |
| **外部 MCP 工具的安全分级与命名** | 按 MCP `readOnlyHint` 自动放行 L0 或保留原始工具名 vs. 强制 `readOnly: false` 走 L2 审批 + `mcp__<server>__<tool>` 命名空间 | **一律强制 `readOnly: false`（L2 Fail-Closed + `tool:mcp__<server>__<tool>` 会话授权）并加命名空间前缀** | 外部 MCP Server 属于不可信第三方代码，不能信任其自报只读注解；命名空间前缀既避免多 Server 或内置工具重名，也让用户在审批提示中一眼识别来源 Server |
| **生命周期与 Surface 集成方式** | 在内核循环里硬编码 MCP 管理 vs. 经 `McpManager` + `ExtensionRegistry` 零侵入桥接，由各 Surface（CLI / Server / ACP）负责关闭 | **通过 `ExtensionRegistry` 桥接，并在 CLI `/reload` 与退出、Server 关闭、ACP `stop()` 统一调用 `closeAll()`** | 内核保持零协议与零子进程耦合；并存多个 MCP Server 时单 Server 启动失败完全隔离，不影响其余健康 Server 与主循环 |

### 落地模块与工程坑点
- **核心模块**（初版 `d402e8f` → CLI 退出修复 `87f23b8`；当前 Monorepo 路径）：
  - `@tau/core`：[packages/core/src/core/tool.ts](../../packages/core/src/core/tool.ts)（`rawInputSchema` 透传）
  - `@tau/agent`：[packages/agent/src/mcp/types.ts](../../packages/agent/src/mcp/types.ts)、[packages/agent/src/mcp/stdio-client.ts](../../packages/agent/src/mcp/stdio-client.ts)、[packages/agent/src/mcp/bridge.ts](../../packages/agent/src/mcp/bridge.ts)、[packages/agent/src/mcp/index.ts](../../packages/agent/src/mcp/index.ts)
  - `@tau/cli`：[packages/cli/src/surfaces/cli.ts](../../packages/cli/src/surfaces/cli.ts)、[packages/cli/src/surfaces/acp.ts](../../packages/cli/src/surfaces/acp.ts)、[packages/cli/src/surfaces/server.ts](../../packages/cli/src/surfaces/server.ts)
- **关键坑点与演进校准**：
  - **CLI stdin EOF 导致 MCP 子进程泄漏**（`87f23b8`，见 [v0.2.0 实机验收 §3.2](../notes/261205-v0.2.0-feature-verification.md)）：挂载 MCP 子进程后，当 stdin 提前到达 EOF（`Ctrl+D` 或管道输入）时，`readline/promises` 的 `rl.question()` 会永久悬空，阻塞 `finally { await mcpManager.closeAll() }` 执行；通过 TTY 下 `rl.once("close")` 联动 `AbortController`、非 TTY 改用异步迭代器修复，实测管道退出后零孤儿进程；
  - **防 Promise 永久悬挂与分页保护**：`pending` Map 在子进程异常 `exit`/`error`、单次请求超时或 `AbortSignal` 触发时立即发送 `notifications/cancelled` 并批量 reject 在途请求；`tools/list` 游标分页设置 `MAX_PAGINATION_PAGES = 20` 防止异常 Server 死循环；
  - **后续演进校准**：`v0.3.0` 在 [261209-cli-acp-remote-mcp.md](./261209-cli-acp-remote-mcp.md) 中保留 `StdioMcpClient`，抽象统一 `McpClient` 接口并引入 `@modelcontextprotocol/sdk` 新增 `RemoteMcpClient`（Streamable HTTP / SSE、`${ENV_VAR}` 脱敏插值及 `resources`/`prompts` 支持）；
  - **单测锚点**：[packages/cli/tests/mcp.test.ts](../../packages/cli/tests/mcp.test.ts)。

---

## 6. 实现清单

- [x] 在 `src/core/tool.ts` 增加可选 `rawInputSchema` 透传支持
- [x] 实现 `src/mcp/types.ts` 与 `src/mcp/stdio-client.ts`（JSON-RPC 2.0 行分帧、`initialize` 握手、`tools/list` 分页、`tools/call`、超时 / AbortSignal 与优雅关闭）
- [x] 实现 `src/mcp/bridge.ts` 与 `src/mcp/index.ts`（读取 `.tau/mcp.json`、解析 ACP `mcpServers`、按 `mcp__<server>__<tool>` 命名空间与 L2 Fail-Closed 策略桥接，通过 `McpManager` / `createMcpExtension` 注入工具）
- [x] 在 CLI（含 `/mcp` 与 `/reload` 热重连）、Headless Server 与 ACP Surface（承接 `session/new` `mcpServers` 与 `stop()` 清理）接入 MCP 生命周期管理
- [x] 编写单元测试 `tests/mcp.test.ts`（真实 Mock Node stdio MCP 子进程端到端验证握手、分页发现、调用、L2 审批、超时、Abort、异常崩溃与热重载）
