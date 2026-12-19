import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LLMProvider, LLMStreamEvent, LLMStreamParams } from "@tau/ai";
import { AttachmentStore, TauAgent } from "@tau/core";
import {
  buildPromptWithImageMentions,
  loadTauConfig,
  ModelRegistry,
  parseImageMentions,
  SessionManager,
  TauConfigError,
} from "@tau/agent";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function makeStubProvider(name: string): LLMProvider {
  return {
    name,
    async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
      yield {
        type: "message_done",
        message: {
          role: "assistant",
          model: params.model,
          timestamp: Date.now(),
          content: [{ type: "text", text: `ok:${params.model}` }],
        },
      };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Layered tau.config.json & ModelRegistry", () => {
  it("synthesizes legacy implicit main profile from env when no config file exists", () => {
    const home = makeTempDir("tau-home-");
    const cwd = makeTempDir("tau-cwd-");

    const cfg = loadTauConfig({
      cwd,
      homeDir: home,
      env: {
        TAU_PROVIDER: "ollama-cloud",
        TAU_MODEL: "deepseek-v4.1-flash:1017",
      },
    });

    expect(cfg.implicit).toBe(true);
    expect(cfg.defaultProfile).toBe("main");
    expect(cfg.profiles["main"]?.provider).toBe("ollama-cloud");
    expect(cfg.profiles["main"]?.model).toBe("deepseek-v4.1-flash:1017");
    expect(cfg.profiles["main"]?.baseUrl).toBe("https://ollama.com/v1");
  });

  it("merges ~/.tau/config.json < .tau/config.json < env overrides and routes roles with fallback", () => {
    const home = makeTempDir("tau-home-");
    const cwd = makeTempDir("tau-cwd-");
    mkdirSync(join(home, ".tau"), { recursive: true });
    mkdirSync(join(cwd, ".tau"), { recursive: true });

    writeFileSync(
      join(home, ".tau", "config.json"),
      JSON.stringify({
        defaultProfile: "main",
        routing: { explore: "fast", compact: "missing-profile" },
        profiles: {
          main: {
            provider: "ollama-cloud",
            model: "deepseek-v4.1-flash:1017",
            vision: true,
          },
          fast: {
            provider: "deepseek",
            model: "deepseek-chat",
            reasoningEffort: "low",
            vision: false,
          },
        },
      }),
      "utf8"
    );

    writeFileSync(
      join(cwd, ".tau", "config.json"),
      JSON.stringify({
        routing: { compact: "local" },
        profiles: {
          local: {
            provider: "ollama-local",
            model: "qwen3:8b",
          },
        },
      }),
      "utf8"
    );

    const cfg = loadTauConfig({
      cwd,
      homeDir: home,
      env: {
        OLLAMA_API_KEY: "ol-key",
        // DEEPSEEK_API_KEY intentionally missing to test role fallback
      },
    });

    expect(cfg.implicit).toBe(false);
    expect(cfg.sources).toHaveLength(2);
    expect(cfg.routing).toEqual({ explore: "fast", compact: "local" });

    const registry = new ModelRegistry(cfg, {
      env: { OLLAMA_API_KEY: "ol-key" },
      providerFactory: ({ profile }) => makeStubProvider(profile.name),
    });

    const list = registry.listProfiles();
    expect(list.find((p) => p.name === "main")?.ready).toBe(true);
    expect(list.find((p) => p.name === "fast")?.ready).toBe(false);
    expect(list.find((p) => p.name === "local")?.ready).toBe(true); // keyOptional

    const fallbacks: string[] = [];
    const explore = registry.resolveRole("explore", (msg) => fallbacks.push(msg));
    expect(explore.profile).toBe("main");
    expect(fallbacks).toHaveLength(1);

    const compact = registry.resolveRole("compact");
    expect(compact.profile).toBe("local");
    expect(compact.model).toBe("qwen3:8b");

    // Env overrides win over file defaults
    const envOverridden = loadTauConfig({
      cwd,
      homeDir: home,
      env: { TAU_PROFILE: "local", TAU_MODEL: "qwen3:14b" },
    });
    expect(envOverridden.defaultProfile).toBe("local");
    expect(envOverridden.profiles["local"]?.model).toBe("qwen3:14b");
    expect(envOverridden.envOverrides).toContain("TAU_PROFILE");
    expect(envOverridden.envOverrides).toContain("TAU_MODEL");
  });

  it("refuses plaintext API keys in config files and unknown providers without baseUrl", () => {
    const home = makeTempDir("tau-home-");
    const cwd = makeTempDir("tau-cwd-");
    mkdirSync(join(cwd, ".tau"), { recursive: true });

    writeFileSync(
      join(cwd, ".tau", "config.json"),
      JSON.stringify({
        profiles: {
          bad: { provider: "openai", model: "gpt-4o", apiKey: "sk-plaintext" },
        },
      }),
      "utf8"
    );

    expect(() => loadTauConfig({ cwd, homeDir: home, env: {} })).toThrow(TauConfigError);

    writeFileSync(
      join(cwd, ".tau", "config.json"),
      JSON.stringify({
        profiles: {
          custom: { provider: "my-custom-vendor", model: "m1" },
        },
      }),
      "utf8"
    );
    expect(() => loadTauConfig({ cwd, homeDir: home, env: {} })).toThrow(/baseUrl/);
  });

  it("parses @image mentions with PathGuard containment and persists attachments", () => {
    const cwd = makeTempDir("tau-img-mentions-");
    const outside = makeTempDir("tau-outside-");
    writeFileSync(join(cwd, "shot.png"), TINY_PNG);
    writeFileSync(join(outside, "leak.png"), TINY_PNG);

    expect(parseImageMentions("Check @shot.png and @sub/a.webp please")).toEqual([
      "shot.png",
      "sub/a.webp",
    ]);

    const attachments = new AttachmentStore(join(cwd, ".tau", "attachments"));
    const ok = buildPromptWithImageMentions("Explain @shot.png", { cwd, attachments });
    expect(ok.errors).toEqual([]);
    expect(ok.images).toHaveLength(1);
    expect(ok.images[0]?.sourcePath).toBe("shot.png");

    const blocked = buildPromptWithImageMentions(`Read @${join(outside, "leak.png")}`, {
      cwd,
      attachments,
    });
    expect(blocked.images).toHaveLength(0);
    expect(blocked.errors).toHaveLength(1);
  });

  it("SessionManager switches model and restores recorded model_change on reload", async () => {
    const home = makeTempDir("tau-home-");
    const cwd = makeTempDir("tau-sm-model-");
    mkdirSync(join(cwd, ".tau"), { recursive: true });
    writeFileSync(
      join(cwd, ".tau", "config.json"),
      JSON.stringify({
        defaultProfile: "main",
        profiles: {
          main: { provider: "ollama-cloud", model: "model-main" },
          alt: { provider: "ollama-cloud", model: "model-alt", reasoningEffort: "high" },
        },
      }),
      "utf8"
    );

    const cfg = loadTauConfig({ cwd, homeDir: home, env: { OLLAMA_API_KEY: "k" } });
    const makeRegistry = () =>
      new ModelRegistry(cfg, {
        env: { OLLAMA_API_KEY: "k" },
        providerFactory: ({ profile }) => makeStubProvider(profile.name),
      });

    const reg1 = makeRegistry();
    const sm1 = new SessionManager({
      cwd,
      models: reg1,
      model: reg1.resolve().model,
      provider: reg1.resolve().providerLabel,
      createAgent: ({ sessionStore, onApproval }) =>
        new TauAgent({
          ...reg1.resolve(),
          cwd,
          sessionStore,
          security: { onApproval },
          systemPrompt: "test",
        }),
    });

    const sess = await sm1.createSession("s_model");
    await sm1.switchSessionModel(sess, "alt");
    expect(sess.model).toBe("model-alt");
    expect(sess.agent.getModelState().profile).toBe("alt");

    // Reload from disk in a fresh SessionManager
    const reg2 = makeRegistry();
    const sm2 = new SessionManager({
      cwd,
      models: reg2,
      model: reg2.resolve().model,
      provider: reg2.resolve().providerLabel,
      createAgent: ({ sessionStore, onApproval }) =>
        new TauAgent({
          ...reg2.resolve(),
          cwd,
          sessionStore,
          security: { onApproval },
          systemPrompt: "test",
        }),
    });

    const reloaded = await sm2.getOrLoadSession("s_model");
    expect(reloaded?.model).toBe("model-alt");
    expect(reloaded?.agent.getModelState().profile).toBe("alt");
    expect(reloaded?.agent.getModelState().reasoningEffort).toBe("high");
  });

  it("supports adapter: pi-ai profiles for built-in vendors (google) and custom endpoints (ollama-cloud)", () => {
    const home = makeTempDir("tau-home-");
    const cwd = makeTempDir("tau-piai-cfg-");
    mkdirSync(join(cwd, ".tau"), { recursive: true });
    writeFileSync(
      join(cwd, ".tau", "config.json"),
      JSON.stringify({
        defaultProfile: "gemini",
        profiles: {
          gemini: {
            adapter: "pi-ai",
            provider: "google",
            model: "gemini-2.5-flash",
            reasoningEffort: "medium",
          },
          ollamaPi: {
            adapter: "pi-ai",
            provider: "ollama-cloud",
            model: "deepseek-v4.1-flash:1017",
          },
        },
      }),
      "utf8"
    );

    const cfg = loadTauConfig({ cwd, homeDir: home, env: {} });
    expect(cfg.profiles["gemini"]?.adapter).toBe("pi-ai");
    expect(cfg.profiles["gemini"]?.baseUrl).toBeUndefined();
    expect(cfg.profiles["gemini"]?.apiKeyEnvs).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    expect(cfg.profiles["ollamaPi"]?.baseUrl).toBe("https://ollama.com/v1");

    const registry = new ModelRegistry(cfg, {
      env: { GEMINI_API_KEY: "gem-key", OLLAMA_API_KEY: "ol-key" },
    });
    const resolvedGemini = registry.resolve("gemini");
    expect(resolvedGemini.provider.name).toBe("retrying(pi-ai:google)");
    expect(resolvedGemini.reasoningEffort).toBe("medium");

    const resolvedOllama = registry.resolve("ollamaPi");
    expect(resolvedOllama.provider.name).toBe("retrying(pi-ai:ollama-cloud)");
  });

  it("supports env-only custom OpenAI-compatible config, TAU_API_KEY fallback, and direct model ID override", () => {
    const home = makeTempDir("tau-home-envonly-");
    const cwd = makeTempDir("tau-cwd-envonly-");

    const env = {
      TAU_PROVIDER: "litellm-proxy",
      TAU_BASE_URL: "http://127.0.0.1:4000/v1",
      TAU_MODEL: "deepseek/deepseek-reasoner",
      TAU_API_KEY: "proxy-secret-token",
      TAU_CONTEXT_WINDOW: "65536",
      TAU_REASONING_EFFORT: "low",
    };

    const cfg = loadTauConfig({ cwd, homeDir: home, env });
    const def = cfg.profiles[cfg.defaultProfile];
    expect(def?.provider).toBe("litellm-proxy");
    expect(def?.baseUrl).toBe("http://127.0.0.1:4000/v1");
    expect(def?.model).toBe("deepseek/deepseek-reasoner");
    expect(def?.contextWindow).toBe(65536);
    expect(def?.reasoningEffort).toBe("low");
    expect(def?.apiKeyEnvs).toContain("TAU_API_KEY");

    const registry = new ModelRegistry(cfg, {
      env,
      providerFactory: ({ profile, apiKey }) => makeStubProvider(`${profile.provider}:${apiKey}`),
    });
    const resolved = registry.resolve();
    expect(resolved.model).toBe("deepseek/deepseek-reasoner");
    expect(resolved.provider.name).toBe("litellm-proxy:proxy-secret-token");

    // Arbitrary model ID override works without declaring a profile in config.json
    const overridden = registry.resolveOrOverrideModel("gpt-5-mini");
    expect(overridden.model).toBe("gpt-5-mini");
    expect(overridden.profile).toBe(cfg.defaultProfile);

    // Google OpenAI-compat preset uses the official OpenAI-compatible path
    const googleCfg = loadTauConfig({
      cwd,
      homeDir: home,
      env: { TAU_PROVIDER: "google", TAU_MODEL: "gemini-2.5-flash" },
    });
    expect(googleCfg.profiles[googleCfg.defaultProfile]?.baseUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai"
    );
  });

  it("strips stale pi-ai adapter/api when TAU_PROVIDER overrides a configured profile", () => {
    const home = makeTempDir("tau-home-override-");
    const cwd = makeTempDir("tau-cwd-override-");
    mkdirSync(join(cwd, ".tau"), { recursive: true });
    writeFileSync(
      join(cwd, ".tau", "config.json"),
      JSON.stringify({
        defaultProfile: "main",
        profiles: {
          main: {
            adapter: "pi-ai",
            api: "google-generative-ai",
            provider: "google",
            model: "gemini-2.5-flash",
          },
        },
      }),
      "utf8"
    );

    const cfg = loadTauConfig({
      cwd,
      homeDir: home,
      env: { TAU_PROVIDER: "openai", TAU_MODEL: "gpt-4o-mini" },
    });
    expect(cfg.profiles["main"]?.provider).toBe("openai");
    expect(cfg.profiles["main"]?.adapter).toBe("openai");
    expect(cfg.profiles["main"]?.api).toBeUndefined();
    expect(cfg.profiles["main"]?.baseUrl).toBe("https://api.openai.com/v1");
  });
});
