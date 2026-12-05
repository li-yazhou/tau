# 特性设计：极简 stdio MCP 客户端（JSON-RPC 2.0）

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L5（生态协议与工具桥接） |
| **预计增量** | ~350 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [261204-paseo-acp-integration.md](./261204-paseo-acp-integration.md) |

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

## 5. 实现清单

- [x] 在 `src/core/tool.ts` 增加可选 `rawInputSchema` 透传支持
- [x] 实现 `src/mcp/types.ts` 与 `src/mcp/stdio-client.ts`（JSON-RPC 2.0 行分帧、`initialize` 握手、`tools/list` 分页、`tools/call`、超时 / AbortSignal 与优雅关闭）
- [x] 实现 `src/mcp/bridge.ts` 与 `src/mcp/index.ts`（读取 `.tau/mcp.json`、解析 ACP `mcpServers`、按 `mcp__<server>__<tool>` 命名空间与 L2 Fail-Closed 策略桥接，通过 `McpManager` / `createMcpExtension` 注入工具）
- [x] 在 CLI（含 `/mcp` 与 `/reload` 热重连）、Headless Server 与 ACP Surface（承接 `session/new` `mcpServers` 与 `stop()` 清理）接入 MCP 生命周期管理
- [x] 编写单元测试 `tests/mcp.test.ts`（真实 Mock Node stdio MCP 子进程端到端验证握手、分页发现、调用、L2 审批、超时、Abort、异常崩溃与热重载）
