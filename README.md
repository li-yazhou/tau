# nano-pi

A minimal, strictly-typed TypeScript Agent Harness inspired by Pi (**减法设计、单脊柱分层、树状持久化、强扩展面**).

## Tech Stack

- **Runtime**: Node.js 24+ (ESM)
- **Package Manager**: pnpm
- **Language**: TypeScript (`strict` + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`)
- **Validation**: Zod
- **Dev & Test**: `tsx` + `vitest`

## Project Structure

```plaintext
nano-pi/
├── docs/                          # 设计方案与学习指南
│   ├── architecture.md
│   ├── nano-pi-design.md
│   ├── nano-pi-v2-roadmap.md
│   └── ts-agent-learning-guide.md
└── src/
    ├── ai/                        # 厂商无关的模型协议与流式适配
    ├── core/                      # 核心 Agent Loop、工具契约与队列控制面
    ├── session/                   # 树状 Append-only 会话持久化与上下文压缩
    ├── tools/                     # 极简四件套工具（read / write / edit / bash）
    ├── extensions/                # 类型安全插件与钩子体系
    └── surfaces/                  # 交互入口（CLI / Headless Server）
```

## Quick Start

```bash
pnpm install
pnpm typecheck
pnpm test
```

See [docs/nano-pi-design.md](./docs/nano-pi-design.md) for the full architecture and phased implementation checklist.
