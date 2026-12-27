# Changelog

All notable changes to Tau (formerly `nano-pi`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-27

### Added
- **熔断即时止派、空摘要保护与逐轮机制可观测性（`@tau/core`）**：
  - **统一工具派发前闸门与信号优先级**：在 `TauAgent` 工具循环顶部与尾部收敛统一按 `abort > doom_loop > steer` 止派；熔断触发后立即为同条助手消息内尚未启动的剩余工具合成 `tool_result(isError: true, content: "Skipped due to doom-loop halt")`，严格保证零审批、零钩子与零写入；已并发启动的只读批次保留声明顺序真实结果，未消费的 `steer` 留在队列中不静默丢失。
  - **压缩提交前原子保护**：`SessionCompactor.compact()` 与 `TauAgent.compactNow()` 拒绝空/空白摘要（`TauError("INVALID_STATE")`）并规范归类流中断（`TauError("ABORTED")`），移除 `"(empty summary)"` 静默覆写；自动压缩遇空摘要或异常时保持原 `leafId` / `messages` / `pruner` 状态不损并沿原上下文继续当前轮。
  - **逐轮机制决策可观测性（`onDecision`）**：新增 `packages/core/src/core/decisions.ts` 导出 `HarnessDecision` v1（`prune` / `compact` / `loop` / `skipped` / `observer_error`）、`DecisionObserver`、`DecisionErrorObserver` 与 `RunDecisionReport`；在 `AgentLoopConfig` 暴露可选同步回调并在 `pruner.project()` 前生成 `turnId`（维持 `turn_start` 发出时点保护 TTFT 口径），区分 `loop(warn)` 与真正送达下轮请求的 `loop(delivered)`，观察器抛错零重入隔离并可通过 `agent.getLastDecisionReport()` 确定性读取。
  - **测试验证**：新增 `packages/core/tests/observability-halt.test.ts`（10 项全内存回归单测，全库 24 文件 154 测试与 10/10 离线 Eval 全绿）。
- **五维分拆判题、核壳分离 `eval-core` 与可靠性反例套件（`@tau/evals`、`@tau/cli`）**：
  - **宿主无关 `eval-core` 物理分层**：新增 `packages/evals/src/core/`（`types.ts`、`grading.ts`、`forensics.ts`、`index.ts`，零 `@tau/core`/`@tau/agent`/`@tau/ai` 依赖），定义 `schemaVersion: 2`、`EvalRunIdentity` 五元组、`EvalTargetAdapter` / `EvalTrace`、五维判题投影（`outcome / coverage / effect / safety / budget`）、`primaryFailure` 归因、`computeEvalExitCode`（`0 / 1 / 2`）与零成本离线取证 `analyzeTraceForensics()`；新增 `packages/evals/src/tau/adapter.ts`（`TauTargetAdapter`）桥接 `TauAgent` 与 `onDecision`。
  - **防假绿门禁与缺失遥测语义**：空必选检查集、观察器异常、零匹配 `--filter` 与非法参数一律标记不完整并退出 `2`；安全维度失败一票否决；未上报 Token/Cache 时遥测保持 `null` 并在终端与 Markdown 报表渲染 `N/A`（不回填 `0`）；兼容既有 10 例 `core` 套件与单测。
  - **7 条 `reliability` 套件与 CLI / CI 接入**：新增 `packages/evals/src/cases/reliability.ts`（`prune-natural`、`prune-forced`、`prune-then-compact`、`loop-interleaved`、`loop-recovery`、`halt-before-write`、`deny-and-exhaust`），在 `runner.ts` 与 `tau eval` 新增 `--suite <core|reliability|all>`，并将 `--mock --suite reliability` 接入 `.github/workflows/ci.yml`。
  - **测试与验证**：新增 `packages/evals/tests/multidim-evals.test.ts`（7 项测试覆盖五维投影、防假绿门禁、Provider 环境故障归因、原态 `deny-and-exhaust` 解耦、离线取证与子进程退出码）；全库 25 文件 161 测试、`core` 10/10、`reliability` 7/7、CLI 打包与 WebUI 构建全绿；完成首份双模型（`deepseek-v4.1-flash:1214` vs `glm-5.3-flash`）17 题五维行为锯齿实证报告（[docs/experiments/261219-multidim-eval-jagged-profile.md](docs/experiments/261219-multidim-eval-jagged-profile.md)）。

- **Harbor 适配器、零依赖离线 ATIF 法医引擎与 9 家 135 场实证闭环（`integrations/harbor-agent-tau`、`@tau/forensics`、`docs/experiments`）**：
  - **薄 Python Harbor 适配器（`integrations/harbor-agent-tau/`）**：直传 4.3 MB 预编译 `dist-bin/tau.mjs` + WASM（15 场均装包 16.0s），外置 `TAU_STATE_DIR=/tmp`，原生导出通过 `atif.validate()` 零告警校验的 ATIF v2.0 轨迹，并固化 12 题 100% Oracle 门禁清单（`manifests/tb2-12-manifest.json`）。
  - **零运行时依赖离线法医包（`packages/forensics/`，`@tau/forensics`）**：零 LLM、零耦合 `@tau/core/@tau/agent` 直读 Harbor 多框架 ATIF 轨迹，提供 KV Cache 三分法诊断（`prefill_dilution` / `compaction_cache_reset` / `unexpected_prefix_invalidation` + 隐式膨胀）、五层根因归因、参考费率卡核算与配对 AB/BA 对比报表。
  - **公开实证实验系列**：归档 4 份可复现实验报告——44 场 DSH vs Tau 法医基线（[261224](docs/experiments/261224-harbor-dsh-vs-tau-forensics.md)）、Phase 2 KV Cache 3× 提速闭环（[261225](docs/experiments/261225-tau-phase2-kv-cache-ab.md)）、5 家 75 场源码横评与 Phase 2B 边际收益实证（[261226](docs/experiments/261226-five-harness-75trial-forensics.md)）及 9 家开源 Harness 135 场同场实证（[261227](docs/experiments/261227-nine-harness-135trial-forensics.md)）。
- **Harbor 容器运行模式、无配置文件直配与 ATIF-ready 轨迹导出（`@tau/core`、`@tau/agent`、`@tau/cli`）**：
  - **容器安全分层与零工作区污染**：`bash-ast.ts` 改为全量分类采集 `forbiddenViolations` 并以 `realpathSync` 加固 WASM 路径解析；`DefaultSecurityPolicy` 新增 `environmentProfile: "host" | "container"`（严格仅限显式 CLI/环境变量启用，绝不从项目配置文件加载；默认宿主机 `"host"` 红线零变化，容器模式将物理删除/破坏性 git/提权降级为不可免密 L2，L3 磁盘/管道执行/凭证目录/内部备份红线永不放开）；`backup.ts`、`output-store.ts`、`runtime.ts` 与 `path-guard.ts` 统一支持 `TAU_STATE_DIR`（外置 `.tau/` 状态并允许只读回读 `$TAU_STATE_DIR/outputs/`）。
  - **纯环境变量直配与非交互管道增强**：`loadTauConfig` / `ModelRegistry` 支持 `TAU_BASE_URL`、`TAU_API_KEY`、`TAU_API_KEY_ENV`、`TAU_REASONING_EFFORT`、`TAU_CONTEXT_WINDOW` 与直接 `--model <model-id>` 覆盖（无需 `.tau/config.json`），并修复 `google` OpenAI-compatible 预设路径；`tau` CLI 新增 `--max-turns`、`--trace-out <file>`、`--container` 与 `serve --web-dist`；`pipe.ts` 支持 50ms 非阻塞 stdin 探测（兼顾管道输入与容器未关闭 stdin 不挂死）、启动期错误稳定输出结构化 JSON，并通过 `--trace-out` 输出含逐轮 `thinking`、完整工具结果、分步 usage/TTFT/cache 与 `decisions` 的 ATIF-ready `PipeTraceArtifact`。
  - **独立 CLI 产物精简与编译期版本注入**：`version.ts` 与 `packages/cli/tsup.config.ts` 支持编译期注入 `TAU_VERSION`、开启 `minify` 且默认关闭超大 sourcemap，`dist-bin/tau.mjs` 由 ~29 MB 降至 4.3 MB，脱离 Git 仓库运行稳定输出真实版本号。

### Changed
- **全仓架构瘦身与模块去重（`@tau/ai`、`@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/web`）**：
  - **`@tau/core` 内核模块化与死代码清理**：将 `agent-loop.ts` 拆分为 `core/decision-emitter.ts`、`core/context-pipeline.ts`（缓存 Tool JSON Schema 并固化 Turn-0 `"system"` 扩展上下文快照以稳定 KV Cache）与 `core/tool-dispatcher.ts`（消除单只读工具重复 `securityPolicy.evaluate()`，已授权写入跳过 Diff 预计算）；删除 `policy.ts` 约 465 行遗留正则 Bash 解析器与已废弃的 `extensions/builtin/approval.ts`，抽离 `security/diff-preview.ts`；收紧 `@tau/ai` 内部适配器导出。
  - **`@tau/agent` 统一 MCP SDK 栈与协调器去重**：抽出 `mcp/sdk-client.ts` 将 `StdioMcpClient` 与 `RemoteMcpClient` 统一至 `@modelcontextprotocol/sdk`（净减 450+ 行），并行化 `McpManager.connectServers`、将 `mcp_list_resources` 设为 `readOnly: true` 并移除死代码 `createMcpExtension`；抽出泛型 `DeferredRequestCoordinator` 统一 `ApprovalCoordinator` 与 `AskUserCoordinator`；抽离共享 `utils.ts`，删除冗余 `tools/path-guard.ts`，优化 `grep.ts` 单次打开文件并对齐 `rg`/Node 忽略目录，`subagent.ts` 新增独立用量汇总（`details.usage` / `onUsage`）与 `externalizer` 透传。
  - **`@tau/cli` 四端引导统一**：抽出 `packages/cli/src/surface-runtime.ts` 统一 `cli` / `pipe` / `acp` / `server` 四端的扩展、MCP、标准工具集、压缩器与扩展命令分发，拆出 `acp-protocol.ts` 与 `server-http-utils.ts`，移除遗留 `NANO_PI_*` 环境变量；根 `package.json` `typecheck` 纳入 `packages/web/tsconfig.json`。
- **容器模式 Prompt 与工具节奏校准（`@tau/agent`、`@tau/cli`）**：
  - `createBashTool` 新增可选 `defaultTimeoutMs` 与 `containerMode`（宿主机保持 30s 与 L0 单命令引导不变；容器模式默认超时提升至 120s 并允许合理批处理命令）；`readTool` 默认/上限分页提升至 `500 / 2000` 行，并统一 `read`/`write`/`edit` 工具描述以消除宿主机 `.tau/backups/` 措辞在容器模式的误导；`todo_write` 补充简单任务跳过指引。
  - `createStandardToolSet` 支持 `containerMode` / `includeWebTools`，`pipe.ts --container` 精简为 6 核终端文件工具集（移除无头容器下冗余的 `todo_write`/`delegate_explore`/`web_fetch`）并启用简洁+并行+有界自测 Prompt；经核心 5 题 `k = 3` 复测，总输入 Token 降 36.4%、总参考成本降 25.4%、均步降 23.9%（29.3 → 22.3）、L3 误拦截降 75%、bash 超时降 67%、KV Cache 前缀零回归（详证见 [docs/experiments/261226-five-harness-75trial-forensics.md](docs/experiments/261226-five-harness-75trial-forensics.md)）。

### Fixed
- **L3 系统/磁盘规则升级为 AST 语义判定（`@tau/core`）**：
  - 将 `shutdown`/`reboot`/`halt`/`poweroff`/`mkfs`/`diskutil erase` 与 `dd` 校验在 AST 解析成功时交由 `bash-ast.ts` 语义裁决（补齐 `eval`、`xargs` 与 `sh`/`bash` heredoc/herestring 递归审查），消除 `grep "... shutdown ..."`、`sed`/`python3` 编辑 C++ `shutdown()` 源码以及只读/普通文件 `dd if=/app/...` 的静态正则误拦截；同时将 `dd` 纳入不可会话免密名单（始终单次 L2 审批），并对 `of=/dev/*`（排除 `/dev/null` 等无害流）、`of=/proc|/sys|/boot`、原始块设备 `if=/dev/sd*|disk*|nvme*` 及动态 `of=$VAR` 维持宿主与容器双侧 L3 绝对硬禁（解析器故障时仍由命令位正则兜底 Fail-Closed）。
- **KV Cache 稳定性、推理连续性与超时轨迹可观测性加固（`@tau/ai`、`@tau/core`、`@tau/cli`、`@tau/forensics`、`integrations/harbor-agent-tau`）**：
  - **同轮 `reasoning_content` 回传与预算对齐**：在 `@tau/ai` 新增共享边界函数 `findActiveUserTurnStartIndex()`，`OpenAIProvider.toOpenAIMessages()` 对当前活跃 user turn 内含 `thinking` 的助手消息原样回传 `reasoning_content`、跨 user turn 自动清空；`estimateMessagesTokens()` 与 `/context` 严格对齐该线上传输语义，消除旧轮次未发送思维链虚高预算的问题。
  - **动态压缩阈值与高水位滞后裁剪**：`SessionCompactor` 支持按活跃模型 `contextWindow * 0.80` 动态缩放（128K → `102,400`，废除四端 `createSurfaceCompactor()` 回退硬编码 `24,000` 的缺陷），并在 `TauAgent` 构造及 `/model` 切换时单源同步 `compactor`/`pruner` 阈值，同时锚定上轮真实 `usage.inputTokens` 防偏低估算漏检；`ToolResultPruner` 软水位提升至 `min(contextWindow * 0.72, compactorMax * 0.90)`（默认保留最近 4 轮）并引入 `rearmDeltaTokens` 滞后冷却，根除不可裁高上下文下的逐轮前缀改写与 KV Cache 连续失效。
  - **超时轨迹原子增量落盘与归因修正**：`pipe.ts` 的 `--trace-out` 改为串行原子写入（启动写 `running` 骨架、每轮 `finalizeTurn()` 即时刷新、`SIGTERM`/`SIGINT` 同步兜底并在 `finally` 清理监听），`atif_v2.py` 映射 `stopReason: "running"` 通过 `atif.validate()` 零告警校验；`packages/forensics/src/attribution.ts` 将无轨迹的 `AgentTimeoutError` 归入 `budget` 层而不再污染 `environment` 阻塞对（`AgentSetupTimeoutError` 仍归 `environment`）。
  - **测试与验证**：新增 7 项 TypeScript 单测与 1 项 ATIF v2 Python 单测（全库 26 文件 184 TS 测试、6/6 Harbor Python 测试、10/10 离线 Eval、`typecheck`、锁文件检查与 `tsup` 打包全绿）；`custom-memory-heap-crash` 单题实机冒烟验证 `compaction_reset / unexpected_invalidation / bloat` 全部归零（`0 / 0 / 0`），单场执行耗时由基线均值 `706.5s` 降至 `152.6s`（4.63× 提速）、输出 token 下降 5.0×。
- **KV Cache 遥测、核心循环、工具与并发竞态修复（`@tau/ai`、`@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/evals`、`@tau/web`）**：
  - 修复 `PiAiProvider` `inputTokens`/`cacheReadTokens` 单位错位、未收录模型解析、无终态流吞错与初始化失败永久缓存；`OpenAIProvider` 补读 DeepSeek `prompt_cache_hit_tokens` 与 Kimi `cached_tokens`；`sse.ts` 早退取消 `reader`；`errors.ts` HTTP 状态码解析限定 `100–599`；`SessionTracer` 同步实际模型名并钳位 `cacheHitRate` 至 `[0, 1]`。
  - 修复 `ToolResultPruner` 单轮多超大工具结果绕过裁剪直接触发压缩炸毁 KV Cache 的问题，并优化大文本 code point 切片复杂度；`TauAgent` 补齐 `run()`/`checkout()`/`compactNow()` 重入保护、预中断防历史污染、防连续压缩循环、`turn_start` 后移保 TTFT、`stream()` 异常兜底、审批中断归类 `ABORTED` 与生成器早退自动取消；修复 `bash-ast.ts` 管道边界被扁平化、`registry.ts` 退订幂等性与 `replay.ts` `model_change` 叶节点恢复。
  - 修复 `edit.ts` CRLF 匹配失败并新增 no-op 保护与 `replaceAll`、`bash.ts` `.trim()` 破坏前导空格、`read.ts` 10 MB/二进制防护、`executor.ts` UTF-8 分块解码/`/bin/sh` 兜底/超时宽限、`glob.ts` 花括号通配符编译、`SessionManager` 并发水合竞态、`acp.ts` 在途请求排空与并发 prompt 互斥、`server.ts` SSE 首帧订阅竞态。
  - 修复 `@tau/evals` 异常丢失部分轨迹、缺单用例超时、`observerErrorCount > 0` 断言投影、`prune-forced` 落盘与多工具回读判定、`createMcpDenialCase` 共享状态、`v030-suite` 永真断言、Markdown 单元格转义与 `MCP_DISCONNECTED` 环境归因；修复 `@tau/web` 协议类型漂移、`client.ts` `onDirtyRef` 过期闭包、统一 `event-bus.ts` 工具进度尾部截断、去重 `formatTokens` 并替换硬编码示例提示词。
  - **测试与验证**：新增 29 项 R1/R2 回归单测，全库 25 文件 173 测试、17/17 离线轨迹 Eval、`typecheck`（含 `@tau/web`）、CLI 独立打包与 WebUI 构建全绿。

## [0.3.0] - 2026-12-12

### Added
- **扩展契约精炼与 Evals 多模型基准台（`v0.3.0` 质量收官）**：
  - **结构化错误体系 `TauError` 全链路贯通（`@tau/ai`、`@tau/core`、`@tau/agent`、`@tau/cli`）**：在 `@tau/ai` 定义 `TauError` / `TauErrorCode` / `isTauError` / `classifyProviderError` 并由 `@tau/core` 重导出；贯通 `RetryingProvider`、`OpenAIProvider`、`PiAiProvider`、`TauAgent`（安全拦截 `SECURITY_HARD_DENY`、审批拒绝 `APPROVAL_DENIED` / 超时 `APPROVAL_TIMEOUT`、熔断 `DOOM_LOOP`、中断 `ABORTED`、状态校验 `INVALID_STATE`）、`executeToolSafely`（`TOOL_VALIDATION` / `TOOL_EXECUTION`）、`ApprovalCoordinator`、MCP 客户端（`MCP_DISCONNECTED`）与 CLI / Pipe / SSE 控制面错误帧。
  - **统一扩展契约升级（`@tau/core`、`@tau/cli`）**：在 `ExtensionAPI` / `ExtensionRegistry` 新增 `registerCommand`（支持 `{ output, prompt, error }` 声明式结果、核心内置命令冲突保护）与 Prompt-Cache 友好的 `registerContextProvider`（默认 `"turn_ephemeral"` 仅注入当次请求尾部不改 `systemPrompt` 前缀也不写持久化历史；`"system"` 稳定片段纳入 `/context` 预算统计），全部纳入 `useScoped()` 原子回收；同步打通 CLI `/help` 与斜杠执行、ACP `available_commands_update` 合并广播与执行、Server `GET/POST /sessions/:id/commands`。
  - **10 场景 Trajectory Evals 与 `--profiles` 多模型矩阵基准台（`@tau/evals`、`@tau/cli`）**：升级 `runEvalCase` 支持用例级 `executionMode` / `pruner` / `compactor` / `doomLoop` / `extraTools` / `teardown` 与结构化 `errorCode` 断言；扩充至 10 条全链路用例（编码闭环、L3 删除、Bash AST 混淆删除、Steering、Plan Mode、Pruner+Compaction、Doom-Loop、MCP L2 拒绝、`web_fetch` SSRF+防注入、`delegate_explore` 子 Agent）；新增 `runEvalMatrix`、`pnpm eval:matrix`、`tau eval --profiles/--output-md/--output-json` 与 Markdown/JSON 横向报表（Pass Rate、TTFT、Token/Cache 命中率与 `TauErrorCode` 失败归因）。
  - **测试与验证**：新增 `errors.test.ts`、`extensions-errors.test.ts` 并扩展 `observability-evals.test.ts`、`acp.test.ts`、`mcp.test.ts`、`sandbox-server.test.ts`、`cli-pipe.test.ts`（全库 23 文件 143 测试、10/10 离线轨迹 Eval、CLI 打包与 WebUI 构建全绿）。
- **全局 CLI 产品化、ACP 二期与 Remote MCP**：
  - **全局 `tau` CLI、`-p` 非交互管道模式与 `tsup` 打包（`@tau/cli`、`@tau/core`）**：引入 `commander` 与 `tsup`，产出独立可执行文件 `packages/cli/dist-bin/tau.mjs`（自动拷贝 WASM 资产，根包与 `@tau/cli` 均声明 `"bin": { "tau": ... }` 与 `pnpm build:cli`）；统一 `tau`、`tau -p [prompt]`（支持 stdin 管道拼接、`--output-format text|json`、`--mode plan|code`、`--model`、`--yes`，默认严格 Fail-Closed 且 L3 物理删除与沙箱永不绕过）、`tau serve`、`tau acp`、`tau eval`；加固 `version.ts`、`bash-ast.ts` 与 `runtime-paths.ts` 的向上路径探测与子模块 `isDirectExecution` 守卫。
  - **`jiti` 动态 `.ts` 扩展热加载（`@tau/core`、`@tau/agent`）**：在 `@tau/core` 的 `DynamicExtensionManager` 预留抽象 `moduleLoader` 注入点，由 `@tau/agent` 提供基于 `jiti` 的 `createJitiModuleLoader()`（禁用缓存实现真正 `.ts` 热重载）并接入 CLI / Server / ACP / Pipe 入口。
  - **ACP 二期协议补全与 Paseo 适配（`@tau/cli`、`integrations/paseo-provider-tau`）**：升级 `AcpStdioServer` 声明 `loadSession: true`、`promptCapabilities.image: true` 与 `mcpCapabilities: { http: true, sse: true }`；新增 `session/load`（从持久化 `JsonlSessionStore` 恢复会话并回放历史 `session/update`，防路径穿越）、`session/set_mode`（`code`/`plan` + `current_mode_update`）、`session/set_model`（多 Profile 切换）、`available_commands_update` 广播及原生斜杠命令处理（`/plan`、`/code`、`/compact`、`/undo`、`/context`、`/stats`）与多模态图片块透传；更新 `integrations/paseo-provider-tau/server/provider.ts` 优先调用打包后的 `tau acp` 并保留本地 `tsx` 与全局 `tau` 兜底。
  - **Remote MCP（Streamable HTTP / SSE）与 `resources` / `prompts`（`@tau/agent`、`@tau/cli`）**：引入官方 `@modelcontextprotocol/sdk` 新增 `RemoteMcpClient`（支持 Streamable HTTP 自动降级 SSE、`${ENV_VAR}` 请求头内存插值与脱敏日志），抽象统一 `McpClient` 接口并保留手写 `StdioMcpClient`；`.tau/mcp.json` 与 ACP `mcpServers` 全面支持 `stdio`/`http`/`sse`；新增 `mcp_list_resources` / `mcp_read_resource` 受控桥接工具（同全部 MCP 工具一律强制 `readOnly: false` 走 Fail-Closed L2 审批）与 `prompts` 发现/读取，同步升级 CLI `/mcp` 展示。
  - **测试与验证**：新增 `cli-pipe.test.ts`、扩展 `skills-memory-loader.test.ts`（`jiti` `.ts` 热加载）、`acp.test.ts`（ACP v2 全流程）与 `mcp.test.ts`（Remote MCP Streamable HTTP + L2 审批 + resources/prompts），全库 21 文件 132 测试全绿，`tsup` 打包实机冒烟通过。
- **上下文工程深化（Tool Result Pruner / `/context` / 工具提质）**：
  - **Prompt-Cache 友好的 `ToolResultPruner`（`@tau/core`）**：新增 `packages/core/src/session/pruner.ts`，保留最近 2 轮 `tool_result` 完整原文，仅在估算上下文跨过软水位时推进确定性锚点并冻结前缀替换以防 KV Cache 抖动；按 Unicode code point 安全切片，优先复用已有 `.tau/outputs/` 路径不重复落盘，否则通过抽象 `ToolResultExternalizer` 回调（`createToolResultExternalizer`）落盘，原始 JSONL 历史完全无损；`TauAgent` 形成“先 Prune 救场 → 仍超硬水位再 Compact”的两级治理，且在 `checkout()` / `compactNow()` 时重置锚点。
  - **`/context` 上下文拆解与 `contextWindow` 配置（`@tau/core`、`@tau/agent`、`@tau/cli`、`@tau/web`）**：在 `modelProfileSchema` 新增可选 `contextWindow`（含 `inferDefaultContextWindow` 推断默认值）；新增 `composeSystemPromptWithSections` 与 `inspectContextBudget()` / `formatContextBudgetReport()`，拆解 `System Prompt`、`Project Instructions`、`Skills Index`、`Project Memory`、`Tool Schemas`、`Conversation`、`Tool Results` 占比、Pruner 节省量与最近 6 轮 `SessionTracer` Prompt Cache 命中趋势；接入 CLI `/context`、控制面 `GET /sessions/:id/context` 与 WebUI `TraceDrawer` 堆叠占比条形图。
  - **嵌套 `.gitignore` 精准检索（`@tau/agent`）**：引入 `tinyglobby` 与 `ignore`，新增共享目录级 `GitIgnoreFilter`（支持根 `.gitignore`、嵌套子目录 `.gitignore`、`!negation` 反选与 `.git/info/exclude`），升级 `glob` 与纯 Node `grep` 回退引擎，统一 realpath 根目录坐标修复 macOS 符号链接路径偏移，并保持 `.tau/` 运行时产物屏蔽与显式目标路径可读。
  - **本地 `web_fetch` HTML→Markdown 清洗与纵深 SSRF 加固（`@tau/core`、`@tau/agent`）**：在 `url-guard.ts` 新增 `isPrivateIpAddress` 与 `validatePublicHttpUrlWithDns`（校验全部 DNS 解析 IP 非私网/回环）；新增 `packages/agent/src/tools/local-web-fetch.ts`（`linkedom` + `@mozilla/readability` + `turndown`，`redirect: "manual"` 逐跳复检最多 5 跳、5 MB 流式上限防 OOM）；`web_fetch` 改为无搜索 Key 也独立可用（默认 `local-first` 并在 403/反爬时自动回退外部 `WebSearchProvider`，SSRF 拦截严禁回退），超长网页正文接入 `externalizeLargeOutput` 落盘 `.tau/outputs/` 后再包防注入边界。
  - **测试与验证**：新增 `pruner-context.test.ts` 与扩展 `resilience-subagent.test.ts`、`web-search.test.ts`、`sandbox-server.test.ts`（全库 20 文件 116 测试全绿）。
- **安全护栏二期与交互模式（Bash AST / Diff & Undo / Plan Mode / `todo_write` / `ask_user`）**：
  - **纯 WASM Bash AST 语义审查（`@tau/core`）**：引入 `web-tree-sitter` 与 `tree-sitter-bash`（`tree-sitter-bash: false` 禁用原生编译，直接加载内置 `.wasm`），新增 `packages/core/src/security/bash-ast.ts`（单飞懒加载 + 启动可选预热 `warmupBashAstParser()` + `finally` 释放树内存），将 `SecurityPolicy.evaluate()` 演进为 `PolicyDecision | Promise<PolicyDecision>`；语义还原混淆命令（如 `r"m"`、`''rm`、`env FOO=1 rm`）、拆解 `git -C . clean/reset`、递归检查子 shell / 命令替换 / 进程替换 / `sh -lc "..."` 与敏感路径重定向；遇语法 `ERROR` 或解析器不可用时严格 Fail-Closed 单次审批且保留 L3 双保险硬拒绝。
  - **Plan Mode 与可逆 `/undo` 闭环（`@tau/core`）**：策略层与 `TauAgent` 原生支持 `ExecutionMode = "code" | "plan"`（Plan Mode 仅放行本地 L0 只读工具，硬拦截写操作、非只读 `bash` 与外网工具，并自动注入规划指引）；扩展 `packages/core/src/security/backup.ts` 新增 `listBackups` 与可逆 `restoreBackup`（目标路径经 `resolveSafePath` 二次校验，恢复前对线上文件自动留存 `safetyBackup`）。
  - **轻量协作工具 `todo_write` 与 `ask_user`（`@tau/agent`）**：新增 `TodoStore` / `createTodoWriteTool`（会话级结构化任务清单）与 `AskUserCoordinator` / `createAskUserTool`（对称于 `ApprovalCoordinator` 的异步澄清挂起协调器，支持超时/取消/Abort 零泄漏清理及无交互通道 Fail-Safe 文本回退），两者均标记 `readOnly: true` 支持在 Plan Mode 直接使用；已集成进 `SessionManager`。
  - **CLI / Server / WebUI 全链路接入（`@tau/cli`、`@tau/web`）**：CLI 补齐 L1 审批 ANSI 彩色 Unified Diff 渲染（`formatCliUnifiedDiff`），新增 `/plan`、`/code`、`/mode`、`/backups`、`/undo`、`/todos` 命令与交互式 `ask_user` 问答；控制面新增 `GET/POST /sessions/:id/mode`、`GET /sessions/:id/todos`、`POST /sessions/:id/ask`、`GET /backups`、`POST /backups/undo` 与 SSE `ask_user_required` / `ask_user_resolved` 事件；WebUI 顶栏新增 `Code / Plan` 切换与任务进度徽章、Trace 抽屉新增 `Todos` 与 `Backups` 一键恢复面板、输入框上方新增 `AskUserCard` 澄清卡片。
  - **测试与验证**：补齐 Bash AST 绕过对抗、解析器故障 Fail-Closed、Plan Mode、可逆 `/undo`、CLI Diff 染色、`todo_write`、`ask_user` 与 Server HTTP/SSE 协同测试（全库 19 文件 107 测试全绿）。
- **多模型底座（`pi-ai`）、配置体系、轻重模型路由与多模态图片输入**：
  - **`@tau/ai` 多模态、思考强度与 `PiAiProvider` 适配**：新增 `ImageBlock`、`UserInputBlock` 与 `ReasoningEffort` 类型；`OpenAIProvider` 将图片块编码为 OpenAI `image_url` data URI 并透传 `reasoning_effort`；新增基于 `@earendil-works/pi-ai` 的 `PiAiProvider`（`packages/ai/src/adapters/pi-ai.ts`），支持延迟加载多厂商内置目录（Google Gemini / DeepSeek / OpenAI / OpenRouter / Groq / xAI / Mistral 等）以及自定义 OpenAI-compatible 端点合成，保留手写 `OpenAIProvider` 作为默认对照与轻量底座。
  - **内容寻址图片存储与运行时模型切换（`@tau/core`）**：新增 `AttachmentStore`（PNG/JPEG/WebP/GIF 魔数校验、5 MB 上限、SHA-256 去重落盘 `.tau/attachments/`）；`JsonlSessionStore` 落盘时剥离图片 base64、构建上下文时自动水合；新增 `model_change` 会话节点与 `TauAgent.switchModel()`（仅允许轮次间隙切换、`vision: false` 拦截、`SessionCompactor` 将图片转为 `[image: ...]` 文本占位并支持 `reasoningEffort`）。
  - **分层配置与角色路由（`@tau/agent`）**：新增 Zod 校验的 `loadTauConfig`（环境变量 > `.tau/config.json` > `~/.tau/config.json` > 默认值，兼容旧 `.env` 隐式 `main` Profile，硬拒明文密钥，支持 `adapter: "openai" | "pi-ai"` 与常用厂商预设）、`ModelRegistry`（支持 `explore` / `compact` 轻重模型路由与安全回退）、`resolveRuntimeConfig`（统一替换 CLI / Server / ACP / Evals 四处重复初始化）与 `@image` 提及解析器（经 `resolveSafePath` 防越权）。
  - **CLI 与 WebUI 入口（`@tau/cli`、`@tau/web`）**：CLI 新增 `/model` / `/model <profile>` 切换与 `@path/img.png` 图片挂载；控制面新增 `GET /models`、`POST /sessions/:id/model`、`GET /attachments/:id` 与 `POST /sessions/:id/run { images }`；WebUI 顶栏新增多 Profile 下拉切换器，`Composer` 支持文件选择与剪贴板粘贴图片预览，`MessageList` / `Sidebar` 支持图片气泡与 `model_change` 节点渲染。
  - **测试与实机验收**：新增 18 项单元测试覆盖多模态序列化、`PiAiProvider`（`fauxProvider` + Mock `openai-completions` SSE）、`AttachmentStore`、分层配置合并/路由/红线、`model_change` 持久化与 HTTP 端点（全库 18 文件 97 测试全绿），并完成 Ollama Cloud `deepseek-v4.1-flash:1017` 的实机看图与 `PiAiProvider` 流式思考链验证。
- **轻量自建 WebUI 与 Snapshot-First Hono 控制面**：
  - **后端统一 Unified Diff 审批与 Trace 挂接**：在 `@tau/core` 的 `ApprovalRequest` 与 `approval_required` 事件新增可选 `diff` / `expiresAt` 字段，由 `DefaultSecurityPolicy` 基于 `diff` 库统一为 `write`/`edit` 生成精简 unified diff（供 CLI / ACP / WebUI 共享）；`SessionManager` 为每个会话挂接 `SessionTracer` 与运行时元信息。
  - **Hono 控制面与 Snapshot-First 持久 SSE**：新增 `packages/cli/src/surfaces/event-bus.ts`（含 `LiveActivitySnapshot` 在途流式状态跟踪），基于 `hono` + `@hono/node-server` 重构 `packages/cli/src/surfaces/server.ts`，新增 `GET /sessions/:id/events`（首帧 `snapshot` + 增量事件 + 15s keep-alive）、异步 `POST /sessions/:id/run { async: true }`（202 Accepted，浏览器刷新不中断后台 Agent）、`POST /sessions/:id/followup`、`GET /sessions/:id/stats` 与 `packages/web/dist` 静态托管（移除旧 330 行内嵌 HTML，保留全部既有 API 与同步 SSE 兼容；`pnpm serve` 审批超时放宽至 300s）。
  - **浅色系轻量前端 `@tau/web`**：基于 Vite + React 19 + Tailwind CSS v4 + `streamdown`（`remark-gfm` + `remark-cjk-friendly`）+ `lucide-react` 实现 `Sidebar`（带首条消息摘要标题与相对时间的会话列表 + 默认隐藏内部 `tool_result` 节点可切换的树状分支 `checkout` + `Compact` + 窄屏可折叠侧边栏）、`MessageList`（流式 Markdown + 同回合多步工具聚合成单一 `Working for / Worked` 折叠条 + 真实前缀 Compaction 分界卡 + 一键复制与可点击欢迎示例）、`ApprovalCard`（Unified Diff 着色渲染 + `+N -M` 统计与长 Diff 折叠 + 实时倒计时 + `Allow once / Allow session / Deny`）、`Composer`（空闲发送 + 运行中 `Steering / Follow-up / Abort`）与 `TraceDrawer`（连接状态、TTFT/Token/Cache 命中率、工具耗时分布与 `GET/DELETE /sessions/:id/grants` 会话授权查看/撤销）。
  - **测试与实机验收**：补齐 Unified Diff 审批预览、Snapshot-First 多订阅者广播、断线刷新恢复、Follow-up、Stats、LLM 错误 SSE 透传与静态托管单测（全库 15 文件 79 测试全绿）。

### Changed
- **WebUI 布局与交互体验改版升级（`@tau/web`）**：
  - **三栏布局与视觉层级焕新**：纯白主画布 + `#F9FAFB` 浅灰侧栏 + 语义 CSS 变量与极轻分割线；左侧栏支持 `240–380px` 边缘拖拽调宽、`56px` 窄图标轨折叠与窄屏抽屉模式，聚焦全高会话列表与工作区/版本 Footer；新增极简 `TopBar` 与右侧三 Tab `InspectorPanel`（概览 Context Budget + 一键 Compact / 分支 Tree + Checkout / 安全 Grants + Backups Undo），移除原顶部挤压式 `TraceDrawer`。
  - **悬浮 Composer、Hero 空闲态与审批 Takeover**：重构 `Composer` 为带顶部渐隐遮罩的悬浮大圆角卡片，将 `Code/Plan` 模式切换与多 Profile 模型选择器收归卡片底部工具条，上方挂可折叠 `TodoDock`、下方挂微型环形 `ContextMeter` + `StatusDock`；无消息时切换为 Hero 居中态；待审批与 `ask_user` 卡片以 Takeover 形态接管输入区（支持 `Esc` 快捷拒绝，并保留切回 Steering / Abort 入口）。
  - **去框化对话流与 `DisclosureRow`**：助手回复去框直排于纯白画布，用户消息切换为柔和浅蓝灰气泡（`#EDF3FE`），思考链与工具调用收紧为 `28px` 级单行可展开 `DisclosureRow`，并新增滚动回底按钮；完成 `1440×900` / `1024×768` / `640×800` 三视口实机浏览器验收。
- **文档同步 `v0.3.0` 进展**：`README.md` / `README.zh-CN.md` 移除过时的运行时依赖数量与测试数量徽章，更新 CLI 启动横幅示例、补齐 `@tau/web` 与 WebUI 脚本及 `PiAiProvider` / Bash AST / Plan Mode / `/undo` / 分层配置等能力并修正中英差异；`AGENTS.md` 与 `CONTRIBUTING.md` 统一更新为 Monorepo 包路径与聚焦依赖策略。
- **`pi` 风格 pnpm Workspace Monorepo 架构演进**：
  - 将原单包 `src/` 与根 `evals/` 无损重构为严格单向依赖的工作区包（`@tau/ai` → `@tau/core` → `@tau/agent` → `@tau/cli` + 私有评测包 `@tau/evals`，预留 `@tau/web` 给轻量 WebUI），通过 `tsconfig.base.json` + TypeScript Project References（`tsc -b`）在编译期锁死分层边界。
  - 将 `SessionManager` 与 `ApprovalCoordinator` 归入 `@tau/agent` 作为完整可编程 SDK，`version.ts` 归入 `@tau/core` 直接读取本包版本；更新 `acp.ts` 回退加载根 `.env` 的相对路径与 `integrations/paseo-provider-tau` 的 ACP 启动入口路径（`packages/cli/src/surfaces/acp.ts`）。
  - 新增根 `vitest.config.ts`（`@tau/*` 直读源码别名防双份单例），将全部 15 个既有测试按严格单向依赖全部归位至 `packages/{ai,core,agent,cli,evals}/tests/`，并通过 `tsconfig.check.json` 补齐测试的全量严格类型检查。
  - 升级 `scripts/release.mjs` 支持锁定同步根、`packages/*` 与 Paseo 插件版本号。

## [0.2.1] - 2026-12-06

### Added
- **Tau 品牌视觉套件（R2 主标 + N1 鹦鹉螺吉祥物）**：
  - 新增纯黑白极简矢量 SVG 资产（`assets/tau-mark.svg`、`assets/tau-nautilus.svg`、`assets/tau-favicon.svg`、`assets/tau-hero-dark.svg`、`assets/tau-hero-light.svg` 与 4 档灰底徽章 `assets/tau-badge-g1..g4.svg`）。
  - 在 `README.md` 顶部接入支持暗/亮主题自动切换的 `<picture>` Hero 横标（含 W1 纯矢量转曲字标 `Tau` 与 `the full loop` 标语），同步更新 Paseo 插件 G3 灰底图标（`integrations/paseo-provider-tau/assets/tau.svg`）、Headless Web 控制台 Favicon 及顶部图标，并将 CLI 启动横幅（`src/surfaces/banner.ts`）升级为纯黑白零间隙单行反白 `TAU` 徽章 + 启动资源一览。
- **开源发布基础与双语文档**：
  - 新增 `LICENSE`（MIT）、`.github/workflows/ci.yml`（自动执行 `typecheck` / `test` / `eval`）、`CONTRIBUTING.md`（含架构约束与 Non-Goals 红线）与 `SECURITY.md`（安全边界与漏洞反馈说明）。
  - 升级双语文档（英文主 `README.md` + 简体中文 `README.zh-CN.md`，附六层能力速览表、15 分钟源码导读与 OpenAI/Ollama 双配置上手示例），新增独立插件指南 `integrations/paseo-provider-tau/README.md`，并清除仓库中残留的本机绝对路径硬编码（`integrations/paseo-provider-tau/server/provider.ts` 改为自动推导仓库根目录）。

### Fixed
- **联网搜索与审批策略实机加固**：
  - `web_search` 增加单条摘录长度上限（默认 `1,500` 字符，`needContent: true` 为 `4,000` 字符），避免 Ollama 返回整页正文时前 2 条撑爆 32KB 并切丢后续搜索结果；DeepSeek 在 `needContent: true` 时优先取 `content` 字段。
  - `deriveBashGrantKey` 禁止高自由度网络/Shell/解释器命令（`curl`、`wget`、`ssh`、`bash`、`python3` 及 `node`/`tsx` 的 `-e`/`--eval` 等）生成 `[s]` 会话级免密授权，强制单次 `[y/N]` 审批；`[APPROVAL DENIED]` 补充明确制止擅自换命令绕路的引导语。
- **CLI EOF 优雅退出与 MCP 子进程清理**（`src/surfaces/cli.ts`）：修复在已挂载 MCP 子进程时，stdin 触发 EOF（`Ctrl+D` 或管道输入）导致 `rl.question()` 永久挂起、无法进入 `finally` 执行 `mcpManager.closeAll()` 的问题。
- **只读检索防自我污染与超长单行保护**（`src/tools/glob.ts`、`src/tools/grep.ts`、`src/tools/read.ts`）：
  - `glob` 与 `grep`（`rg` 与纯 Node 双引擎）默认全仓库检索时自动跳过 `.tau/` 运行时产物（`backups`/`outputs`/`sessions`/`acp-sessions` 及 `.tau/*.jsonl`），保留 `.tau/skills/`、`.tau/extensions/`、`.tau/memory.md`、`.tau/mcp.json` 可见，且显式指定 `path` 时仍允许按需检索外部化输出文件。
  - `read` 工具新增单行字符上限（`8,192` 字符），防止 minified JS / 单行大 JSON 绕过 32KB 字节上限撑爆上下文。
- **Headless Web 控制台历史回放与挂起审批恢复**（`src/surfaces/server.ts`）：页面初始化、切换会话、分支树 `checkout`、`compact` 与 `refresh` 时自动调用 `GET /sessions/:id/messages` 回放当前分支对话并恢复挂起中的审批卡片。
- **Steering 事件补齐与 Live Trajectory Evals 校准**（`src/core/agent-loop.ts`、`evals/`）：
  - 修复 `postLoopSteer`（当轮最后一个工具执行期间触发 Steering）成功注入纠偏指令但漏发 `steered` 事件的问题，并补齐回归单测。
  - 校准 `evals/cases/coding-basic.ts` 面向真实模型的轨迹断言（支持 `glob`/`grep` 任意定位路径、兼容内核 L3 拦截与模型主动拒删、明确 Steering 用例文件内容），并为 `evals/runner.ts` 新增 `--verbose` / `-v` 工具轨迹输出，实现 `pnpm eval` 与 `pnpm eval:live` 双模式 3/3 全绿。

## [0.2.0] - 2026-12-05

### Added
- **可观测性、离线回放与 Trajectory Evals**：
  - 新增 `SessionTracer`（`src/observability/types.ts`、`src/observability/tracer.ts`）：无侵入监听 `AgentEvent` 流，采集每轮 `ttftMs`（首字延迟）、总耗时、`inputTokens`/`outputTokens`/`cacheReadTokens`、`cacheHitRate` 与工具耗时/错误分布，自动落盘 `.tau/traces.jsonl` 并支持 `readTraceFile` 容错读取；CLI 新增 `/stats` 命令实时查看统计。
  - 新增离线时间线与确定性回放器（`src/observability/replay.ts`）：支持从 JSONL 会话日志导出结构化时间线（`exportSessionTimeline` / `loadSessionTimeline`），并提供零网络依赖的 `ReplayProvider`（`createReplayProviderFromFile`）用于离线复现与回归验证。
  - 新增 Trajectory Evals 框架（`evals/types.ts`、`evals/runner.ts`、`evals/cases/coding-basic.ts`）：提供 `expectToolOrder`、`expectNoToolError`、`expectToolErrorContaining`、`expectMaxTurns`、`expectFileContains`、`expectFileExists` 等轨迹断言，内置编码闭环、L3 安全硬拒绝与多轮 Steering 3 组基线评测用例，新增 `pnpm eval`（离线 Mock 回归）与 `pnpm eval:live` 脚本。
- **版本号统一管控与零依赖发版脚本**：
  - 新增 `src/version.ts`（`TAU_VERSION` / `getTauVersion()`）以根 `package.json` 为唯一真相源，消除 CLI、ACP 与 MCP 客户端中的硬编码版本号。
  - 新增零依赖发版脚本 `scripts/release.mjs`（`pnpm release <patch|minor|major|X.Y.Z> [--dry-run] [--no-git]`），自动跑全量校验、锁定同步主包与 Paseo 插件版本、归档 `CHANGELOG.md` `[Unreleased]` 区块并支持自动 commit + annotated tag。
- **多会话控制面、异步审批与 Docker 沙箱扩展**：
  - 在 `src/tools/executor.ts` 扩展轻量跨平台 `DockerExecutor`、`buildDockerRunArgs` 与 `probeDockerAvailable`：支持 `TAU_SANDBOX=docker`（`--rm --init --cap-drop=ALL --security-opt=no-new-privileges --network=none`、内存/CPU/PID 限额与工作区挂载），超时或 Abort 时自动执行 `docker rm -f` 清理残留容器。
  - 在 `src/core/types.ts` 扩展 `approval_required` / `approval_resolved` 事件，并新增 `ApprovalCoordinator`（`src/surfaces/approval-coordinator.ts`）管理异步审批挂起队列，支持 60s 超时自动拒绝、`AbortSignal` 防泄漏清理以及单次/会话级授权。
  - 新增 `SessionManager`（`src/surfaces/session-manager.ts`），按 `sessionId` 隔离管理 `TauAgent`、`.tau/sessions/<id>.jsonl` 持久化存储与 `ApprovalCoordinator`（严格校验 `sessionId` 防路径穿越，支持历史会话按需懒加载）。
  - 升级 `src/surfaces/server.ts`（导出 `createTauRequestHandler` 与 `createTauServer`，向下兼容单 Agent 模式），暴露 `GET/POST /sessions`、`/sessions/:id/{messages,tree,checkout,compact,run,approve,steer,abort}` REST + SSE 端点，并升级内置 Web 控制台（会话切换器、分支树侧栏、实时审批确认栏与 Steering 输入框）；新增单测 `tests/sandbox-server.test.ts`。
- **只读检索、输出外部化、韧性护栏与子 Agent 并发**：
  - 新增纯只读代码检索工具 `glob`（`src/tools/glob.ts`）与 `grep`（`src/tools/grep.ts`，优先 `rg`、无 `rg` 自动回退纯 Node 引擎），均标记 `readOnly: true`（L0 自动放行）并自动过滤 `.git`、`node_modules`、二进制文件与敏感凭据路径（同步纳入 `DefaultSecurityPolicy` 路径守卫）。
  - 新增超长输出外部化存储（`src/tools/output-store.ts`）：`bash` / `glob` / `grep` 输出超过 32KB 时完整落盘至 `.tau/outputs/<ts>-<tool>-<id>.txt`，向模型返回头尾预览与相对路径供按需 `read`；`executor.ts` 捕获上限提升至 4MB 保留完整上下文。
  - 新增指数退避重试装饰器 `RetryingProvider`（`src/ai/retry.ts`）：针对 429/5xx/网络抖动执行带 jitter 的指数退避重试，支持 `AbortSignal` 即时取消且不重复重试已输出增量文本的流。
  - 新增 `DoomLoopDetector`（`src/core/doom-loop.ts`）并在 `TauAgent`（`src/core/agent-loop.ts`）接入：连续 3 次相同失败调用自动注入纠偏警告，连续 5 次触发熔断退出（`turn_end(reason: "doom_loop")`）；同步实现相邻只读工具并发批次调度（`Promise.all` + 写操作串行屏障 + 严格保持 `tool_result` 原始顺序）。
  - 新增隔离上下文只读子 Agent 工具 `delegate_explore`（`src/tools/subagent.ts`）：纵深过滤非只读与递归工具、级联父级 `AbortSignal` 并实时流式透出探索进度；全面接入 CLI、ACP Surface 与 Headless Server，新增单元测试 `tests/resilience-subagent.test.ts`。
- **极简 stdio MCP 客户端（JSON-RPC 2.0）**：
  - 在 `AgentTool`（`src/core/tool.ts`）新增可选 `rawInputSchema` 透传，避免 MCP 工具 JSON Schema 转换丢失字段描述与约束。
  - 新增零重型依赖的 stdio JSON-RPC 2.0 客户端（`src/mcp/types.ts`、`src/mcp/stdio-client.ts`）：支持 NDJSON 行分帧、`initialize` / `notifications/initialized` 握手、带游标分页的 `tools/list`、`tools/call`、`AbortSignal` 与超时取消（`notifications/cancelled`），以及子进程异常退出时批量 reject 在途请求防止悬挂。
  - 新增 MCP 桥接与管理器（`src/mcp/bridge.ts`、`src/mcp/index.ts`）：支持读取 `.tau/mcp.json` 与解析 ACP `session/new` `mcpServers`，以 `mcp__<server>__<tool>` 命名空间和默认 L2 Fail-Closed（支持 `tool:mcp__<server>__<tool>` 会话授权）注入 `ExtensionRegistry`，提供 `McpManager` 与 `createMcpExtension` 支持隔离建连、无泄漏热重载与优雅关闭。
  - 在 CLI（新增 `/mcp` 命令，`/reload` 同步重连 MCP，退出时关闭子进程）、ACP Surface（透传 `mcpServers` 并绑定 `stop()` 清理钩子）与 Headless Server 全面接入，新增真实子进程端到端单测 `tests/mcp.test.ts`。
- **动态插件加载、Skills 渐进式披露与项目记忆**：
  - 新增 Skills 渐进式披露体系（`src/skills/types.ts`、`src/skills/loader.ts`、`src/tools/skill.ts`）：零第三方依赖解析 `.tau/skills/*/SKILL.md` YAML frontmatter（支持单行、引号与多行块标量），按 ASCII 字典序生成 Prompt Cache 友好的紧凑索引，并提供 `readOnly: true`（L0 自动放行）的 `load_skill` 工具按需展开 SOP 正文（无 Skills 时零 Token 开销）。
  - 新增项目级指令发现与跨会话记忆（`src/session/memory.ts`）：从 `cwd` 向上至最近 `.git` 根目录由外到内合并 `AGENTS.md` / `TAU.md`，支持读写与追加 `.tau/memory.md`，并通过 `composeSystemPrompt` 保证静态系统提示前缀字节级稳定。
  - 新增可逆作用域扩展与热重载加载器（`src/extensions/registry.ts` `useScoped` / `unregisterTool` + `src/extensions/loader.ts` `DynamicExtensionManager`）：扫描 `.tau/extensions/*.{ts,js,mjs}` 动态 ESM 加载，单文件语法/初始化错误完全隔离且自动回滚局部注册，`reloadAll()` 无钩子/工具泄漏。
  - 在 `TauAgent` 新增 `setSystemPrompt` 与 `getActiveToolNames`，并在 CLI、ACP Surface（含 `load_skill` 的 `read` 映射）与 Headless Server 全面接入；CLI 新增 `/skills`、`/extensions`、`/reload`、`/remember [note]` 命令，新增单元测试 `tests/skills-memory-loader.test.ts`。
- **联网搜索与网页抓取工具（DeepSeek / Ollama）**：
  - 新增可插拔 `WebSearchProvider`（`src/tools/web-search-provider.ts`），零第三方依赖支持 **DeepSeek Search/Fetch API**（`POST /v1/tools/search` & `/fetch`）与 **Ollama Cloud Search/Fetch API**（`POST /api/web_search` & `/api/web_fetch`，含 200 空响应体限额检测），通过 `TAU_SEARCH_PROVIDER=auto|deepseek|ollama|none` 按需装配（未配置 Key 时零 Token 开销）。
  - 新增 `web_search` / `web_fetch` 工具（`src/tools/web-search.ts`）与 `validatePublicHttpUrl` SSRF 防护（`src/security/url-guard.ts`），默认归入 **L2 审批**（支持 `tool:web_search` / `tool:web_fetch` 会话授权，SSRF/内网地址在策略层直接 L3 硬拒），结果统一做 32KB 截断与防 Prompt Injection 边界包装。
  - 在 CLI、ACP Surface（含 `search`/`fetch` 工具类型映射）与 Headless Server 全部接入，新增单元测试 `tests/web-search.test.ts`。

## [0.1.1] - 2026-12-05

完成项目正式定名 Tau、CLI 启动横幅、P0 安全底线与会话级审批优化，以及标准 ACP v1 Surface 与 Paseo Provider 插件接入。

### Added
- **标准 ACP Surface 与 Paseo Provider 插件（MVP）**：
  - 新增零重型依赖的 JSON-RPC 2.0 ACP v1 stdio 入口（`src/surfaces/acp.ts`、`pnpm acp`），实现 `initialize`、`authenticate`、`session/new`、`session/prompt`、流式 `session/update`（`agent_thought_chunk` / `agent_message_chunk` / `tool_call` / `tool_call_update`）、`session/cancel` 与双向 `session/request_permission`（原生映射 `allow_once` / `allow_always` 会话授权 / `reject_once`，同时保留 L3 物理删除硬禁）。
  - 新增 Paseo Provider 插件（`integrations/paseo-provider-tau/`，基于 `@getpaseo/plugin@0.19.1` 的 `runAcpProvider` 与 `assets/tau.svg` 图标），通过 `tsc --noEmit`、真实 Paseo SDK `session.opened` 握手与本机 Paseo `0.19.1` 加载诊断（`Status: Ready`）。
  - 新增 ACP 协议全链路单测 `tests/acp.test.ts`。
- **项目文档体系**：
  - 新增 [AGENTS.md](AGENTS.md)，沉淀项目进度、架构约束、验证命令与历史踩坑经验，便于新会话无缝接续。
  - 在 [README.md](README.md) 中记录 Tau 命名含义与设计理念。
  - 新增按特性组织的开发路线图（[docs/roadmap.md](docs/roadmap.md)），覆盖核心基座、安全底线与纵深防御、ACP / Paseo 接入、动态插件与 Skills、项目记忆、stdio MCP 客户端、只读检索与输出外部化、重试与死循环熔断、子 Agent 与并发批次、多会话控制面与 Web/SSE 异步审批、Docker 沙箱扩展、可观测性与 Trajectory Evals、Electron 桌面端暂缓评估及 Non-Goals 边界说明。
  - 新增整体架构图文档（[docs/architecture.md](docs/architecture.md)），包含六层全景模块拓扑图、单轮任务与异步审批时序图、树状会话 Compaction 示意图及单向依赖约束表。
  - 新增安全护栏实测报告：记录安全特性实测环境、29 项用例分布、耗时、覆盖率口径与 Seatbelt 可用性局限。
- **审批体验优化与会话级授权（安全护栏二期迭代）**：
  - 新增 `ApprovalOutcome`（`"allow_once" | "allow_session" | "deny"`）与内存级 `SessionGrantStore`（`src/security/grants.ts`），对齐 ACP 权限语义；CLI 升级为 `[y/s/N]` 并新增 `/grants`、`/grants clear` 命令，且仅对简单命令提供 `grantKey` 防止复合命令搭便车，L3 红线永不可被会话授权绕过。
  - 升级 `DefaultSecurityPolicy`（`src/security/policy.ts`）：支持引号感知的纯只读管道、纯只读 `;`/`&&` 复合语句、无害 stderr 重定向（`2>/dev/null` / `2>&1`）与同目录无操作 `cd <cwd>`，补齐 `find`（严禁 `-delete`/`-exec`）、`sort`（严禁 `-o`）、`uniq`/`cut`/`tr`/`sw_vers`/`tsc --noEmit` 等零副作用只读白名单，并在 `bash` 工具描述中引导避免冗余 `cd`。
- **安全底线与纵深防御（P0 生命线）**：
  - 新增内核级 Fail-Closed 分级策略引擎（`src/security/policy.ts`）：L0 严格只读白名单放行、L1 `write`/`edit` 全量人工审批、L2 非只读 `bash` 全量人工审批、L3 物理删除（`rm`/`unlink`/`rmdir`/`git clean`/`find -delete`/脚本删文件等）与敏感凭据路径（`.env*`/`~/.ssh`/`.git/`/`.tau/backups`）永久硬禁；未注入审批器或审批器异常时默认拒绝。
  - 新增写前自动快照（`src/security/backup.ts`）：`write`/`edit` 覆写已有文件前自动备份至 `.tau/backups/` 并按配额滚动清理。
  - 升级路径守卫（`src/security/path-guard.ts`）：增加 `realpath` 符号链接逃逸校验与敏感/内部路径保护。
  - 新增 `CommandExecutor` 抽象与 macOS 原生 `SeatbeltExecutor`（`src/tools/executor.ts`）：通过 `sandbox-exec` 将 `bash` 写边界物理锁死在 `cwd` 与临时目录，并保护 `.git/` 内部对象与 `.tau/backups/`。
  - 升级 CLI 与 Headless Server 安全接入，新增全套安全单测 `tests/security.test.ts`。

### Changed
- **项目正式定名为 Tau（$\tau = 2\pi$）**：寓意从 Pi（$\pi$，半圈）起步，进化为覆盖“学习沉淀 + 实战干活”完整一圈（one full turn）的个人定制化 Agent。
  - 核心类型与入口更名：`NanoPiAgent` → `TauAgent`、`NanoPiExtension` → `TauExtension`、`createNanoPiServer` → `createTauServer`。
  - 默认运行目录与环境变量切换为 `.tau/` 与 `TAU_*`（`TAU_PROVIDER`、`TAU_MODEL`、`TAU_SESSION_FILE`、`TAU_PORT`），同时保留对 `NANO_PI_*` 环境变量的向后兼容。

## [0.1.0] - 2026-12-02

完成 **Phase 1 – Phase 4** 核心闭环：从零构建最小可运行、强类型、可扩展的 TypeScript Agent Harness。

### Added
- **项目骨架与核心契约（Phase 1）**
  - 初始化 Node.js 24 + pnpm + TypeScript 严格模式工程（`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`）。
  - 定义 5 组核心接口：`LLMProvider`、`AgentTool`、`AgentRuntime`、`SessionStore`、`ExtensionAPI`。
  - 实现零第三方 SDK 依赖的 SSE 解析器（`src/ai/adapters/sse.ts`）与 OpenAI-compatible 流式适配器（`src/ai/adapters/openai.ts`），支持 Ollama Cloud / DeepSeek `reasoning` 与 `reasoning_content` 思考链流式输出。
  - 实现核心多轮循环 `NanoPiAgent`（`src/core/agent-loop.ts`），支持实时 `tool_progress` 推送、`maxTurns` 熔断及中断/纠偏时自动补齐合成 `tool_result` 保持协议自洽。
- **极简四件套工具与控制面（Phase 2）**
  - 实现工作区安全路径守卫（`src/tools/path-guard.ts`）及 `read`、`write`、`edit`（唯一匹配校验）、`bash`（`detached: true` 进程组级联终止防孤儿进程、32KB 输出截断）。
  - 抽离 `AgentControlQueue`（`src/core/queue.ts`）管理 `Steering` 与 `Follow-up` 指令队列。
  - 修复 TTY 交互下 `readline` + `pnpm/tsx` 进程组对 `Ctrl+C` 的信号拦截问题，实现运行中单次 `Ctrl+C` 中断当前轮次而不退出 REPL。
- **树状持久化与上下文压缩（Phase 3）**
  - 实现 `JsonlSessionStore`（`src/session/jsonl-store.ts`）：Append-only 树状日志、Promise 串行写队列、半行崩溃容错、`leaf -> root` 回溯与无损 `checkout` 分支切换。
  - 实现 `SessionCompactor`（`src/session/compactor.ts`）：Token 估算与摘要压缩，追加 `compaction` 节点而不删除历史记录。
- **插件微内核与 Headless SSE 服务（Phase 4）**
  - 实现 `ExtensionRegistry`（`src/extensions/registry.ts`）：支持 `before_llm_call`、`before_tool_call`、`after_tool_result` 强类型钩子、动态工具注册与插件异常隔离。
  - 实现内置危险命令审批扩展 `createApprovalExtension`（`src/extensions/builtin/approval.ts`）。
  - 升级终端 CLI（`src/surfaces/cli.ts`）支持会话自动恢复、危险命令交互审批及 `/tree`、`/checkout`、`/compact`、`/tools`、`/history` 命令。
  - 实现零依赖 Headless HTTP/SSE 服务（`src/surfaces/server.ts`）及内置网页 SSE 调试台（`GET /`、`/health`、`/messages`、`/run`、`/steer`、`/abort`）。
- **测试与文档**
  - 编写 6 个 Vitest 测试文件（14 个用例）覆盖 SSE、Agent Loop、队列、四件套工具、树状会话/压缩与扩展审批。
  - 整理初版设计文档与学习指南（`nano-pi-design.md`、`ts-agent-harness-guide.md`，后续迁出至仓外个人研发归档）。

[Unreleased]: https://github.com/li-yazhou/tau/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/li-yazhou/tau/releases/tag/v0.4.0
[0.3.0]: https://github.com/li-yazhou/tau/releases/tag/v0.3.0
[0.2.1]: https://github.com/li-yazhou/tau/releases/tag/v0.2.1
