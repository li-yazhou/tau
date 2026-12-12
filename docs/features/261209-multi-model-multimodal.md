# 特性设计：多模型底座、配置体系与多模态输入

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-09 |
| **状态** | `Done`（`v0.3.0` 核心能力 A · Step 1 + Step 2 已完成） |
| **对应知识层** | L2（多厂商 AI 适配与多模态）+ L6（配置与运行时路由） |
| **涉及包** | `@tau/ai`、`@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/web` |
| **关联文档** | [roadmap.md](../roadmap.md) · [261209-monorepo-workspace.md](./261209-monorepo-workspace.md) |

---

## 1. 背景与目标

当前 Tau 仅依赖手写 `OpenAIProvider` 与 `.env` 中的单个 `TAU_PROVIDER` / `TAU_MODEL`，存在 4 个明显局限：
1. 无法在会话中动态切换模型（`/model`）或调整思考强度（`reasoningEffort`）；
2. `delegate_explore` 子 Agent 与 `SessionCompactor` 摘要强制复用昂贵主模型，无法做轻重模型分级路由；
3. 仅支持纯文本 `ContentBlock`，无法输入报错截图、架构图或设计稿；
4. 扩展 Gemini / DeepSeek / OpenRouter / 本地 Ollama 等厂商需手写维护各家差异补丁。

**本特性目标**：在 `@tau/ai` 引入 `pi` 同源的 **`pi-ai`** 作为多厂商适配器（保留手写 `OpenAIProvider` 作为学习对照与零外部依赖兜底），建立分层 `tau.config.json` 配置体系，并全链路打通多模态图片与轻重模型路由。

---

## 2. 核心设计

### 2.1 `@tau/ai` 协议扩展与 `pi-ai` 适配
- **保留现有 `LLMProvider` 抽象**：`TauAgent` 不直接耦合 `pi-ai`；新增 `PiAiProvider`（`packages/ai/src/adapters/pi-ai.ts`）实现 `LLMProvider`，将 `pi-ai` 的统一流式事件映射为 Tau 的 `StreamEvent`（含 `text_delta`、`thinking_delta`、`tool_call_*`、`usage`、`done`）。
- **多模态内容块扩展**：在 `ContentBlock` 中新增图片块：
  ```typescript
  export interface ImageBlock {
    readonly type: "image";
    readonly mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
    readonly data: string; // base64（序列化落盘时可存本地相对路径引用避免撑爆 JSONL）
    readonly sourcePath?: string;
  }
  ```
- **思考强度透传**：在 `StreamParams` 新增可选 `reasoningEffort?: "low" | "medium" | "high"`。

### 2.2 分层配置体系（`tau.config.json`）
- 加载优先级：**命令行参数 / 环境变量 > 项目级 `.tau/config.json` > 用户级 `~/.tau/config.json` > 内置默认**（Zod 严格校验）。
- 支持命名 **Model Profiles** 与角色路由：
  ```json
  {
    "defaultProfile": "main",
    "routing": {
      "explore": "fast",
      "compact": "fast"
    },
    "profiles": {
      "main": { "adapter": "pi-ai", "provider": "deepseek", "model": "deepseek-reasoner", "reasoningEffort": "medium" },
      "fast": { "adapter": "openai", "provider": "ollama-cloud", "model": "deepseek-v4.1-flash:1017" }
    }
  }
  ```
- 严守安全红线：API Key 仍只通过环境变量或 `.env` 读取，配置文件仅引用 `apiKeyEnv` 名称，禁止明文落盘密钥。

### 2.3 运行时 `/model` 切换与多模态输入入口
- `TauAgent` 支持运行时切换 `model` / `provider` / `reasoningEffort`，并在 `JsonlSessionStore` 中记录元数据变更节点（不破坏树状历史）；
- **CLI / TUI**：支持 `/model` 查看/交互选择 Profile、`/model <name>` 快速切换；支持在输入中以 `@path/to/image.png` 附带工作区图片（经 `PathGuard` 校验 + 大小上限保护）；
- **WebUI / ACP**：同步支持图片附件透传与模型切换。

---

## 3. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **`pi-ai` 接入节奏与双轨策略** | 一步直接全量切 `pi-ai` vs. 分两步先打通配置/多模态再接入 `pi-ai` | **分两步交付（Step 1 `9978c94` → Step 2 `407e934`），保留手写 `OpenAIProvider` 为默认零 SDK 基线，`PiAiProvider` 作为 `adapter: "pi-ai"` 可选多厂商引擎** | Ollama Cloud / DeepSeek 原生兼容 OpenAI 协议，先闭环配置与看图能力再隔离验证 `pi-ai` 事件映射；保留手写适配器便于学习与排障对照 |
| **配置模块分层位置** | 放 `@tau/core` vs. 放 `@tau/agent/src/config/` | **集中于 `@tau/agent/src/config/`，提供统一 `resolveRuntimeConfig()`** | 保持 `@tau/core` 零文件系统/环境变量耦合，同时一次性消除 CLI / Server / ACP / Evals 四处重复的 `TAU_PROVIDER`/`TAU_MODEL` 构造代码 |
| **图片附件存储方式** | Base64 直接内联写进 JSONL vs. 内容寻址外部化 | **内容寻址落盘 `.tau/attachments/<sha256>.<ext>`**（魔数校验 + 5 MB 上限 + 单条最多 4 张 + `PathGuard` 边界校验） | JSONL 与 HTTP Snapshot 仅存轻量引用，调用 LLM 前才按需水合 base64，避免撑爆会话文件与 SSE 帧 |
| **视觉能力默认判定** | 默认禁止图片（要求显式 `vision: true`）vs. 默认允许（仅显式 `vision: false` 拦截） | **未声明 `vision` 时默认允许，仅显式 `vision: false` 在发请求前拦截** | 实测默认联调模型 `deepseek-v4.1-flash:1017` 支持看图，默认允许减少配置心智负担，显式 `vision: false` 仍可精准拦截纯文本模型 |
| **运行时切换边界与压缩兼容** | 允许运行中热切 vs. 仅轮次间隙切换；`read` 工具支持图片 vs. 纯文本 | **仅允许轮次间隙切换（运行中拒绝，WebUI 切换不回写配置文件），落盘 `model_change` 节点；`read` 保持纯文本、`SessionCompactor` 将图片转为 `[image: ...]` 占位文本** | 避免单轮对话中途切模型造成协议不一致；OpenAI `tool` 消息仅接受字符串；占位符保证纯文本轻量 `compact` 模型也能无报错压缩多模态会话 |
| **`reasoningEffort` 透传策略** | 全局默认透传 vs. 仅在 Profile 显式配置时透传 | **仅在 Profile 显式配置时透传** | 避免向不支持 `reasoning_effort` 字段的 OpenAI-compatible 接口发送多余参数导致 400 |

### 落地模块与工程坑点
- **核心模块**：
  - `@tau/ai`：[packages/ai/src/types.ts](../../packages/ai/src/types.ts)、[packages/ai/src/adapters/openai.ts](../../packages/ai/src/adapters/openai.ts)、[packages/ai/src/adapters/pi-ai.ts](../../packages/ai/src/adapters/pi-ai.ts)
  - `@tau/core`：[packages/core/src/session/attachments.ts](../../packages/core/src/session/attachments.ts)、[packages/core/src/session/jsonl-store.ts](../../packages/core/src/session/jsonl-store.ts)、[packages/core/src/core/agent-loop.ts](../../packages/core/src/core/agent-loop.ts)
  - `@tau/agent`：[packages/agent/src/config/](../../packages/agent/src/config/)（`schema.ts` / `loader.ts` / `models.ts` / `runtime.ts` / `images.ts`）
- **关键坑点**：
  - `pi-ai` 间接依赖 `protobufjs`，需在 `pnpm-workspace.yaml` 保持 `allowBuilds.protobufjs: false` 以禁用不必要的构建脚本；
  - `OpenAICompatibleProvider` 必须同时兼容 `delta.reasoning_content` 与 `delta.reasoning`（Ollama Cloud 思考链字段差异）；
  - 多模态验收已通过 Ollama Cloud `deepseek-v4.1-flash:1017` 实机看图回归，单测覆盖见 `packages/ai/tests/pi-ai.test.ts`、`packages/core/tests/multimodal-model.test.ts`、`packages/agent/tests/config-models.test.ts`。

---

## 4. 实现清单

- [x] 在 `@tau/ai` 扩展 `ImageBlock` 与 `reasoningEffort` 类型，更新 `OpenAIProvider` 支持 `image_url`（base64 data URI）与推理强度参数
- [x] （Step 2）在 `@tau/ai` 接入 `@earendil-works/pi-ai` 适配器 `PiAiProvider`（含 `toPiContext` / `fromPiAssistantMessage`、多厂商目录查找与自定义 OpenAI-compatible 端点合成），并在配置体系新增 `adapter: "pi-ai"` 与常用厂商预设（`google` / `groq` / `xai` / `mistral`），补齐单测与 Ollama Cloud 实机流式验证
- [x] 新增 Zod 校验的分层配置加载器（`~/.tau/config.json` + `.tau/config.json` + `.env` 兼容）、`ModelRegistry`、`resolveRuntimeConfig` 与 `routing` 分级路由（拒绝明文密钥，统一替换 CLI / Server / ACP / Evals 四处重复构造逻辑）
- [x] 在 `TauAgent`、`SessionCompactor`、`delegate_explore` 与 `SessionManager` 接入轻重模型路由、运行时模型切换（持久化 `model_change` 节点、重载恢复、`vision: false` 拦截）与图片占位替换
- [x] 在 CLI 新增 `/model` 命令与 `@image` 本地图片挂载校验（`PathGuard` + 魔数 + 5MB 上限 + `.tau/attachments/<sha256>.<ext>` 内容寻址存储），在 `JsonlSessionStore` 落盘剥离 base64 并在读回时自动水合
- [x] 在控制面与 WebUI 新增 `GET /models`、`POST /sessions/:id/model`、`GET /attachments/:id`、模型 Profile 下拉切换与图片粘贴/上传及预览渲染
- [x] 补齐单元测试（配置合并、密钥红线、路由回退、多模态序列化、`AttachmentStore`、`model_change` 持久化、HTTP 端点）并完成 Ollama Cloud `deepseek-v4.1-flash:1017` 实机看图验证
