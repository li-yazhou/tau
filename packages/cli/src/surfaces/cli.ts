import { basename, resolve } from "node:path";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import {
  appendProjectMemory,
  composeSystemPromptWithSections,
  DynamicExtensionManager,
  ExtensionRegistry,
  formatContextBudgetReport,
  getTauErrorCode,
  JsonlSessionStore,
  listBackups,
  loadProjectContext,
  restoreBackup,
  SessionCompactor,
  SessionTracer,
  TAU_VERSION,
  TauAgent,
  warmupBashAstParser,
  type AgentPrompt,
  type AgentTool,
  type ApprovalOutcome,
  type ApprovalRequest,
  type ExecutionMode,
} from "@tau/core";
import {
  buildPromptWithImageMentions,
  createAskUserTool,
  createBashTool,
  createDefaultCommandExecutor,
  createJitiModuleLoader,
  createLoadSkillTool,
  createSubagentTool,
  createTodoWriteTool,
  createToolResultExternalizer,
  createWebSearchProvider,
  createWebTools,
  discoverSkills,
  editTool,
  formatTodoChecklist,
  globTool,
  grepTool,
  McpManager,
  readTool,
  resolveRuntimeConfig,
  TodoStore,
  writeTool,
  type AskUserRequest,
  type AskUserResponse,
} from "@tau/agent";
import { resolveTauRepoRoot } from "../runtime-paths.js";
import { formatCliUnifiedDiff, renderStartupBanner, supportsColor } from "./banner.js";

const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const RESET = "\x1b[0m";

export interface InteractiveCliOptions {
  readonly cwd?: string;
  readonly mode?: ExecutionMode;
  readonly model?: string;
  readonly sessionFile?: string;
  readonly plain?: boolean;
}

export async function runInteractiveCli(options: InteractiveCliOptions = {}): Promise<void> {
  // Warm up Bash WASM grammar in background so the first bash evaluation has near-zero latency
  void warmupBashAstParser().catch(() => {});
  const cwd = resolve(options.cwd ?? process.cwd());
  const repoRoot = resolveTauRepoRoot();
  let runtime: ReturnType<typeof resolveRuntimeConfig>;
  try {
    runtime = resolveRuntimeConfig({
      cwd,
      ...(repoRoot ? { fallbackEnvDirs: [repoRoot] } : {}),
      onRetry: ({ attempt, maxRetries, delayMs, error, profile }) => {
        output.write(
          `\n${YELLOW}[LLM retry (${profile}) ${attempt}/${maxRetries} in ${delayMs}ms]${RESET} ${DIM}${error.message}${RESET}\n`
        );
      },
      onWarning: (message) => {
        output.write(`${YELLOW}${message}${RESET}\n`);
      },
    });
  } catch (err) {
    console.error(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}`);
    process.exit(1);
  }

  const sessionPath = resolve(
    cwd,
    options.sessionFile ??
      process.env["TAU_SESSION_FILE"] ??
      process.env["NANO_PI_SESSION_FILE"] ??
      ".tau/session.jsonl"
  );
  const sessionStore = new JsonlSessionStore(sessionPath, {
    attachments: runtime.attachments,
  });

  const baseSystemPrompt =
    "You are tau, a concise and pragmatic personal coding & learning assistant. You have access to read, glob, grep, write, edit, bash, and delegate_explore tools in the current workspace. Prefer glob/grep over bash for file and code search, use delegate_explore for broad read-only codebase investigations, inspect files before editing, keep changes minimal, and report results accurately. Safety policy: physical file deletion is permanently forbidden—never attempt rm, unlink, rmdir, or git clean; if a file needs to be deleted, instruct the user to delete it manually.";

  const compactor = new SessionCompactor({
    provider: runtime.compactModel.provider,
    model: runtime.compactModel.model,
    ...(runtime.compactModel.reasoningEffort
      ? { reasoningEffort: runtime.compactModel.reasoningEffort }
      : {}),
  });
  const tracer = new SessionTracer({
    sessionId: "cli",
    model: runtime.defaultModel.model,
    traceFilePath: resolve(cwd, ".tau", "traces.jsonl"),
  });
  const extensions = new ExtensionRegistry({
    onHookError: (event, err) => {
      output.write(
        `\n${RED}[extension error in ${event}]${RESET} ${err instanceof Error ? err.message : String(err)}\n`
      );
    },
    onWarning: (message) => {
      output.write(`${YELLOW}[extension warning]${RESET} ${message}\n`);
    },
  });
  const extensionManager = new DynamicExtensionManager(cwd, extensions, {
    moduleLoader: createJitiModuleLoader(),
    onWarning: (filePath, message) => {
      output.write(`${YELLOW}[extension warning: ${filePath}]${RESET} ${message}\n`);
    },
    onError: (filePath, err) => {
      output.write(
        `${RED}[extension load failed: ${filePath}]${RESET} ${err instanceof Error ? err.message : String(err)}\n`
      );
    },
  });
  await extensionManager.loadAll();

  const mcpManager = new McpManager(extensions, {
    onWarning: (message) => {
      output.write(`${YELLOW}${message}${RESET}\n`);
    },
    onError: (serverName, err) => {
      output.write(
        `${RED}[mcp connect failed: ${serverName}]${RESET} ${err instanceof Error ? err.message : String(err)}\n`
      );
    },
  });
  await mcpManager.loadFromConfig(cwd);

  let projectContext = loadProjectContext(cwd);
  let skillRegistry = discoverSkills(cwd);
  const skillToolHolder: { dispose: (() => void) | null } = { dispose: null };

  const syncSkillTool = async (): Promise<void> => {
    skillToolHolder.dispose?.();
    skillToolHolder.dispose = null;
    if (skillRegistry.list().length > 0) {
      const loadSkillTool = createLoadSkillTool(() => skillRegistry);
      skillToolHolder.dispose = await extensions.useScoped((api) => {
        api.registerTool(loadSkillTool);
      });
    }
  };
  await syncSkillTool();

  const buildSystemPrompt = () =>
    composeSystemPromptWithSections({
      basePrompt: baseSystemPrompt,
      projectContext,
      skillsIndex: skillRegistry.buildPromptIndex(),
    });

  let rl: readline.Interface | null = null;
  let isRunningTurn = false;
  let abortRequested = false;
  let rawModeSuspended = false;

  const suspendRawMode = (): void => {
    if (input.isTTY && isRunningTurn && !rawModeSuspended) {
      rawModeSuspended = true;
      input.setRawMode(false);
      rl?.resume();
    }
  };

  const restoreRawMode = (): void => {
    if (input.isTTY && isRunningTurn && rawModeSuspended) {
      rawModeSuspended = false;
      rl?.pause();
      input.setRawMode(true);
      input.resume();
    }
  };

  const executor = createDefaultCommandExecutor({
    onFallbackWarning: (msg) => {
      output.write(`${YELLOW}${msg}${RESET}\n`);
    },
  });
  const searchProvider = createWebSearchProvider({
    onWarning: (msg) => {
      output.write(`${YELLOW}${msg}${RESET}\n`);
    },
  });
  const todoStore = new TodoStore();

  const requestCliAskUser = async (req: AskUserRequest): Promise<AskUserResponse> => {
    suspendRawMode();
    try {
      if (!rl) {
        return { cancelled: true };
      }
      output.write(`\n${CYAN}[QUESTION]${RESET} ${req.question}\n`);
      if (req.options && req.options.length > 0) {
        for (let idx = 0; idx < req.options.length; idx++) {
          output.write(`  ${YELLOW}${idx + 1}.${RESET} ${req.options[idx]}\n`);
        }
      }
      const hint =
        req.options && req.options.length > 0
          ? req.allowFreeText
            ? `  Choose [1-${req.options.length}] or type an answer (empty to cancel): `
            : `  Choose [1-${req.options.length}] (empty to cancel): `
          : `  Your answer (empty to cancel): `;
      const raw = await rl.question(hint);
      const trimmedAnswer = raw.trim();
      if (!trimmedAnswer) {
        return { cancelled: true };
      }
      if (req.options && req.options.length > 0 && /^\d+$/.test(trimmedAnswer)) {
        const chosenIndex = Number.parseInt(trimmedAnswer, 10) - 1;
        const chosen = req.options[chosenIndex];
        if (chosen !== undefined) {
          return { answer: chosen, cancelled: false };
        }
        if (!req.allowFreeText) {
          return { cancelled: true };
        }
      }
      if (!req.allowFreeText && req.options && !req.options.includes(trimmedAnswer)) {
        return { cancelled: true };
      }
      return { answer: trimmedAnswer, cancelled: false };
    } finally {
      restoreRawMode();
    }
  };

  const cliTools = [
    readTool,
    globTool,
    grepTool,
    writeTool,
    editTool,
    createBashTool({ executor }),
    createTodoWriteTool({ store: todoStore }),
    createAskUserTool({ onAsk: requestCliAskUser }),
    createSubagentTool({
      provider: runtime.exploreModel.provider,
      model: runtime.exploreModel.model,
      ...(runtime.exploreModel.reasoningEffort
        ? { reasoningEffort: runtime.exploreModel.reasoningEffort }
        : {}),
      readonlyTools: [readTool, globTool, grepTool],
    }),
    ...createWebTools(searchProvider),
  ];

  const useColor = supportsColor(output.isTTY);

  const requestCliApproval = async (req: ApprovalRequest): Promise<ApprovalOutcome> => {
    suspendRawMode();
    try {
      const tag = req.riskLevel === "write" ? "WRITE APPROVAL" : "EXEC APPROVAL";
      const bodyPreview = req.diff
        ? formatCliUnifiedDiff(req.diff, { color: useColor, indent: "    " })
        : `${DIM}${req.details
            .split("\n")
            .map((detailLine) => `    ${detailLine}`)
            .join("\n")}${RESET}`;
      const promptLine = req.grantKey
        ? `  Allow? [y] once / [s] session (${CYAN}${req.grantKey}${RESET}) / [N] deny: `
        : `  Allow this action once? [y/N] `;
      if (!rl) {
        return "deny";
      }
      const answer = await rl.question(
        `\n${RED}[${tag}]${RESET} ${YELLOW}${req.summary}${RESET}\n` +
          `  Reason: ${DIM}${req.reason}${RESET}\n` +
          `${bodyPreview}\n` +
          promptLine
      );
      const normalized = answer.trim().toLowerCase();
      if (normalized === "y" || normalized === "yes") {
        return "allow_once";
      }
      if (
        req.grantKey &&
        (normalized === "s" || normalized === "session" || normalized === "a" || normalized === "always")
      ) {
        output.write(`${GREEN}[Granted for session: ${req.grantKey}]${RESET}\n`);
        return "allow_session";
      }
      return "deny";
    } finally {
      restoreRawMode();
    }
  };

  const initialSystemPrompt = buildSystemPrompt();
  const initialModel = options.model ? runtime.models.resolve(options.model) : runtime.defaultModel;
  const agent = new TauAgent({
    ...initialModel,
    cwd,
    tools: cliTools,
    ...(options.mode ? { mode: options.mode } : {}),
    sessionStore,
    compactor,
    pruner: {
      externalizer: createToolResultExternalizer(cwd),
    },
    extensions,
    security: {
      onApproval: requestCliApproval,
    },
    systemPrompt: initialSystemPrompt.prompt,
    systemPromptSections: initialSystemPrompt.sections,
  });

  await agent.loadSession();
  if (!options.model) {
    const recordedModel = await agent.getRecordedModelChange();
    if (recordedModel?.profile && runtime.models.has(recordedModel.profile)) {
      try {
        const restored = runtime.models.resolve(recordedModel.profile);
        await agent.switchModel({ ...restored, persist: false });
        tracer.setModel(restored.model);
      } catch {
        // Keep default profile if recorded profile is currently unavailable
      }
    }
  } else {
    tracer.setModel(initialModel.model);
  }

  rl = readline.createInterface({ input, output });
  const rlCloseController = new AbortController();
  rl.once("close", () => {
    rlCloseController.abort();
  });
  const pipedLineIterator = !input.isTTY ? rl[Symbol.asyncIterator]() : null;

  const onSigInt = (): void => {
    if (isRunningTurn) {
      if (!abortRequested) {
        abortRequested = true;
        output.write(`\n${YELLOW}[Aborting current turn...]${RESET}\n`);
        agent.abort();
      }
    } else {
      output.write("\nBye!\n");
      rl?.close();
      void mcpManager.closeAll().finally(() => {
        process.exit(0);
      });
    }
  };
  rl.on("SIGINT", onSigInt);
  process.on("SIGINT", onSigInt);

  const activeState = agent.getModelState();
  const activeProfileMeta = activeState.profile
    ? runtime.models.getProfile(activeState.profile)
    : undefined;

  output.write(
    renderStartupBanner({
      version: TAU_VERSION,
      model: activeState.model,
      ...(activeState.profile ? { profile: activeState.profile } : {}),
      ...(activeProfileMeta?.baseUrl ? { baseUrl: activeProfileMeta.baseUrl } : {}),
      tools: agent.getActiveToolNames(),
      sandbox: executor.name,
      sessionPath,
      messageCount: agent.getMessages().length,
      instructionCount: projectContext.instructionFiles.length,
      skillCount: skillRegistry.list().length,
      extensionCount: extensionManager.list().length,
      mcpCount: mcpManager.list().length,
      color: supportsColor(output.isTTY),
    })
  );

  try {
    while (true) {
      let line: string;
      try {
        if (pipedLineIterator) {
          const next = await pipedLineIterator.next();
          if (next.done) {
            break;
          }
          line = next.value;
        } else {
          if (rlCloseController.signal.aborted) {
            break;
          }
          const promptPrefix =
            agent.getMode() === "plan"
              ? `${YELLOW}you[plan]> ${RESET}`
              : `${CYAN}you> ${RESET}`;
          line = await rl.question(promptPrefix, {
            signal: rlCloseController.signal,
          });
        }
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed === "/exit" || trimmed === "/quit") {
        break;
      }
      if (trimmed === "/plan") {
        agent.setMode("plan");
        output.write(
          `${YELLOW}Switched to PLAN mode (read-only).${RESET} ${DIM}Writes, edits, non-readonly bash, and outbound web tools are blocked. Use /code to resume editing.${RESET}\n`
        );
        continue;
      }
      if (trimmed === "/code") {
        agent.setMode("code");
        output.write(
          `${GREEN}Switched to CODE mode.${RESET} ${DIM}Normal L1/L2 approval workflow restored.${RESET}\n`
        );
        continue;
      }
      if (trimmed === "/mode" || trimmed.startsWith("/mode ")) {
        const arg = trimmed.slice("/mode".length).trim().toLowerCase();
        if (!arg) {
          const cur = agent.getMode();
          const badge = cur === "plan" ? `${YELLOW}plan (read-only)${RESET}` : `${GREEN}code${RESET}`;
          output.write(`Current mode: ${badge} ${DIM}(use /plan or /code to switch)${RESET}\n`);
        } else if (arg === "plan" || arg === "code") {
          agent.setMode(arg);
          output.write(
            `${arg === "plan" ? YELLOW : GREEN}Switched to ${arg.toUpperCase()} mode.${RESET}\n`
          );
        } else {
          output.write(`${RED}Unknown mode "${arg}". Expected "code" or "plan".${RESET}\n`);
        }
        continue;
      }
      if (trimmed === "/todos") {
        const items = todoStore.getItems();
        if (items.length === 0) {
          output.write(`${DIM}(no todo items yet; agent updates this via todo_write)${RESET}\n`);
        } else {
          output.write(`${GREEN}${formatTodoChecklist(items)}${RESET}\n`);
        }
        continue;
      }
      if (trimmed === "/backups" || trimmed.startsWith("/backups ")) {
        const rawLimit = trimmed.slice("/backups".length).trim();
        const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
        if (rawLimit && (!Number.isFinite(limit) || limit <= 0)) {
          output.write(`${RED}Usage: /backups [limit]${RESET}\n`);
          continue;
        }
        const backups = await listBackups(cwd, limit);
        if (backups.length === 0) {
          output.write(`${DIM}(no backups found in .tau/backups/)${RESET}\n`);
        } else {
          output.write(`${GREEN}Pre-write backups (${backups.length}, newest first):${RESET}\n`);
          for (const b of backups) {
            const ts = new Date(b.createdAt).toLocaleString();
            output.write(
              `  - ${CYAN}${b.id}${RESET}  ${b.targetPath} ${DIM}(${b.sizeBytes} B · ${ts})${RESET}\n`
            );
          }
          output.write(`${DIM}Use "/undo" to restore the latest backup or "/undo <id>" for a specific snapshot.${RESET}\n`);
        }
        continue;
      }
      if (trimmed === "/undo" || trimmed.startsWith("/undo ")) {
        const requestedId = trimmed.slice("/undo".length).trim() || undefined;
        try {
          const res = await restoreBackup(cwd, requestedId);
          const safetyHint = res.safetyBackup
            ? ` ${DIM}(safety backup saved: ${res.safetyBackup.id})${RESET}`
            : "";
          output.write(
            `${GREEN}Restored ${res.targetPath}${RESET} from ${CYAN}${res.restoredId}${RESET}${safetyHint}\n`
          );
        } catch (err) {
          output.write(
            `${RED}Undo failed:${RESET} ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
        continue;
      }
      if (trimmed === "/history") {
        output.write(
          `${DIM}Messages in context: ${agent.getMessages().length} | leaf: ${agent.getLeafId()?.slice(0, 8) ?? "none"}${RESET}\n`
        );
        continue;
      }
      if (trimmed === "/model" || trimmed.startsWith("/model ")) {
        const requested = trimmed.slice("/model".length).trim();
        if (!requested) {
          const current = agent.getModelState();
          const profiles = runtime.models.listProfiles();
          output.write(`${GREEN}Model profiles (${profiles.length}):${RESET}\n`);
          for (const p of profiles) {
            const isActive =
              current.profile ? p.name === current.profile : p.model === current.model;
            const marker = isActive ? `${GREEN}*${RESET}` : " ";
            const tags: string[] = [];
            if (p.adapter === "pi-ai") tags.push("pi-ai");
            if (p.isDefault) tags.push("default");
            for (const role of p.roles) tags.push(`role:${role}`);
            if (p.reasoningEffort) tags.push(`effort:${p.reasoningEffort}`);
            if (p.vision === false) tags.push("no-vision");
            if (!p.ready) tags.push("missing-key");
            const tagStr = tags.length > 0 ? ` ${DIM}[${tags.join(", ")}]${RESET}` : "";
            output.write(
              `  ${marker} ${CYAN}${p.name}${RESET}  ${p.model} ${DIM}(${p.provider})${RESET}${tagStr}\n`
            );
          }
          output.write(
            `  ${DIM}Routing: explore=${runtime.exploreModel.profile} (${runtime.exploreModel.model}), compact=${runtime.compactModel.profile} (${runtime.compactModel.model})${RESET}\n`
          );
          if (runtime.config.sources.length > 0) {
            output.write(`  ${DIM}Config: ${runtime.config.sources.join(" -> ")}${RESET}\n`);
          } else {
            output.write(
              `  ${DIM}Tip: add profiles in .tau/config.json or ~/.tau/config.json; switch with "/model <profile>"${RESET}\n`
            );
          }
          continue;
        }
        try {
          const resolved = runtime.models.resolve(requested);
          await agent.switchModel(resolved);
          tracer.setModel(resolved.model);
          const effortTag = resolved.reasoningEffort ? `, effort=${resolved.reasoningEffort}` : "";
          output.write(
            `${GREEN}Switched model to ${CYAN}${resolved.profile}${RESET} ${DIM}(${resolved.providerLabel}/${resolved.model}${effortTag})${RESET}\n`
          );
        } catch (err) {
          output.write(
            `${RED}Failed to switch model:${RESET} ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
        continue;
      }
      if (trimmed === "/context") {
        const report = agent.inspectContextBudget(tracer);
        const state = agent.getModelState();
        output.write(
          `${GREEN}Context window budget${RESET} ${DIM}(${state.model}${state.profile ? ` [${state.profile}]` : ""})${RESET}:\n`
        );
        for (const ctxLine of formatContextBudgetReport(report).split("\n")) {
          output.write(`  ${DIM}${ctxLine}${RESET}\n`);
        }
        continue;
      }
      if (trimmed === "/stats") {
        output.write(`${GREEN}Session observability stats:${RESET}\n`);
        for (const statLine of tracer.formatStatsSummary().split("\n")) {
          output.write(`  ${DIM}${statLine}${RESET}\n`);
        }
        continue;
      }
      if (trimmed === "/tools") {
        const activeTools = new Map<string, AgentTool>();
        for (const tool of cliTools) {
          activeTools.set(tool.name, tool);
        }
        for (const tool of extensions.getRegisteredTools()) {
          activeTools.set(tool.name, tool);
        }
        for (const tool of activeTools.values()) {
          output.write(`${YELLOW}${tool.name}${RESET}: ${DIM}${tool.description}${RESET}\n`);
        }
        continue;
      }
      if (trimmed === "/skills") {
        const skills = skillRegistry.list();
        if (skills.length === 0) {
          output.write(`${DIM}(no skills found in .tau/skills/)${RESET}\n`);
        } else {
          output.write(`${GREEN}Discovered skills (${skills.length}):${RESET}\n`);
          for (const skill of skills) {
            output.write(
              `  - ${CYAN}${skill.name}${RESET}: ${skill.description} ${DIM}(${skill.filePath})${RESET}\n`
            );
          }
        }
        continue;
      }
      if (trimmed === "/extensions") {
        const loaded = extensionManager.list();
        if (loaded.length === 0) {
          output.write(`${DIM}(no dynamic extensions loaded from .tau/extensions/)${RESET}\n`);
        } else {
          output.write(`${GREEN}Loaded dynamic extensions (${loaded.length}):${RESET}\n`);
          for (const ext of loaded) {
            output.write(`  - ${CYAN}${ext.name}${RESET} ${DIM}(${ext.filePath})${RESET}\n`);
          }
        }
        continue;
      }
      if (trimmed === "/mcp") {
        const servers = mcpManager.list();
        if (servers.length === 0) {
          output.write(
            `${DIM}(no MCP servers connected; configure stdio or http servers in .tau/mcp.json)${RESET}\n`
          );
        } else {
          output.write(`${GREEN}Connected MCP servers (${servers.length}):${RESET}\n`);
          for (const srv of servers) {
            const ver = srv.serverInfo?.version ? ` v${srv.serverInfo.version}` : "";
            const extras: string[] = [`${srv.tools.length} tool(s)`];
            if (srv.resources.length > 0) extras.push(`${srv.resources.length} resource(s)`);
            if (srv.prompts.length > 0) extras.push(`${srv.prompts.length} prompt(s)`);
            output.write(
              `  - ${CYAN}${srv.name}${RESET}${DIM}${ver} [${srv.transport}: ${srv.endpoint}] (${extras.join(", ")})${RESET}\n`
            );
            for (const toolName of srv.tools) {
              output.write(`      • ${YELLOW}${toolName}${RESET}\n`);
            }
            for (const promptDef of srv.prompts) {
              const desc = promptDef.description ? ` — ${promptDef.description}` : "";
              output.write(`      ◇ prompt:${CYAN}${promptDef.name}${RESET}${DIM}${desc}${RESET}\n`);
            }
          }
        }
        continue;
      }
      if (trimmed === "/reload") {
        await extensionManager.reloadAll();
        await mcpManager.reload(cwd);
        projectContext = loadProjectContext(cwd);
        skillRegistry = discoverSkills(cwd);
        await syncSkillTool();
        const nextPrompt = buildSystemPrompt();
        agent.setSystemPrompt(nextPrompt.prompt, nextPrompt.sections);
        output.write(
          `${GREEN}Reloaded:${RESET} ${extensionManager.list().length} extension(s), ` +
            `${mcpManager.list().length} MCP server(s), ` +
            `${skillRegistry.list().length} skill(s), ` +
            `${projectContext.instructionFiles.length} instruction file(s)` +
            `${projectContext.memoryNotes ? ", project memory loaded" : ""}\n`
        );
        continue;
      }
      if (trimmed === "/remember") {
        if (!projectContext.memoryNotes) {
          output.write(
            `${DIM}(.tau/memory.md is empty; use "/remember <note>" to save a persistent project note)${RESET}\n`
          );
        } else {
          output.write(`${GREEN}Project memory (${projectContext.memoryFilePath}):${RESET}\n`);
          output.write(`${projectContext.memoryNotes}\n`);
        }
        continue;
      }
      if (trimmed.startsWith("/remember ")) {
        const note = trimmed.slice("/remember ".length).trim();
        if (!note) {
          output.write(`${DIM}Usage: /remember <note>${RESET}\n`);
          continue;
        }
        try {
          const saved = await appendProjectMemory(cwd, note);
          projectContext = loadProjectContext(cwd);
          const nextPrompt = buildSystemPrompt();
          agent.setSystemPrompt(nextPrompt.prompt, nextPrompt.sections);
          output.write(`${GREEN}Saved memory to ${saved.filePath}:${RESET} ${saved.entry}\n`);
        } catch (err) {
          output.write(
            `${RED}Failed to save memory:${RESET} ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
        continue;
      }
      if (trimmed === "/grants") {
        const activeGrants = agent.getSessionGrants().list();
        if (activeGrants.length === 0) {
          output.write(`${DIM}(no active session grants; L3 red lines remain permanently forbidden)${RESET}\n`);
        } else {
          output.write(`${GREEN}Active session grants (${activeGrants.length}):${RESET}\n`);
          for (const key of activeGrants) {
            output.write(`  - ${CYAN}${key}${RESET}\n`);
          }
          output.write(`${DIM}Use "/grants clear" to revoke all. L3 red lines are never grantable.${RESET}\n`);
        }
        continue;
      }
      if (trimmed === "/grants clear") {
        const count = agent.getSessionGrants().size;
        agent.getSessionGrants().clear();
        output.write(`${GREEN}Cleared ${count} session grant(s).${RESET}\n`);
        continue;
      }
      if (trimmed === "/tree") {
        const entries = await sessionStore.getAll();
        if (entries.length === 0) {
          output.write(`${DIM}(empty session)${RESET}\n`);
          continue;
        }
        const activeLeaf = agent.getLeafId();
        for (const e of entries) {
          const marker = e.id === activeLeaf ? `${GREEN}*${RESET}` : " ";
          const parentShort = e.parentId ? e.parentId.slice(0, 8) : "root    ";
          const preview =
            e.type === "message"
              ? `${e.message.role}: ${e.message.content
                  .map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
                  .join(" ")
                  .replace(/\s+/g, " ")
                  .slice(0, 60)}`
              : e.type === "compaction"
                ? `[COMPACTION] ${e.summary.replace(/\s+/g, " ").slice(0, 60)}`
                : e.type === "model_change"
                  ? `[MODEL] ${e.profile ? `${e.profile} (${e.model})` : e.model}`
                  : `[LABEL] ${e.label}`;
          output.write(`${marker} ${CYAN}${e.id.slice(0, 8)}${RESET} <- ${DIM}${parentShort}${RESET} ${preview}\n`);
        }
        continue;
      }
      if (trimmed.startsWith("/checkout ")) {
        const prefix = trimmed.slice("/checkout ".length).trim();
        const entries = await sessionStore.getAll();
        const matches = entries.filter((e) => e.id.startsWith(prefix));
        if (matches.length !== 1 || !matches[0]) {
          output.write(
            `${RED}Expected exactly 1 entry matching "${prefix}", found ${matches.length}.${RESET}\n`
          );
          continue;
        }
        await agent.checkout(matches[0].id);
        output.write(
          `${GREEN}Checked out ${matches[0].id.slice(0, 8)}${RESET} (${agent.getMessages().length} messages in context)\n`
        );
        continue;
      }
      if (trimmed === "/compact") {
        output.write(`${DIM}Compacting session...${RESET}\n`);
        const compacted = await agent.compactNow();
        if (!compacted) {
          output.write(`${DIM}Nothing to compact.${RESET}\n`);
        } else {
          output.write(
            `${GREEN}Compacted into ${compacted.id.slice(0, 8)}${RESET} (${agent.getMessages().length} message in context)\n`
          );
        }
        continue;
      }
      if (trimmed === "/help") {
        output.write(`${GREEN}Built-in commands:${RESET}\n`);
        output.write(
          `  /plan  /code  /mode  /model [profile]  /context  /stats  /compact\n` +
            `  /backups [n]  /undo [id]  /grants [clear]  /todos  /tree  /checkout <id>\n` +
            `  /remember [note]  /skills  /mcp  /reload  /history  /exit\n`
        );
        const extCommands = extensions.getRegisteredCommands();
        if (extCommands.length > 0) {
          output.write(`${GREEN}Extension commands (${extCommands.length}):${RESET}\n`);
          for (const cmd of extCommands) {
            const usage = cmd.usage ? ` ${cmd.usage}` : "";
            output.write(`  /${CYAN}${cmd.name}${RESET}${DIM}${usage}${RESET} — ${cmd.description}\n`);
          }
        }
        continue;
      }

      let effectiveInput = trimmed;
      if (trimmed.startsWith("/")) {
        const spaceIdx = trimmed.indexOf(" ");
        const rawCmd = spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx);
        const cmdArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
        const extCmd = extensions.getCommand(rawCmd);
        if (extCmd) {
          const cmdResult = await extensions.executeCommand(
            extCmd.name,
            cmdArgs,
            agent.getCommandContext()
          );
          if (cmdResult.error) {
            output.write(`${RED}${cmdResult.error}${RESET}\n`);
            continue;
          }
          if (cmdResult.output) {
            output.write(`${cmdResult.output}\n`);
          }
          if (cmdResult.prompt && cmdResult.prompt.trim().length > 0) {
            effectiveInput = cmdResult.prompt;
          } else {
            continue;
          }
        }
      }

      const promptWithImages = buildPromptWithImageMentions(effectiveInput, {
        cwd,
        attachments: runtime.attachments,
      });
      if (promptWithImages.errors.length > 0) {
        for (const errMsg of promptWithImages.errors) {
          output.write(`${RED}[image error] ${errMsg}${RESET}\n`);
        }
        continue;
      }
      if (promptWithImages.images.length > 0) {
        const names = promptWithImages.images
          .map((img) => img.sourcePath ?? img.attachmentId ?? img.mimeType)
          .join(", ");
        output.write(`${DIM}[attached ${promptWithImages.images.length} image(s): ${names}]${RESET}\n`);
      }
      const agentPrompt: AgentPrompt =
        promptWithImages.images.length > 0 ? promptWithImages.blocks : effectiveInput;

      isRunningTurn = true;
      abortRequested = false;
      rawModeSuspended = false;
      let printedThinkingHeader = false;
      let printedTextHeader = false;

      // Keep TTY in raw mode during a turn so Ctrl+C (\x03) is captured in-process
      // instead of sending OS SIGINT to parent pnpm/tsx wrappers and killing the REPL.
      const onRawData = (chunk: Buffer | string): void => {
        if (rawModeSuspended) return;
        const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (str.includes("\x03")) {
          onSigInt();
        }
      };
      if (input.isTTY) {
        rl.pause();
        input.setRawMode(true);
        input.resume();
        input.on("data", onRawData);
      }

      try {
        for await (const event of agent.run(agentPrompt)) {
          tracer.observe(event);
          switch (event.type) {
            case "turn_start":
              printedThinkingHeader = false;
              printedTextHeader = false;
              break;
            case "llm_event": {
              const ev = event.event;
              if (ev.type === "thinking_delta") {
                if (!printedThinkingHeader) {
                  output.write(`${DIM}[thinking] `);
                  printedThinkingHeader = true;
                }
                output.write(ev.delta);
              } else if (ev.type === "text_delta") {
                if (printedThinkingHeader && !printedTextHeader) {
                  output.write(`${RESET}\n`);
                }
                if (!printedTextHeader) {
                  printedTextHeader = true;
                }
                output.write(ev.delta);
              } else if (ev.type === "error") {
                const code = getTauErrorCode(ev.error);
                const tag = code ? `LLM Error · ${code}` : "LLM Error";
                output.write(`\n${RED}[${tag}] ${ev.error.message}${RESET}\n`);
              }
              break;
            }
            case "tool_start":
              output.write(
                `\n${YELLOW}[tool:${event.name}]${RESET} ${DIM}${JSON.stringify(event.input)}${RESET}\n`
              );
              break;
            case "tool_progress":
              output.write(`${DIM}${event.chunk}${RESET}`);
              break;
            case "tool_end":
              output.write(
                `${DIM}[tool:${event.name} done in ${event.durationMs}ms${event.result.isError ? " (error)" : ""}]${RESET}\n`
              );
              if (event.name === "todo_write" && !event.result.isError) {
                const items = todoStore.getItems();
                if (items.length > 0) {
                  output.write(`${CYAN}${formatTodoChecklist(items)}${RESET}\n`);
                }
              }
              break;
            case "steered":
              output.write(`\n${YELLOW}[steered] skipped ${event.skippedToolIds.length} tool(s)${RESET}\n`);
              break;
            case "turn_end":
              if (printedThinkingHeader && !printedTextHeader) {
                output.write(RESET);
              }
              output.write("\n");
              if (event.reason === "aborted") {
                output.write(`${YELLOW}[Turn aborted]${RESET}\n`);
              } else if (event.reason === "max_turns") {
                output.write(`${YELLOW}[Stopped: reached maxTurns]${RESET}\n`);
              } else if (event.reason === "doom_loop") {
                output.write(`${RED}[Stopped: doom-loop circuit breaker triggered]${RESET}\n`);
              }
              break;
          }
        }
      } finally {
        if (input.isTTY) {
          input.off("data", onRawData);
          input.setRawMode(false);
          rl.resume();
        }
        isRunningTurn = false;
        abortRequested = false;
        rawModeSuspended = false;
      }
    }
  } finally {
    await tracer.flush();
    await mcpManager.closeAll();
    skillToolHolder.dispose?.();
    extensionManager.unloadAll();
    rl.off("SIGINT", onSigInt);
    process.off("SIGINT", onSigInt);
    rl.close();
  }
}

const selfPath = fileURLToPath(import.meta.url);
const selfBase = basename(selfPath);
const isDirectExecution =
  (selfBase === "cli.ts" || selfBase === "cli.js") &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === selfPath;

if (isDirectExecution) {
  void runInteractiveCli();
}
