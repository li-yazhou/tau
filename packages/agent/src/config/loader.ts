import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ReasoningEffort } from "@tau/ai";
import {
  MODEL_ROLES,
  tauConfigSchema,
  type ModelAdapter,
  type ModelProfileConfig,
  type ModelRole,
  type TauConfigFile,
} from "./schema.js";

interface ProviderPreset {
  readonly baseUrl: string;
  readonly apiKeyEnvs: readonly string[];
  readonly defaultModel: string;
  readonly keyOptional?: boolean;
}

/** Built-in OpenAI-compatible provider presets (base URL + conventional API key env names). */
export const PROVIDER_PRESETS: Readonly<Record<string, ProviderPreset>> = {
  openai: {
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnvs: ["OPENAI_API_KEY"],
    defaultModel: "gpt-4o-mini",
  },
  "ollama-cloud": {
    baseUrl: "https://ollama.com/v1",
    apiKeyEnvs: ["OLLAMA_API_KEY", "OPENAI_API_KEY"],
    defaultModel: "deepseek-v4.1-flash:1214",
  },
  // Legacy alias kept for `.env` compatibility (`TAU_PROVIDER=ollama` meant Ollama Cloud)
  ollama: {
    baseUrl: "https://ollama.com/v1",
    apiKeyEnvs: ["OLLAMA_API_KEY", "OPENAI_API_KEY"],
    defaultModel: "deepseek-v4.1-flash:1214",
  },
  "ollama-local": {
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKeyEnvs: ["OLLAMA_API_KEY"],
    defaultModel: "llama3.2",
    keyOptional: true,
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnvs: ["DEEPSEEK_API_KEY"],
    defaultModel: "deepseek-chat",
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnvs: ["OPENROUTER_API_KEY"],
    defaultModel: "openai/gpt-4o-mini",
  },
  google: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnvs: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    defaultModel: "gemini-2.5-flash",
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnvs: ["GROQ_API_KEY"],
    defaultModel: "llama-3.3-70b-versatile",
  },
  xai: {
    baseUrl: "https://api.x.ai/v1",
    apiKeyEnvs: ["XAI_API_KEY"],
    defaultModel: "grok-3-mini",
  },
  mistral: {
    baseUrl: "https://api.mistral.ai/v1",
    apiKeyEnvs: ["MISTRAL_API_KEY"],
    defaultModel: "mistral-large-latest",
  },
};

export interface ResolvedModelProfile {
  readonly name: string;
  readonly adapter: ModelAdapter;
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly api?: string;
  /** Candidate env var names for the API key, checked in order */
  readonly apiKeyEnvs: readonly string[];
  readonly keyOptional: boolean;
  readonly reasoningEffort?: ReasoningEffort;
  readonly vision?: boolean;
  /** Resolved context window size in tokens (explicit config or model-based default) */
  readonly contextWindow: number;
  readonly description?: string;
}

const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * Infers a reasonable default context window for common models when not explicitly configured.
 */
export function inferDefaultContextWindow(provider: string, model: string): number {
  const m = model.trim().toLowerCase();
  const p = provider.trim().toLowerCase();
  if (m.includes("gemini-2") || m.includes("gemini-1.5") || p === "google") {
    return 1_000_000;
  }
  if (m.includes("gpt-4.1")) {
    return 1_000_000;
  }
  if (m.includes("claude-") || /^o[134](?:$|-)/.test(m)) {
    return 200_000;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export interface ResolvedTauConfig {
  readonly defaultProfile: string;
  readonly routing: Readonly<Partial<Record<ModelRole, string>>>;
  readonly profiles: Readonly<Record<string, ResolvedModelProfile>>;
  /** Config files that were loaded, lowest precedence first */
  readonly sources: readonly string[];
  /** Environment variables that overrode file-based settings */
  readonly envOverrides: readonly string[];
  /** True when no config file defined profiles and the legacy env profile was synthesized */
  readonly implicit: boolean;
  readonly warnings: readonly string[];
}

export interface LoadTauConfigOptions {
  readonly cwd: string;
  /** Override home directory (tests); defaults to `os.homedir()` */
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export class TauConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TauConfigError";
  }
}

const IMPLICIT_PROFILE_NAME = "main";
const FORBIDDEN_SECRET_KEYS = new Set(["apiKey", "api_key", "apikey", "key", "token", "secret"]);

function envValue(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function findSecretKeys(raw: unknown): string[] {
  const hits: string[] = [];
  if (!raw || typeof raw !== "object") return hits;
  const profiles = (raw as { profiles?: unknown }).profiles;
  if (!profiles || typeof profiles !== "object") return hits;
  for (const [name, profile] of Object.entries(profiles as Record<string, unknown>)) {
    if (!profile || typeof profile !== "object") continue;
    for (const key of Object.keys(profile as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.has(key)) hits.push(`profiles.${name}.${key}`);
    }
  }
  return hits;
}

/** Reads and validates a single config file; returns null when the file does not exist. */
export function readTauConfigFile(filePath: string): TauConfigFile | null {
  if (!existsSync(filePath)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new TauConfigError(
      `Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const secretKeys = findSecretKeys(raw);
  if (secretKeys.length > 0) {
    throw new TauConfigError(
      `Refusing to load ${filePath}: plaintext secrets are not allowed (${secretKeys.join(", ")}). ` +
        `Put the key in .env and reference it via "apiKeyEnv".`
    );
  }
  const parsed = tauConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new TauConfigError(`Invalid config ${filePath}: ${issues}`);
  }
  return parsed.data;
}

function resolveProfile(name: string, cfg: ModelProfileConfig): ResolvedModelProfile {
  const adapter: ModelAdapter = cfg.adapter ?? "openai";
  const providerKey = cfg.provider.trim().toLowerCase();
  const preset = PROVIDER_PRESETS[providerKey];
  // For `pi-ai` with built-in catalog providers (e.g. google, deepseek, fireworks),
  // omit preset baseUrl unless explicitly configured so pi-ai uses its authoritative catalog URL.
  const baseUrl =
    cfg.baseUrl ??
    (adapter === "openai"
      ? preset?.baseUrl
      : providerKey === "ollama-cloud" || providerKey === "ollama" || providerKey === "ollama-local"
        ? preset?.baseUrl
        : undefined);
  if (adapter === "openai" && !baseUrl) {
    throw new TauConfigError(
      `Profile "${name}": unknown provider "${cfg.provider}" requires an explicit "baseUrl"` +
        ` (known presets: ${Object.keys(PROVIDER_PRESETS).join(", ")})`
    );
  }
  const apiKeyEnvs = cfg.apiKeyEnv
    ? [cfg.apiKeyEnv]
    : preset
      ? [...preset.apiKeyEnvs]
      : ["TAU_API_KEY", "OPENAI_API_KEY"];
  return {
    name,
    adapter,
    provider: providerKey,
    model: cfg.model,
    ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, "") } : {}),
    ...(cfg.api ? { api: cfg.api } : {}),
    apiKeyEnvs,
    keyOptional: preset?.keyOptional === true && !cfg.apiKeyEnv,
    ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
    ...(cfg.vision !== undefined ? { vision: cfg.vision } : {}),
    contextWindow: cfg.contextWindow ?? inferDefaultContextWindow(providerKey, cfg.model),
    ...(cfg.description ? { description: cfg.description } : {}),
  };
}

/**
 * Loads layered Tau config:
 *   env (`TAU_PROFILE` / `TAU_PROVIDER` / `TAU_MODEL`) > `<cwd>/.tau/config.json` > `~/.tau/config.json` > built-in defaults.
 * Without any profiles, a legacy `main` profile is synthesized from `TAU_PROVIDER` / `TAU_MODEL` / `OPENAI_BASE_URL`
 * so existing `.env` setups keep working unchanged.
 */
export function loadTauConfig(options: LoadTauConfigOptions): ResolvedTauConfig {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd);
  const home = options.homeDir ?? homedir();
  const userPath = join(home, ".tau", "config.json");
  const projectPath = join(cwd, ".tau", "config.json");

  const layers: Array<{ path: string; data: TauConfigFile }> = [];
  // Avoid double-loading when cwd === home
  const candidatePaths = userPath === projectPath ? [projectPath] : [userPath, projectPath];
  for (const filePath of candidatePaths) {
    const data = readTauConfigFile(filePath);
    if (data) layers.push({ path: filePath, data });
  }

  const merged: {
    defaultProfile?: string;
    routing: Partial<Record<ModelRole, string>>;
    profiles: Record<string, ModelProfileConfig>;
  } = { routing: {}, profiles: {} };
  for (const { data } of layers) {
    if (data.defaultProfile) merged.defaultProfile = data.defaultProfile;
    if (data.routing) Object.assign(merged.routing, data.routing);
    if (data.profiles) Object.assign(merged.profiles, data.profiles);
  }

  const envOverrides: string[] = [];
  const warnings: string[] = [];
  const envProvider = envValue(env, "TAU_PROVIDER");
  const envModel = envValue(env, "TAU_MODEL");
  const envBaseUrl = envValue(env, "TAU_BASE_URL", "OPENAI_BASE_URL");
  const envApiKeyEnv = envValue(env, "TAU_API_KEY_ENV");
  const envReasoningRaw = envValue(env, "TAU_REASONING_EFFORT");
  const envReasoningEffort: ReasoningEffort | undefined =
    envReasoningRaw === "low" || envReasoningRaw === "medium" || envReasoningRaw === "high"
      ? envReasoningRaw
      : undefined;
  const envContextWindowRaw = envValue(env, "TAU_CONTEXT_WINDOW");
  const envContextWindow =
    envContextWindowRaw && /^\d+$/.test(envContextWindowRaw)
      ? Number.parseInt(envContextWindowRaw, 10)
      : undefined;
  const implicit = Object.keys(merged.profiles).length === 0;
  let defaultProfile: string;

  if (implicit) {
    const provider = (envProvider ?? "openai").toLowerCase();
    merged.profiles[IMPLICIT_PROFILE_NAME] = {
      provider,
      model: envModel ?? PROVIDER_PRESETS[provider]?.defaultModel ?? "gpt-4o-mini",
      ...(envBaseUrl ? { baseUrl: envBaseUrl } : {}),
      ...(envApiKeyEnv ? { apiKeyEnv: envApiKeyEnv } : {}),
      ...(envReasoningEffort ? { reasoningEffort: envReasoningEffort } : {}),
      ...(envContextWindow && envContextWindow >= 4096 ? { contextWindow: envContextWindow } : {}),
    };
    defaultProfile = IMPLICIT_PROFILE_NAME;
  } else {
    const envProfile = envValue(env, "TAU_PROFILE");
    if (envProfile) envOverrides.push("TAU_PROFILE");
    defaultProfile =
      envProfile ?? merged.defaultProfile ?? Object.keys(merged.profiles)[0] ?? IMPLICIT_PROFILE_NAME;
    const base = merged.profiles[defaultProfile];
    if (!base) {
      throw new TauConfigError(
        `Default profile "${defaultProfile}" is not defined (available: ${Object.keys(merged.profiles).join(", ")})`
      );
    }
    let overridden: ModelProfileConfig = base;
    if (envProvider && envProvider.toLowerCase() !== base.provider.toLowerCase()) {
      // Switching provider invalidates profile-specific endpoint/adapter/key settings
      const { baseUrl: _baseUrl, apiKeyEnv: _apiKeyEnv, adapter: _adapter, api: _api, ...rest } =
        overridden;
      overridden = { ...rest, provider: envProvider.toLowerCase() };
      envOverrides.push("TAU_PROVIDER");
    }
    if (envModel && envModel !== base.model) {
      overridden = { ...overridden, model: envModel };
      envOverrides.push("TAU_MODEL");
    }
    if (envBaseUrl) {
      overridden = { ...overridden, baseUrl: envBaseUrl };
      envOverrides.push(envValue(env, "TAU_BASE_URL") ? "TAU_BASE_URL" : "OPENAI_BASE_URL");
    }
    if (envApiKeyEnv) {
      overridden = { ...overridden, apiKeyEnv: envApiKeyEnv };
      envOverrides.push("TAU_API_KEY_ENV");
    }
    if (envReasoningEffort) {
      overridden = { ...overridden, reasoningEffort: envReasoningEffort };
      envOverrides.push("TAU_REASONING_EFFORT");
    }
    if (envContextWindow && envContextWindow >= 4096) {
      overridden = { ...overridden, contextWindow: envContextWindow };
      envOverrides.push("TAU_CONTEXT_WINDOW");
    }
    merged.profiles[defaultProfile] = overridden;
  }

  const profiles: Record<string, ResolvedModelProfile> = {};
  for (const [name, cfg] of Object.entries(merged.profiles)) {
    profiles[name] = resolveProfile(name, cfg);
  }

  const routing: Partial<Record<ModelRole, string>> = {};
  for (const role of MODEL_ROLES) {
    const target = merged.routing[role];
    if (!target) continue;
    if (profiles[target]) {
      routing[role] = target;
    } else {
      warnings.push(`routing.${role} -> "${target}" is not a defined profile; falling back to "${defaultProfile}"`);
    }
  }

  return {
    defaultProfile,
    routing,
    profiles,
    sources: layers.map((l) => l.path),
    envOverrides,
    implicit,
    warnings,
  };
}
