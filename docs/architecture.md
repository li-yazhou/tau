# Tau ($\tau = 2\pi$) 整体架构图

> 实线蓝色节点表示 **已实现能力（`v0.2.0` 六层闭环已完成）**，灰色节点表示底层 Node.js 运行时基座。
> 整套架构遵循 **“单向分层 + 状态闭环 + 外置扩展”**：核心循环不绑定任何具体模型厂商、存储介质、沙箱环境或 UI 形态。

---

## 一、六层全景模块拓扑图

```mermaid
graph TB
    subgraph L6["L6 · 交互控制面与可观测 (surfaces / observability / evals)"]
        CLI["CLI REPL · cli.ts"]
        ACP["ACP Surface · acp.ts"]
        SERVER["Headless SSE Server · server.ts"]
        SM["多会话控制面 + 异步审批"]
        OBS["Tracer + Replay + Evals"]
    end

    subgraph L3["L3 · 核心编排引擎 (core)"]
        LOOP["TauAgent 主循环 · agent-loop.ts"]
        QUEUE["Steering / Follow-up 队列 · queue.ts"]
        CONTRACT["Zod 工具契约 · tool.ts"]
        CONC["只读并发 + Doom-Loop 熔断"]
    end

    subgraph L2["L2 · 模型适配 (ai)"]
        AI_PROTO["统一流式协议 · provider.ts"]
        RETRY["指数退避重试"]
        OPENAI["OpenAIProvider + SSE · openai.ts"]
    end

    subgraph L4["L4 · 上下文与记忆 (session)"]
        JSONL["树状 JSONL 存储 · jsonl-store.ts"]
        COMPACT["摘要压缩边界 · compactor.ts"]
        MEM["AGENTS.md + memory.md"]
    end

    subgraph L5A["L5 · 扩展微内核 (extensions / skills / mcp)"]
        REG["钩子总线 + 审批扩展 · registry.ts"]
        EXT_DYN["动态插件 + Skills 披露"]
        MCP["Stdio MCP 客户端桥接"]
    end

    subgraph L5B["L5 · 工具、安全护栏与轻量沙箱 (tools / security)"]
        SECURITY["安全底线 · PolicyEngine / Backup / PathGuard"]
        BASE_TOOLS["四件套 · read / write / edit / bash"]
        EXTRA_TOOLS["glob / grep / 输出落盘 / 子 Agent"]
        EXEC["CommandExecutor · Seatbelt / Local / Docker"]
    end

    subgraph L1["L1 · Node.js 24 运行时基座"]
        RUNTIME["Event Loop · Web Streams · AbortSignal · child_process 进程组 · FS"]
    end

    CLI --> LOOP
    ACP --> LOOP
    SERVER --> SM
    SM --> LOOP
    OBS -.-> LOOP

    LOOP --- QUEUE
    LOOP --- CONTRACT
    LOOP --- CONC

    LOOP --> AI_PROTO
    LOOP --> JSONL
    LOOP --> REG
    LOOP --> SECURITY
    SECURITY --> BASE_TOOLS

    AI_PROTO --> RETRY
    RETRY --> OPENAI
    OPENAI --> RUNTIME

    JSONL --> COMPACT
    JSONL --> MEM
    COMPACT --> RUNTIME

    REG --> EXT_DYN
    REG --> MCP
    MCP --> RUNTIME

    BASE_TOOLS --> EXTRA_TOOLS
    EXTRA_TOOLS --> EXEC
    EXEC --> RUNTIME

    classDef done fill:#e0f2fe,stroke:#0284c7,stroke-width:2px,color:#0c4a6e
    classDef planned fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,stroke-dasharray: 5 5,color:#78350f
    classDef os fill:#f1f5f9,stroke:#64748b,stroke-width:1.5px,color:#1e293b

    class CLI,ACP,SERVER,SM,OBS,LOOP,QUEUE,CONTRACT,CONC,AI_PROTO,RETRY,OPENAI,JSONL,COMPACT,MEM,REG,EXT_DYN,MCP,SECURITY,BASE_TOOLS,EXTRA_TOOLS,EXEC done
    class RUNTIME os
```

---

## 二、单轮任务执行、并发工具与异步审批时序图

展示一次用户请求从入口进入，经过模型流式推理、只读工具并发批次、危险命令异步审批挂起与恢复、沙箱执行、到树状持久化的完整闭环：

```mermaid
sequenceDiagram
    autonumber
    participant User as 用户
    participant Surface as CLI 或 SSE Server
    participant Agent as TauAgent
    participant Ext as ExtensionRegistry
    participant AI as LLMProvider
    participant Tools as Tools 与沙箱
    participant Store as JsonlSessionStore

    User->>Surface: 发送 Prompt
    Surface->>Agent: agent.run(prompt, signal)
    Agent->>Store: append user message

    loop 最多 maxTurns 轮
        Agent->>Ext: before_llm_call
        Agent->>AI: stream(messages, toolDefs, signal)
        AI-->>Agent: text_delta / thinking_delta / tool_call
        Agent-->>Surface: yield llm_event
        AI-->>Agent: message_done + usage
        Agent->>Store: append assistant message

        alt 无 tool_use
            Agent-->>Surface: turn_end completed
        else 包含 tool_use
            Note over Agent,Tools: 相邻 readOnly 工具并发执行
            Agent->>Tools: 并发执行 read / glob / grep
            Tools-->>Agent: 返回 ToolResult - 超 32KB 外部化落盘

            Note over Agent,Ext: 写操作与 bash 走串行屏障与审批
            Agent->>Ext: before_tool_call bash
            opt 命中高危命令
                Ext-->>Surface: approval_required 挂起等待
                User->>Surface: 允许或拒绝 POST /approve
                Surface-->>Ext: resolve approved
            end

            alt 审批通过
                Agent->>Tools: CommandExecutor 执行命令
                Tools-->>Agent: onProgress 流式输出 + ToolResult
            else 拒绝或 Abort 或 Steering
                Agent->>Agent: 生成合成 tool_result 保持协议自洽
            end

            Agent->>Ext: after_tool_result
            Agent->>Store: append tool_result message
        end
    end
```

---

## 三、树状 Append-only 会话与 Compaction 边界示意

所有历史只追加不删除；回退分支只需移动 `activeLeafId`，上下文重建时沿 `parentId` 向上回溯，遇到最近的 `compaction` 节点即止：

```mermaid
graph LR
    E1["e1 user: 初始需求"]
    E2["e2 assistant: 方案 A"]
    E3["e3 user: 继续方案 A"]
    E4["e4 assistant: checkout e1 后的方案 B"]
    C1["c1 compaction: 摘要边界"]
    E5["e5 user: 新任务 activeLeafId"]

    E1 --> E2
    E2 --> E3
    E1 --> E4
    E4 --> C1
    C1 --> E5

    classDef msg fill:#e0f2fe,stroke:#0284c7,stroke-width:2px,color:#0c4a6e
    classDef comp fill:#f3e8ff,stroke:#9333ea,stroke-width:2px,color:#581c87
    classDef active fill:#dcfce7,stroke:#16a34a,stroke-width:2px,color:#14532d

    class E1,E2,E3,E4 msg
    class C1 comp
    class E5 active
```

- `buildContext("e3")` → 线性化为 `[e1, e2, e3]`
- `buildContext("e5")` → 沿 `e5 → c1` 即止，线性化为 `[summary(c1), e5]`，既大幅省 Token 又完整保留 `e1–e4` 审计记录

---

## 四、单向依赖约束与 Monorepo 编译期护栏

从 `v0.3.0` 周期起，仓库演进为 `pi` 风格 pnpm Workspace Monorepo，由 `package.json` `workspace:*` 与 TypeScript Project References (`tsc -b`) 在编译期强制锁死以下单向包依赖：

| 包名 | 目录 | 对应内部模块 | 允许依赖 | 严禁依赖 |
| :--- | :--- | :--- | :--- | :--- |
| **`@tau/ai`** | `packages/ai` | `types` / `provider` / `retry` / `adapters` | Node 标准库、聚焦模型适配库 | `@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/web` |
| **`@tau/core`** | `packages/core` | `core` / `session` / `security` / `extensions` / `observability` / `version` | `@tau/ai`、`zod` 及聚焦解析/安全库 | `@tau/agent`、`@tau/cli`、`@tau/web`、具体 UI/HTTP 框架 |
| **`@tau/agent`** | `packages/agent` | `tools` / `skills` / `mcp` / `session-manager` / `approval-coordinator` | `@tau/core`、`@tau/ai`、工具与协议 SDK | `@tau/cli`、`@tau/web` |
| **`@tau/cli`** | `packages/cli` | `surfaces/{cli,acp,server,banner}`（及后续 `tui`） | `@tau/agent`、`@tau/core`、`@tau/ai`（Composition Root） | — |
| **`@tau/web`** | `packages/web`（下一步初始化） | 轻量浏览器 SPA | 纯浏览器端依赖 + 共享类型契约 | Node 运行时与后端包实现 |
| **`@tau/evals`** | `packages/evals` | Trajectory Evals 框架与用例 | `@tau/agent`、`@tau/core`、`@tau/ai`（私有评测包） | 禁止被任何业务包反向依赖 |

相关文档：[Monorepo 架构演进](./features/261209-monorepo-workspace.md) · [基线原始设计](./archive/nano-pi-design.md) · [开发路线图](./roadmap.md) · [安全底线设计](./features/261204-safety-guardrails.md) · [ACP 与 Paseo 接入](./features/261204-paseo-acp-integration.md) · [TS Agent Harness 指南](./notes/ts-agent-harness-guide.md)
