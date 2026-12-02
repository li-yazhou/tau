# Nano-Pi TS Agent Harness 设计方案

> 注：本文为项目 V1 阶段（Phase 1–4）的原始架构设计文档；项目现已正式定名为 **`tau`（$\tau = 2\pi$）**，代码核心类名已演进为 `TauAgent` / `TauExtension`，后续规划见 [tau-v2-roadmap.md](./tau-v2-roadmap.md)。
>
> 来源整理自对话《后端转全栈的 TS 与架构之道》（[公开分享链接](https://share.gemini.google/n16wP0SD56TY)），已将原方案中的 `mini-pi` 统一替换为 `nano-pi`。

参考 Pi 的核心哲学——**“减法设计、单脊柱分层、树状持久化、强扩展面”**——本项目定位为 **nano-pi**（总代码量控制在 **1,000–1,500 行**严格模式的 TypeScript）。

Pi 原版将架构严格拆分为 `pi-ai`（统一模型层）、`pi-agent-core`（无 UI 的核心循环与状态机）和 `pi-coding-agent`（4 个基础工具、树状会话与扩展机制）。这套结构可以直接映射到经典的后端工程模式：**Provider 适配层 + 事件驱动状态机 + Append-only 事件溯源日志 + 中间件拦截器**。

运行时建议直接选用 **Bun 或 Node.js 22+（配合 tsx / pnpm）**，跳过前端构建工具，纯粹按服务端系统工程来写。

---

## 一、目录结构与分层依赖

依赖方向严格**自顶向下单向流动**，核心循环不依赖任何具体的模型厂商、文件系统存储或终端 UI：

```plaintext
nano-pi/
├── package.json
├── tsconfig.json                  # 开启 strict、noUncheckedIndexedAccess、verbatimModuleSyntax
├── docs/                          # 设计文档与学习笔记
└── src/
    ├── ai/                        # 对应 pi-ai：厂商无关的模型协议与流式适配
    │   ├── types.ts               # 统一 Message / ContentBlock / StreamEvent 协议
    │   ├── provider.ts            # LLMProvider 接口定义
    │   └── adapters/
    │       ├── anthropic.ts       # Anthropic SSE 流转换
    │       └── openai.ts          # OpenAI Compatible 流转换
    ├── core/                      # 对应 pi-agent-core：核心 Agent Loop 与状态机
    │   ├── types.ts               # AgentEvent 联合类型、上下文与配置
    │   ├── tool.ts                # Schema 驱动的 Tool 定义与参数校验封装
    │   ├── queue.ts               # Steering（中途纠偏）与 Follow-up 队列
    │   └── agent-loop.ts          # AsyncGenerator 驱动的多轮推理与工具调度引擎
    ├── session/                   # 树状 Append-only 会话持久化与上下文裁剪
    │   ├── types.ts               # 带 id / parentId 的 SessionEntry 节点定义
    │   ├── store.ts               # SessionStore 接口（可插拔 Memory / JSONL / SQLite）
    │   ├── jsonl-store.ts         # 单文件 JSONL 树状读写与 leaf→root 回溯
    │   └── compactor.ts           # 上下文超限时的摘要压缩（生成 Compaction 节点）
    ├── tools/                     # Pi 极简四件套（不内置 MCP，保持低 Token 开销）
    │   ├── read.ts                # 按行号分页读取文件
    │   ├── write.ts               # 创建/覆写文件
    │   ├── edit.ts                # 精准局部替换（唯一匹配校验）
    │   └── bash.ts                # 子进程执行、流式输出与进程组级联终止
    ├── extensions/                # 插件与钩子体系（权限审批、日志、自定义工具都在此层）
    │   ├── types.ts               # 类型安全的 Hook EventMap 与 ExtensionAPI
    │   ├── registry.ts            # 扩展注册、优先级排序与异常隔离
    │   └── builtin/
    │       └── approval.ts        # 示例扩展：拦截危险 bash 命令要求确认
    └── surfaces/                  # 交互入口（与核心引擎完全解耦）
        ├── cli.ts                 # 极简终端 REPL（支持 Ctrl+C 中断与运行中 Steering）
        └── server.ts              # 可选：Headless HTTP/SSE 服务，方便后续接 Web UI
```

---

## 二、核心接口定义

下面 5 组接口刻意覆盖了写 Agent Harness 最高频的 TS 工程能力：**可辨识联合类型（Discriminated Unions）、Schema 驱动类型推导、AsyncGenerator 事件流、AbortSignal 传播、以及映射类型事件总线**。

### 1. 厂商无关的消息与流式协议 (`src/ai/types.ts`)

支持在同一个会话中随时切换 Anthropic / OpenAI / 本地模型，前提是内部消息格式与厂商解耦：

```typescript
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; content: string; isError: boolean };

export type Message =
  | { role: "user"; content: ContentBlock[]; timestamp: number }
  | { role: "assistant"; content: ContentBlock[]; model: string; usage?: TokenUsage; timestamp: number };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
}

export type LLMStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_call_complete"; id: string; name: string; input: Record<string, unknown> }
  | { type: "message_done"; message: Extract<Message, { role: "assistant" }> }
  | { type: "error"; error: Error };

export interface LLMProvider {
  readonly name: string;
  stream(params: {
    model: string;
    systemPrompt: string;
    messages: Message[];
    tools: JSONSchemaToolDef[];
    signal: AbortSignal;
  }): AsyncIterable<LLMStreamEvent>;
}

export interface JSONSchemaToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
```

### 2. Schema 驱动的工具契约 (`src/core/tool.ts`)

Pi 原版使用 TypeBox 搭配 AJV 做运行时校验；这里用 Zod 演示同样思路——写一份 Schema，同时拿到**编译期入参推导、运行时校验和 JSON Schema 导出**：

```typescript
import { z } from "zod";

export interface ToolContext {
  readonly cwd: string;
  readonly signal: AbortSignal;
  /** 用于向 CLI/UI 实时推送 bash 等长耗时工具的增量输出 */
  onProgress?: (chunk: string) => void;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  details?: Record<string, unknown>;
}

export interface AgentTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchema;
  execute(args: z.infer<TSchema>, ctx: ToolContext): Promise<ToolResult>;
}

/** 工厂函数：让 TS 自动从 parameters 推断 execute 中 args 的精确类型 */
export function defineTool<TSchema extends z.ZodTypeAny>(
  tool: AgentTool<TSchema>
): AgentTool<TSchema> {
  return tool;
}
```

### 3. 核心事件流与 Steering 控制面 (`src/core/types.ts`)

Agent Loop 不直接打印控制台，而是向外产出强类型事件流；同时暴露 `steer()`（中途打断并跳过剩余工具调用）与 `followUp()`（当前轮次结束后自动衔接）两个队列接口：

```typescript
export type AgentEvent =
  | { type: "turn_start"; turnId: string }
  | { type: "llm_event"; event: LLMStreamEvent }
  | { type: "tool_start"; toolUseId: string; name: string; input: Record<string, unknown> }
  | { type: "tool_progress"; toolUseId: string; chunk: string }
  | { type: "tool_end"; toolUseId: string; name: string; result: ToolResult; durationMs: number }
  | { type: "steered"; skippedToolIds: string[]; message: string }
  | { type: "turn_end"; reason: "completed" | "aborted" | "max_turns" | "error" };

export interface AgentRuntime {
  /** 驱动一次完整的“推理 -> 工具执行 -> 再推理”循环 */
  run(prompt: string, signal?: AbortSignal): AsyncGenerator<AgentEvent, void, void>;
  /** 运行中插入纠偏指令：当前工具结束后跳过未执行的工具，直接进入下一轮 LLM 推理 */
  steer(text: string): void;
  /** 排队指令：等本轮任务彻底完成后自动发起下一轮 */
  followUp(text: string): void;
  /** 立即中断当前 LLM 请求或正在运行的子进程 */
  abort(): void;
}
```

### 4. 树状 Append-only 会话模型 (`src/session/types.ts`)

所有历史追加写入同一个 `.jsonl` 文件，每个节点通过 `id` 和 `parentId` 串成一棵树。回退或分叉（Branching）永远不删旧数据，只需把当前 `leafId` 指向历史节点即可：

```typescript
interface BaseEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly timestamp: number;
}

export type SessionEntry =
  | (BaseEntry & { type: "message"; message: Message })
  | (BaseEntry & { type: "compaction"; summary: string; compactedUpToId: string })
  | (BaseEntry & { type: "branch_label"; label: string });

export interface SessionStore {
  append(entry: SessionEntry): Promise<void>;
  getAll(): Promise<SessionEntry[]>;
  /** 从指定叶子节点沿 parentId 回溯到根节点（或最近的 compaction 节点），线性化为 LLM 上下文 */
  buildContext(leafId: string): Promise<Message[]>;
  /** 切换当前活跃分支指针 */
  checkout(entryId: string): Promise<void>;
}
```

### 5. 类型安全的扩展钩子总线 (`src/extensions/types.ts`)

将权限弹窗、上下文注入、自定义命令全部外置为 Extension。用 `ExtensionEventMap` 结合泛型 `K extends keyof ExtensionEventMap`，保证外部开发者写钩子时参数与返回值全部受编译器检查：

```typescript
export interface ExtensionEventMap {
  before_llm_call: {
    payload: { systemPrompt: string; messages: Message[] };
    result: { systemPrompt?: string; messages?: Message[] } | void;
  };
  before_tool_call: {
    payload: { toolName: string; input: Record<string, unknown> };
    /** 返回 block 即可在不改动核心循环的情况下实现人工审批或安全拦截 */
    result: { action: "allow" } | { action: "block"; reason: string } | void;
  };
  after_tool_result: {
    payload: { toolName: string; result: ToolResult };
    result: { result?: ToolResult } | void;
  };
}

export type HookHandler<K extends keyof ExtensionEventMap> = (
  payload: ExtensionEventMap[K]["payload"]
) => Promise<ExtensionEventMap[K]["result"]> | ExtensionEventMap[K]["result"];

export interface ExtensionAPI {
  on<K extends keyof ExtensionEventMap>(event: K, handler: HookHandler<K>): () => void;
  registerTool(tool: AgentTool): void;
}

export type NanoPiExtension = (api: ExtensionAPI) => void | Promise<void>;
```

---

## 三、后端视角必须注意的 4 个 TS 运行时深坑

1. **中途 Steering 或 Abort 时的协议自洽**：如果模型单次返回了 3 个 `tool_use`，执行完第 1 个时用户触发了 `steer()` 或 `abort()`，不能直接丢弃后 2 个工具然后塞入新用户消息——主流 LLM 接口严格要求每个 `tool_use` 必须配对一个 `tool_result`。必须在循环里为被跳过的 `toolUseId` 自动补齐合成结果（如 `isError: true, content: "Skipped due to user steering"`），否则下一轮请求直接报 400。
2. **Bash 子进程的孤儿进程泄漏**：在 Node/Bun 中用 `spawn` 执行命令时，收到 `AbortSignal` 后如果只杀子进程本身，命令内部派生出的孙进程（如 `npm test` 或后台服务）会继续滞留后台。需要设置 `detached: true`，在 `signal.addEventListener("abort", ...)` 里调用 `process.kill(-child.pid, "SIGKILL")` 杀掉整个进程组，并做输出字节截断防 OOM。
3. **JSONL 写入并发与半行崩溃**：单会话并发追加或进程强杀可能留下半截 JSON 行。写入层要维护简单的串行写队列（Promise 链即可），读取反序列化时对最后一行做容错校验；`buildContext` 遇到 `compaction` 节点时即刻终止向根回溯，把摘要拼在最前面，既保留完整审计树，又保证 Prompt Cache 前缀稳定。
4. **用 `tsconfig.json` 立住工程护栏**：务必开启：
   - `"strict": true`
   - `"noUncheckedIndexedAccess": true`（强制检查数组和字典下标可能为 `undefined`，消灭大量运行时空指针）
   - `"verbatimModuleSyntax": true`（强制 `import type`，避免 ESM 构建期把类型当值导入报错）

---

## 四、分阶段实现清单（预计 3–4 周，每天 1–2 小时）

> 注：原分享页面中的交互式清单卡片为跨域 iframe 未渲染，此处依据上述架构与 4 阶段节奏整理为可直接勾选的实操清单。

### Phase 1：最小可运行骨架（AI 适配层 + 基础 Loop + CLI）
- [x] 初始化 `nano-pi` 工程（Bun 或 Node 22+ + pnpm），配置严格模式 `tsconfig.json`
- [x] 实现 `src/ai/types.ts` 与 `src/ai/provider.ts` 统一协议
- [x] 实现至少一个流式适配器（`openai.ts` 或 `anthropic.ts`），支持 SSE 解析与 `AbortSignal` 中断
- [x] 实现 `src/core/tool.ts`（Zod Schema 校验 + JSON Schema 导出）
- [x] 实现基础 `src/core/agent-loop.ts`（单轮/多轮推理 → 工具调用 → 结果回传）
- [x] 实现极简 `src/surfaces/cli.ts`，支持流式打印与 `Ctrl+C` 中断

### Phase 2：极简四件套工具 + Steering 控制面
- [x] 实现 `src/tools/read.ts`（按行号分页读取与超长截断）
- [x] 实现 `src/tools/write.ts`（创建/覆写文件与安全路径检查）
- [x] 实现 `src/tools/edit.ts`（唯一匹配校验的精准局部替换）
- [x] 实现 `src/tools/bash.ts`（`detached: true` 进程组清理、流式 `onProgress` 回调与输出字节截断）
- [x] 实现 `src/core/queue.ts`，在 `agent-loop.ts` 中接入 `steer()` 与 `followUp()`
- [x] 补齐 Steering/Abort 中途打断时的合成 `tool_result` 协议自洽逻辑并编写单元测试

### Phase 3：树状会话持久化与上下文压缩
- [x] 实现 `src/session/types.ts` 与 `src/session/store.ts` 接口
- [x] 实现 `src/session/jsonl-store.ts`（串行写队列、半行崩溃容错、`leaf -> root` 路径回溯与 `checkout` 分支切换）
- [x] 实现 `src/session/compactor.ts`（Token 阈值触发摘要压缩，追加 `compaction` 节点而不删旧历史）
- [x] 保证静态 System Prompt 与工具定义前缀在多轮调用中字节级不可变，验证 Prompt Cache 命中

### Phase 4：插件扩展体系与 Headless 服务化
- [x] 实现 `src/extensions/types.ts` 与 `src/extensions/registry.ts`（类型安全钩子总线、优先级与异常隔离）
- [x] 实现 `src/extensions/builtin/approval.ts`（拦截危险 `bash` 命令并挂起等待人工审批）
- [x] 在 CLI 中支持分支查看/回退与动态加载外部扩展
- [x] （可选）实现 `src/surfaces/server.ts`（Headless HTTP/SSE 控制面，解耦引擎与 Web UI）

---

## 后续扩展路线（V2）

Phase 1–4 完成后，后续 **Phase 5 – Phase 9**（动态插件 + Skills、手写 stdio MCP 客户端、子 Agent 委派与只读并发、多会话与 Web/SSE 异步审批挂起、可观测性与 Trajectory Evals）的详细方案见：[tau-v2-roadmap.md](./tau-v2-roadmap.md)。
