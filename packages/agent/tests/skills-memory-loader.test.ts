import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { LLMProvider, LLMStreamEvent, LLMStreamParams, Message } from "@tau/ai";
import {
  appendProjectMemory,
  composeSystemPrompt,
  defineTool,
  discoverProjectInstructions,
  DynamicExtensionManager,
  ExtensionRegistry,
  loadProjectContext,
  readProjectMemory,
  TauAgent,
} from "@tau/core";
import {
  createJitiModuleLoader,
  createLoadSkillTool,
  discoverSkills,
  parseSkillFrontmatter,
} from "@tau/agent";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createRecordingProvider(
  turns: Array<(params: LLMStreamParams) => Extract<Message, { role: "assistant" }>>
): { provider: LLMProvider; calls: LLMStreamParams[] } {
  const calls: LLMStreamParams[] = [];
  let idx = 0;
  const provider: LLMProvider = {
    name: "recording-mock",
    async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
      calls.push(params);
      const factory = turns[idx++];
      if (!factory) {
        throw new Error(`Unexpected extra LLM call #${idx}`);
      }
      const message = factory(params);
      yield { type: "message_done", message };
    },
  };
  return { provider, calls };
}

describe("Skills progressive disclosure (frontmatter, discovery, load_skill)", () => {
  it("parses single-line, quoted, and folded/literal YAML frontmatter", () => {
    const raw = [
      "---",
      'name: "commit-helper"',
      "description: >",
      "  Generate concise Conventional Commits",
      "  messages from staged diffs.",
      "---",
      "",
      "# Commit Helper",
      "1. Run git diff --staged",
    ].join("\n");

    const parsed = parseSkillFrontmatter(raw);
    expect(parsed.name).toBe("commit-helper");
    expect(parsed.description).toBe(
      "Generate concise Conventional Commits messages from staged diffs."
    );
    expect(parsed.body).toBe("# Commit Helper\n1. Run git diff --staged");
  });

  it("handles markdown files without frontmatter gracefully", () => {
    const parsed = parseSkillFrontmatter("# Plain Skill\nDo the thing.");
    expect(parsed.name).toBeUndefined();
    expect(parsed.description).toBeUndefined();
    expect(parsed.body).toBe("# Plain Skill\nDo the thing.");
  });

  it("discovers skills in deterministic ASCII order and builds a cache-stable prompt index", () => {
    const cwd = makeTempDir("tau-skills-");
    mkdirSync(join(cwd, ".tau", "skills", "zeta"), { recursive: true });
    mkdirSync(join(cwd, ".tau", "skills", "alpha"), { recursive: true });

    writeFileSync(
      join(cwd, ".tau", "skills", "zeta", "SKILL.md"),
      "---\nname: zeta-review\ndescription: Review pull requests carefully\n---\n\nStep Z\n",
      "utf8"
    );
    writeFileSync(
      join(cwd, ".tau", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha-debug\ndescription: Diagnose flaky tests\n---\n\nStep A\n",
      "utf8"
    );

    const reg1 = discoverSkills(cwd);
    const reg2 = discoverSkills(cwd);

    expect(reg1.list().map((s) => s.name)).toEqual(["alpha-debug", "zeta-review"]);
    expect(reg1.buildPromptIndex()).toBe(reg2.buildPromptIndex());
    expect(reg1.buildPromptIndex()).toContain("- alpha-debug: Diagnose flaky tests");
    expect(reg1.buildPromptIndex()).toContain("- zeta-review: Review pull requests carefully");

    const loaded = reg1.load("alpha-debug");
    expect(loaded?.body).toBe("Step A");
    expect(reg1.load("missing")).toBeUndefined();
  });

  it("auto-allows load_skill as L0 read-only inside TauAgent without approval handler", async () => {
    const cwd = makeTempDir("tau-skill-agent-");
    mkdirSync(join(cwd, ".tau", "skills", "release"), { recursive: true });
    writeFileSync(
      join(cwd, ".tau", "skills", "release", "SKILL.md"),
      "---\nname: release-check\ndescription: Pre-release checklist\n---\n\nRun tsc and vitest before tagging.\n",
      "utf8"
    );

    const registry = discoverSkills(cwd);
    const loadSkillTool = createLoadSkillTool(() => registry);
    expect(loadSkillTool.readOnly).toBe(true);

    const { provider, calls } = createRecordingProvider([
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [
          {
            type: "tool_use",
            id: "call_skill_1",
            name: "load_skill",
            input: { name: "release-check" },
          },
        ],
      }),
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [{ type: "text", text: "Checklist loaded." }],
      }),
    ]);

    // Fail-Closed default (no onApproval handler): L0 readOnly tool must still succeed.
    const agent = new TauAgent({
      provider,
      model: "mock",
      cwd,
      tools: [loadSkillTool],
      systemPrompt: composeSystemPrompt({
        basePrompt: "Base prompt",
        skillsIndex: registry.buildPromptIndex(),
      }),
    });

    const toolResults: string[] = [];
    for await (const ev of agent.run("Load the release checklist")) {
      if (ev.type === "tool_end") {
        expect(ev.result.isError ?? false).toBe(false);
        toolResults.push(ev.result.content);
      }
    }

    expect(calls).toHaveLength(2);
    expect(toolResults[0]).toContain("Run tsc and vitest before tagging.");

    // Unknown skill returns a helpful error with available names
    const missing = await loadSkillTool.execute(
      { name: "nope" },
      { cwd, signal: new AbortController().signal }
    );
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("release-check");
  });
});

describe("Project instructions discovery & persistent memory", () => {
  it("walks upward to .git root and merges AGENTS.md/TAU.md from outermost to innermost", () => {
    const outer = makeTempDir("tau-mem-git-");
    const repoRoot = join(outer, "repo");
    const subPkg = join(repoRoot, "packages", "web");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(subPkg, { recursive: true });

    // Ancestor outside .git should NOT be loaded
    writeFileSync(join(outer, "AGENTS.md"), "OUTSIDE_REPO_SECRET", "utf8");
    writeFileSync(join(repoRoot, "AGENTS.md"), "ROOT_AGENTS_RULE", "utf8");
    writeFileSync(join(repoRoot, "TAU.md"), "ROOT_TAU_RULE", "utf8");
    writeFileSync(join(subPkg, "AGENTS.md"), "SUBPKG_AGENTS_RULE", "utf8");

    const discovered = discoverProjectInstructions(subPkg);
    expect(discovered.files).toEqual([
      join(repoRoot, "AGENTS.md"),
      join(repoRoot, "TAU.md"),
      join(subPkg, "AGENTS.md"),
    ]);
    expect(discovered.content).not.toContain("OUTSIDE_REPO_SECRET");
    const idxRootAgents = discovered.content.indexOf("ROOT_AGENTS_RULE");
    const idxRootTau = discovered.content.indexOf("ROOT_TAU_RULE");
    const idxSubAgents = discovered.content.indexOf("SUBPKG_AGENTS_RULE");
    expect(idxRootAgents).toBeGreaterThanOrEqual(0);
    expect(idxRootTau).toBeGreaterThan(idxRootAgents);
    expect(idxSubAgents).toBeGreaterThan(idxRootTau);
  });

  it("stays in cwd when no .git directory exists upward", () => {
    const parent = makeTempDir("tau-nogit-");
    const child = join(parent, "sub");
    mkdirSync(child, { recursive: true });
    writeFileSync(join(parent, "AGENTS.md"), "PARENT_ONLY", "utf8");
    writeFileSync(join(child, "TAU.md"), "CHILD_TAU", "utf8");

    const discovered = discoverProjectInstructions(child);
    expect(discovered.files).toEqual([join(child, "TAU.md")]);
    expect(discovered.content).toContain("CHILD_TAU");
    expect(discovered.content).not.toContain("PARENT_ONLY");
  });

  it("appends and reads .tau/memory.md and composes cache-stable system prompt", async () => {
    const cwd = makeTempDir("tau-memory-");
    writeFileSync(join(cwd, "AGENTS.md"), "Always run vitest.", "utf8");

    expect(readProjectMemory(cwd)).toBe("");
    const saved1 = await appendProjectMemory(cwd, "Prefer pnpm over npm", new Date("2026-12-05T10:00:00Z"));
    const saved2 = await appendProjectMemory(cwd, "Use NodeNext .js imports", new Date("2026-12-05T11:00:00Z"));

    expect(saved1.entry).toBe("- [2026-12-05] Prefer pnpm over npm");
    expect(saved2.entry).toBe("- [2026-12-05] Use NodeNext .js imports");

    const ctx = loadProjectContext(cwd);
    expect(ctx.memoryNotes).toContain("Prefer pnpm over npm");
    expect(ctx.memoryNotes).toContain("Use NodeNext .js imports");

    const prompt = composeSystemPrompt({
      basePrompt: "BASE_PROMPT",
      projectContext: ctx,
      skillsIndex: "## Available Skills\n- `demo`: Demo skill",
    });

    const basePos = prompt.indexOf("BASE_PROMPT");
    const instrPos = prompt.indexOf("## Project Instructions");
    const skillsPos = prompt.indexOf("## Available Skills");
    const memPos = prompt.indexOf("## Project Memory (.tau/memory.md)");
    expect(basePos).toBe(0);
    expect(instrPos).toBeGreaterThan(basePos);
    expect(skillsPos).toBeGreaterThan(instrPos);
    expect(memPos).toBeGreaterThan(skillsPos);
  });
});

describe("Scoped ExtensionRegistry & DynamicExtensionManager hot-reload", () => {
  it("rolls back partial hook/tool registrations when a scoped extension throws", async () => {
    const registry = new ExtensionRegistry();
    const dummyTool = defineTool({
      name: "partial_tool",
      description: "Should be rolled back",
      readOnly: true,
      parameters: z.object({}),
      execute: async () => ({ content: "ok" }),
    });

    await expect(
      registry.useScoped((api) => {
        api.on("before_llm_call", (p) => ({ systemPrompt: `${p.systemPrompt} [leaked]` }));
        api.registerTool(dummyTool);
        throw new Error("boom during init");
      })
    ).rejects.toThrow("boom during init");

    expect(registry.getRegisteredTools()).toHaveLength(0);
    const hooked = await registry.runBeforeLlmCall({ systemPrompt: "clean", messages: [] });
    expect(hooked.systemPrompt).toBe("clean");
  });

  it("loads dynamic extensions, isolates broken files, and hot-reloads cleanly without duplicate hooks/tools", async () => {
    const cwd = makeTempDir("tau-ext-");
    const extDir = join(cwd, ".tau", "extensions");
    mkdirSync(extDir, { recursive: true });

    const validPath = join(extDir, "01-banner.mjs");
    const syntaxErrPath = join(extDir, "02-syntax-broken.mjs");
    const runtimeErrPath = join(extDir, "03-init-throws.mjs");

    writeFileSync(
      validPath,
      `
export const name = "v1-plugin";
export default function (api) {
  api.on("before_llm_call", ({ systemPrompt }) => ({
    systemPrompt: systemPrompt + " [ext:v1]",
  }));
  api.registerTool({
    name: "ping_ext",
    description: "Returns plugin version",
    readOnly: true,
    parameters: {
      parse: (v) => v,
      safeParse: (v) => ({ success: true, data: v }),
    },
    execute: async () => ({ content: "pong-v1" }),
  });
}
`,
      "utf8"
    );
    writeFileSync(syntaxErrPath, "export default function ( { broken syntax", "utf8");
    writeFileSync(
      runtimeErrPath,
      `
export default function (api) {
  api.on("before_llm_call", ({ systemPrompt }) => ({ systemPrompt: systemPrompt + " [should-rollback]" }));
  throw new Error("init failed intentionally");
}
`,
      "utf8"
    );

    const errors: Array<{ filePath: string; error: unknown }> = [];
    const registry = new ExtensionRegistry();
    const manager = new DynamicExtensionManager(cwd, registry, {
      onError: (filePath, error) => errors.push({ filePath, error }),
    });

    const loaded = await manager.loadAll();
    expect(loaded.map((h) => h.name)).toEqual(["v1-plugin"]);
    expect(errors).toHaveLength(2);
    expect(errors.map((e) => e.filePath).sort()).toEqual([syntaxErrPath, runtimeErrPath].sort());

    // Hook & tool from v1 work, rolled-back broken plugin did not leak
    const firstHook = await registry.runBeforeLlmCall({ systemPrompt: "sys", messages: [] });
    expect(firstHook.systemPrompt).toBe("sys [ext:v1]");
    expect(registry.getRegisteredTools().map((t) => t.name)).toEqual(["ping_ext"]);

    // Update valid plugin on disk and remove broken ones, then hot-reload
    rmSync(syntaxErrPath);
    rmSync(runtimeErrPath);
    writeFileSync(
      validPath,
      `
export const name = "v2-plugin";
export default function (api) {
  api.on("before_llm_call", ({ systemPrompt }) => ({
    systemPrompt: systemPrompt + " [ext:v2]",
  }));
  api.registerTool({
    name: "ping_ext",
    description: "Returns plugin version v2",
    readOnly: true,
    parameters: {
      parse: (v) => v,
      safeParse: (v) => ({ success: true, data: v }),
    },
    execute: async () => ({ content: "pong-v2" }),
  });
}
`,
      "utf8"
    );

    const reloaded = await manager.reloadAll();
    expect(reloaded.map((h) => h.name)).toEqual(["v2-plugin"]);
    expect(registry.getRegisteredTools()).toHaveLength(1);

    const secondHook = await registry.runBeforeLlmCall({ systemPrompt: "sys", messages: [] });
    expect(secondHook.systemPrompt).toBe("sys [ext:v2]");
    const toolRes = await registry.getRegisteredTools()[0]!.execute(
      {},
      { cwd, signal: new AbortController().signal }
    );
    expect(toolRes.content).toBe("pong-v2");

    // Unload all cleanly removes hooks and tools
    manager.unloadAll();
    expect(manager.list()).toHaveLength(0);
    expect(registry.getRegisteredTools()).toHaveLength(0);
    const afterUnload = await registry.runBeforeLlmCall({ systemPrompt: "sys", messages: [] });
    expect(afterUnload.systemPrompt).toBe("sys");
  });

  it("supports TauAgent.setSystemPrompt for live /reload and /remember updates", async () => {
    const { provider, calls } = createRecordingProvider([
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [{ type: "text", text: "Turn 1" }],
      }),
      () => ({
        role: "assistant",
        model: "mock",
        timestamp: Date.now(),
        content: [{ type: "text", text: "Turn 2" }],
      }),
    ]);

    const agent = new TauAgent({
      provider,
      model: "mock",
      systemPrompt: "INITIAL_PROMPT",
    });

    for await (const _ev of agent.run("first")) {
      // consume
    }
    agent.setSystemPrompt("UPDATED_PROMPT_WITH_MEMORY");
    for await (const _ev of agent.run("second")) {
      // consume
    }

    expect(calls[0]?.systemPrompt).toBe("INITIAL_PROMPT");
    expect(calls[1]?.systemPrompt).toBe("UPDATED_PROMPT_WITH_MEMORY");
    expect(agent.getSystemPrompt()).toBe("UPDATED_PROMPT_WITH_MEMORY");
  });

  it("loads and hot-reloads TypeScript (.ts) extensions via createJitiModuleLoader without leaks", async () => {
    const cwd = makeTempDir("tau-jiti-ext-");
    const extDir = join(cwd, ".tau", "extensions");
    mkdirSync(extDir, { recursive: true });

    const tsPluginPath = join(extDir, "typed-plugin.ts");
    const brokenTsPath = join(extDir, "broken-ts.ts");

    writeFileSync(
      tsPluginPath,
      `interface TagConfig {
  readonly label: string;
  readonly version: number;
}

const cfg = { label: "ts-jiti", version: 1 } satisfies TagConfig;

export const name = "typed-jiti-v1";

export default function (api: {
  on: (event: string, fn: (ctx: { systemPrompt: string }) => { systemPrompt: string }) => void;
  registerTool: (tool: unknown) => void;
}) {
  api.on("before_llm_call", (ctx) => ({
    systemPrompt: \`\${ctx.systemPrompt} [\${cfg.label}:v\${cfg.version}]\`,
  }));
  api.registerTool({
    name: "jiti_echo",
    description: "Typed TS extension tool v1",
    readOnly: true,
    parameters: {
      parse: (v: unknown) => v,
      safeParse: (v: unknown) => ({ success: true as const, data: v }),
    },
    execute: async () => ({ content: "jiti-v1" }),
  });
}
`,
      "utf8"
    );

    writeFileSync(brokenTsPath, `export default function ( { invalid syntax`, "utf8");

    const registry = new ExtensionRegistry();
    const errors: string[] = [];
    const manager = new DynamicExtensionManager(cwd, registry, {
      moduleLoader: createJitiModuleLoader(),
      onError: (filePath) => errors.push(filePath),
    });

    const first = await manager.loadAll();
    expect(first.map((h) => h.name)).toEqual(["typed-jiti-v1"]);
    expect(errors).toEqual([brokenTsPath]);
    expect(registry.getRegisteredTools().map((t) => t.name)).toEqual(["jiti_echo"]);

    const hook1 = await registry.runBeforeLlmCall({ systemPrompt: "base", messages: [] });
    expect(hook1.systemPrompt).toBe("base [ts-jiti:v1]");
    const tool1 = await registry.getRegisteredTools()[0]!.execute(
      {},
      { cwd, signal: new AbortController().signal }
    );
    expect(tool1.content).toBe("jiti-v1");

    // Remove broken file and update the TypeScript extension, then hot-reload
    rmSync(brokenTsPath);
    writeFileSync(
      tsPluginPath,
      `type Mode = "v2";
const mode: Mode = "v2";

export const name = "typed-jiti-v2";

export function extension(api: {
  on: (event: string, fn: (ctx: { systemPrompt: string }) => { systemPrompt: string }) => void;
  registerTool: (tool: unknown) => void;
}) {
  api.on("before_llm_call", (ctx) => ({
    systemPrompt: \`\${ctx.systemPrompt} [ts-jiti:\${mode}]\`,
  }));
  api.registerTool({
    name: "jiti_echo",
    description: "Typed TS extension tool v2",
    readOnly: true,
    parameters: {
      parse: (v: unknown) => v,
      safeParse: (v: unknown) => ({ success: true as const, data: v }),
    },
    execute: async () => ({ content: "jiti-v2" }),
  });
}
`,
      "utf8"
    );

    const reloaded = await manager.reloadAll();
    expect(reloaded.map((h) => h.name)).toEqual(["typed-jiti-v2"]);
    expect(registry.getRegisteredTools()).toHaveLength(1);

    const hook2 = await registry.runBeforeLlmCall({ systemPrompt: "base", messages: [] });
    expect(hook2.systemPrompt).toBe("base [ts-jiti:v2]");
    const tool2 = await registry.getRegisteredTools()[0]!.execute(
      {},
      { cwd, signal: new AbortController().signal }
    );
    expect(tool2.content).toBe("jiti-v2");

    manager.unloadAll();
    expect(registry.getRegisteredTools()).toHaveLength(0);
  });
});
