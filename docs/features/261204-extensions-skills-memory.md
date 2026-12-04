# 特性设计：动态插件加载、Skills 渐进式披露与项目记忆

| 字段 | 内容 |
| :--- | :--- |
| **日期** | 2026-12-04 |
| **状态** | `Done`（已完成） |
| **对应知识层** | L4（上下文与记忆）+ L5（扩展微内核） |
| **预计增量** | ~380 行 |
| **关联文档** | [roadmap.md](../roadmap.md) · [architecture.md](../architecture.md) |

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

## 5. 实现清单

- [x] 实现 `src/skills/types.ts`、`src/skills/loader.ts` 与 `src/skills/index.ts`（轻量 YAML frontmatter 解析 + ASCII 字典序 Prompt 索引生成）
- [x] 实现 `src/tools/skill.ts`（`load_skill` 按需展开 SOP 正文，`readOnly: true` 享 L0 自动放行）
- [x] 实现 `src/session/memory.ts`（向上至 `.git` 根目录自动发现 `AGENTS.md` / `TAU.md` + 读写 `.tau/memory.md` + 缓存友好 `composeSystemPrompt`）
- [x] 增强 `src/extensions/registry.ts`（`unregisterTool` + 可逆隔离 `useScoped` + 初始化抛错自动回滚）并实现 `src/extensions/loader.ts`（`DynamicExtensionManager` 动态扫描 `.tau/extensions/*.{ts,js,mjs}`、异常隔离与热重载）
- [x] 在 `TauAgent` 新增 `setSystemPrompt` / `getActiveToolNames`，并在 CLI、ACP Surface 与 Headless Server 全部接入动态插件、Skills 与项目记忆；CLI 新增 `/skills`、`/extensions`、`/reload`、`/remember [note]` 命令
- [x] 编写单元测试 `tests/skills-memory-loader.test.ts`（10 项用例全绿，全库 50/50 通过）
