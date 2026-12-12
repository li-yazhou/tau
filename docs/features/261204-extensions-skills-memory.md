# 特性设计：动态插件加载、Skills 渐进式披露与项目记忆

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L4（上下文与记忆）+ L5（扩展微内核） |
| **预计增量** | ~380 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) · [v0.2.0 实机验收](../notes/261205-v0.2.0-feature-verification.md) · [261209-cli-acp-remote-mcp.md](./261209-cli-acp-remote-mcp.md) · [261209-extensions-evals-benchmark.md](./261209-extensions-evals-benchmark.md) |

---

## 1. 目标

不修改核心代码，通过本地目录约定动态加载外部 TS/JS 插件，按 **Skills（渐进式披露）** 规范按需加载领域 SOP，并引入现代 Coding Agent 标配的 **项目级指令自动发现（`AGENTS.md` / `TAU.md`）+ 轻量跨会话记忆（`.tau/memory.md`）**。

---

## 2. 新增模块

```plaintext
src/
├── extensions/
│   └── loader.ts            # 扫描 .tau/extensions/*.{ts,js,mjs} 动态 import() 加载与可逆卸载
├── skills/
│   ├── types.ts             # SkillMetadata / LoadedSkill
│   └── loader.ts            # 扫描 .tau/skills/*/SKILL.md，解析 frontmatter 并构建稳定索引
├── session/
│   └── memory.ts            # 向上发现 AGENTS.md / TAU.md + 读写 .tau/memory.md
└── tools/
    └── skill.ts             # load_skill 工具：按名称按需读取 SKILL.md 完整正文
```

---

## 3. 核心接口设计

```typescript
// src/skills/types.ts
export interface SkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
}

// src/extensions/loader.ts
export interface LoadedExtensionHandle {
  readonly name: string;
  readonly filePath: string;
  readonly unload: () => void;
}

// src/session/memory.ts
export interface ProjectContextBundle {
  /** 从 cwd 向上查找到的 AGENTS.md / TAU.md 合并文本（静态前缀，利于 Prompt Cache） */
  readonly projectInstructions: string;
  /** .tau/memory.md 中的跨会话偏好与持久记忆 */
  readonly memoryNotes: string;
}
```

---

## 4. 关键工程细节

- **可逆生命周期与热重载**：Node ESM `import()` 会按 URL 缓存模块；重载插件时先执行旧句柄的 `unload()` 释放已注册钩子，再通过 `pathToFileURL(file).href + "?v=" + mtimeMs` 拉取新版本。
- **Prompt Cache 友好**：`skills/loader.ts` 仅将 `name` + `description` 按字典序拼接为紧凑索引段，连同 `AGENTS.md` 一起拼入静态 System Prompt 前缀，保证多轮与重启后字节级稳定。
- **插件异常隔离**：单个外部插件语法错误或初始化抛错仅输出告警，不影响其余插件与核心启动。

---

## 5. 关键设计决策与取舍

| 决策点 | 备选方案 | 采纳结论 | 决策理由 |
| :--- | :--- | :--- | :--- |
| **Skills 加载模式** | 启动时将全部 `SKILL.md` 正文拼入 System Prompt vs. 渐进式披露（静态索引 + `load_skill` L0 按需展开） | **采纳渐进式披露（无 Skills 时零 Token 开销）** | 避免数十个领域 SOP 常驻膨胀上下文与稀释注意力；`load_skill` 标记 `readOnly: true` 享 L0 自动放行，模型按需读取且不打断推理流 |
| **YAML Frontmatter 解析器** | 引入 `js-yaml` / `gray-matter` 第三方包 vs. 手写轻量零依赖解析器 | **采纳零依赖 `parseSkillFrontmatter`（支持单行、引号与多行块标量）** | `SKILL.md` 元数据仅需 `name` 与 `description`，零依赖满足当时单依赖基线且消除额外解析库体积与风险 |
| **项目指令发现边界与排序** | 仅读当前目录 `AGENTS.md` vs. 从 `cwd` 向上遍历至文件系统根 vs. 止步最近 `.git` 根目录由外到内合并 | **止步最近 `.git` 根目录（无 `.git` 时仅读 `cwd`），由外到内合并 `AGENTS.md` / `TAU.md`，Skills 索引按 ASCII 字典序排列** | 既支持 monorepo 子目录继承仓库根规范，又防止意外读入用户主目录无关文件；确定性排序保证 System Prompt 静态前缀跨轮与重启字节级一致，最大化 Prompt Cache 命中率 |
| **动态插件卸载与错误隔离** | 插件直接向全局 `ExtensionRegistry` 注册（重载难清理、初始化半途报错留脏状态）vs. `useScoped()` 作用域追踪 + 自动回滚 | **采纳 `useScoped()` 可逆作用域与单文件 `try/catch` 隔离** | 重载插件时先精确 `unload()` 释放旧钩子与旧工具，单文件语法或初始化异常时自动回滚其已注册项，不泄漏旧回调、不拖垮主循环 |
| **跨会话记忆形态** | 引入向量库 / 独立记忆服务 vs. 纯文本追加式 `.tau/memory.md` + `/remember` 命令 | **采纳轻量可读的 `.tau/memory.md`（符合 Non-Goals 不做向量 RAG）** | 人类可直接审阅、编辑与 Git 管理，`/remember` 写入后立即刷新 `TauAgent.setSystemPrompt()` 当轮免重启生效 |

### 落地模块与工程坑点
- **核心模块**（初版 `9711378`；当前 Monorepo 路径）：
  - `@tau/core`：[packages/core/src/extensions/loader.ts](../../packages/core/src/extensions/loader.ts)、[packages/core/src/extensions/registry.ts](../../packages/core/src/extensions/registry.ts)、[packages/core/src/session/memory.ts](../../packages/core/src/session/memory.ts)
  - `@tau/agent`：[packages/agent/src/skills/types.ts](../../packages/agent/src/skills/types.ts)、[packages/agent/src/skills/loader.ts](../../packages/agent/src/skills/loader.ts)、[packages/agent/src/tools/skill.ts](../../packages/agent/src/tools/skill.ts)
  - `@tau/cli`：[packages/cli/src/surfaces/cli.ts](../../packages/cli/src/surfaces/cli.ts)、[packages/cli/src/surfaces/acp.ts](../../packages/cli/src/surfaces/acp.ts)、[packages/cli/src/surfaces/server.ts](../../packages/cli/src/surfaces/server.ts)
- **关键坑点与演进校准**：
  - **ESM 模块缓存破除**：原生 `import()` 会按完整 URL 缓存模块，在线将 `.tau/extensions/demo.ts` 从 `v1` 改为 `v2` 并 `/reload` 时，需先执行旧句柄 `unload()` 再附带 `?v=<mtimeMs>&seq=<loadSeq>` 破除缓存，确保旧 `v1` 钩子零残留（已在 [v0.2.0 实机验收 §2](../notes/261205-v0.2.0-feature-verification.md) 验证）；
  - **静态前缀顺序与 Cache 友好**：`composeSystemPrompt` 按“基础系统提示 → `AGENTS.md`/`TAU.md` → Skills 索引 → `.tau/memory.md`”固定段序拼装，确保日常 `/remember` 追加记忆不会令前面的静态指令前缀缓存失效；
  - **后续演进校准**：`v0.3.0` 在 [261209-cli-acp-remote-mcp.md](./261209-cli-acp-remote-mcp.md) 中为 `DynamicExtensionLoaderOptions` 增加抽象 `moduleLoader` 注入点并由 `@tau/agent` 接入 `jiti`（支持打包二进制下零配置 `.ts` 热重载）；在 [261209-extensions-evals-benchmark.md](./261209-extensions-evals-benchmark.md) 中进一步扩展 `registerCommand` 与 Prompt-Cache 友好的 `registerContextProvider`；
  - **单测锚点**：[packages/agent/tests/skills-memory-loader.test.ts](../../packages/agent/tests/skills-memory-loader.test.ts)。

---

## 6. 实现清单

- [x] 实现 `src/skills/types.ts`、`src/skills/loader.ts` 与 `src/skills/index.ts`（轻量 YAML frontmatter 解析 + ASCII 字典序 Prompt 索引生成）
- [x] 实现 `src/tools/skill.ts`（`load_skill` 按需展开 SOP 正文，`readOnly: true` 享 L0 自动放行）
- [x] 实现 `src/session/memory.ts`（向上至 `.git` 根目录自动发现 `AGENTS.md` / `TAU.md` + 读写 `.tau/memory.md` + 缓存友好 `composeSystemPrompt`）
- [x] 增强 `src/extensions/registry.ts`（`unregisterTool` + 可逆隔离 `useScoped` + 初始化抛错自动回滚）并实现 `src/extensions/loader.ts`（`DynamicExtensionManager` 动态扫描 `.tau/extensions/*.{ts,js,mjs}`、异常隔离与热重载）
- [x] 在 `TauAgent` 新增 `setSystemPrompt` / `getActiveToolNames`，并在 CLI、ACP Surface 与 Headless Server 全部接入动态插件、Skills 与项目记忆；CLI 新增 `/skills`、`/extensions`、`/reload`、`/remember [note]` 命令
- [x] 编写单元测试 `tests/skills-memory-loader.test.ts`（10 项用例全绿，全库 50/50 通过）
