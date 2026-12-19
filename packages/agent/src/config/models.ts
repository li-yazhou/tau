import {
  OpenAIProvider,
  PiAiProvider,
  RetryingProvider,
  type LLMProvider,
  type ReasoningEffort,
  type RetryAttemptInfo,
} from "@tau/ai";
import type { ResolvedModelProfile, ResolvedTauConfig } from "./loader.js";
import type { ModelAdapter, ModelRole } from "./schema.js";

/** A ready-to-use model binding; spreads directly into `TauAgent` config or `switchModel()`. */
export interface ResolvedModel {
  readonly profile: string;
  readonly provider: LLMProvider;
  readonly providerLabel: string;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportsImages?: boolean;
  readonly contextWindow: number;
}

/** Public, secret-free description of a profile (safe for HTTP / UI). */
export interface ModelProfileInfo {
  readonly name: string;
  readonly adapter: ModelAdapter;
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly vision?: boolean;
  readonly contextWindow: number;
  readonly description?: string;
  /** Whether a usable API key is present in the environment */
  readonly ready: boolean;
  readonly isDefault: boolean;
  readonly roles: readonly ModelRole[];
}

export type ProviderFactory = (params: {
  readonly profile: ResolvedModelProfile;
  readonly apiKey: string;
}) => LLMProvider;

export interface ModelRegistryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly onRetry?: (info: RetryAttemptInfo & { profile: string }) => void;
  /** Override provider construction (tests / custom adapters) */
  readonly providerFactory?: ProviderFactory;
}

/**
 * Resolves named model profiles into cached `LLMProvider` instances and implements
 * light/heavy role routing (`explore`, `compact`) with fallback to the default profile.
 * API keys are read lazily from environment variables only.
 */
export class ModelRegistry {
  private readonly config: ResolvedTauConfig;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onRetry: ModelRegistryOptions["onRetry"];
  private readonly providerFactory: ProviderFactory;
  private readonly cache = new Map<string, ResolvedModel>();

  constructor(config: ResolvedTauConfig, options: ModelRegistryOptions = {}) {
    this.config = config;
    this.env = options.env ?? process.env;
    this.onRetry = options.onRetry;
    this.providerFactory =
      options.providerFactory ??
      (({ profile, apiKey }) => {
        const raw =
          profile.adapter === "pi-ai"
            ? new PiAiProvider({
                provider: profile.provider,
                apiKey,
                ...(profile.baseUrl ? { baseUrl: profile.baseUrl } : {}),
                ...(profile.api ? { api: profile.api } : {}),
              })
            : new OpenAIProvider({
                apiKey,
                ...(profile.baseUrl ? { baseUrl: profile.baseUrl } : {}),
              });
        return new RetryingProvider(raw, {
          onRetry: (info) => this.onRetry?.({ ...info, profile: profile.name }),
        });
      });
  }

  getConfig(): ResolvedTauConfig {
    return this.config;
  }

  getDefaultProfileName(): string {
    return this.config.defaultProfile;
  }

  has(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.config.profiles, name);
  }

  getProfile(name: string): ResolvedModelProfile | undefined {
    return this.has(name) ? this.config.profiles[name] : undefined;
  }

  /** Profile name a role resolves to (routing target or default). */
  getRoleProfileName(role: ModelRole): string {
    return this.config.routing[role] ?? this.config.defaultProfile;
  }

  listProfiles(): ModelProfileInfo[] {
    return Object.values(this.config.profiles).map((p) => {
      const roles = (Object.entries(this.config.routing) as Array<[ModelRole, string]>)
        .filter(([, target]) => target === p.name)
        .map(([role]) => role);
      return {
        name: p.name,
        adapter: p.adapter,
        provider: p.provider,
        model: p.model,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
        ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
        ...(p.vision !== undefined ? { vision: p.vision } : {}),
        contextWindow: p.contextWindow,
        ...(p.description ? { description: p.description } : {}),
        ready: p.keyOptional || this.findApiKey(p) !== undefined,
        isDefault: p.name === this.config.defaultProfile,
        roles,
      };
    });
  }

  /** Resolves a profile (default when omitted). Throws with an actionable message when the API key is missing. */
  resolve(name?: string): ResolvedModel {
    const profileName = name ?? this.config.defaultProfile;
    const cached = this.cache.get(profileName);
    if (cached) return cached;

    const profile = this.getProfile(profileName);
    if (!profile) {
      throw new Error(
        `Unknown model profile "${profileName}" (available: ${Object.keys(this.config.profiles).join(", ")})`
      );
    }
    const apiKey = this.findApiKey(profile) ?? (profile.keyOptional ? "ollama" : undefined);
    if (apiKey === undefined) {
      const names = profile.apiKeyEnvs.length > 0 ? profile.apiKeyEnvs.join(" or ") : "an apiKeyEnv";
      throw new Error(`Missing API key for profile "${profileName}": set ${names} in .env`);
    }
    const resolved: ResolvedModel = {
      profile: profileName,
      provider: this.providerFactory({ profile, apiKey }),
      providerLabel: profile.provider,
      model: profile.model,
      ...(profile.reasoningEffort ? { reasoningEffort: profile.reasoningEffort } : {}),
      ...(profile.vision !== undefined ? { supportsImages: profile.vision } : {}),
      contextWindow: profile.contextWindow,
    };
    this.cache.set(profileName, resolved);
    return resolved;
  }

  /**
   * Resolves a named profile when defined, or treats an unknown value as a direct model ID
   * override on top of the default profile (enabling `tau -p "..." --model <model-id>` without `.tau/config.json`).
   */
  resolveOrOverrideModel(nameOrModelId: string): ResolvedModel {
    if (this.has(nameOrModelId)) {
      return this.resolve(nameOrModelId);
    }
    const base = this.resolve();
    if (base.model === nameOrModelId) {
      return base;
    }
    return {
      ...base,
      model: nameOrModelId,
    };
  }

  /**
   * Resolves the model for a routing role; falls back to the default profile when the
   * role is unrouted or its target cannot be resolved (e.g. missing key).
   */
  resolveRole(role: ModelRole, onFallback?: (message: string) => void): ResolvedModel {
    const target = this.config.routing[role];
    if (target) {
      try {
        return this.resolve(target);
      } catch (err) {
        onFallback?.(
          `routing.${role} -> "${target}" unavailable (${err instanceof Error ? err.message : String(err)}); using "${this.config.defaultProfile}"`
        );
      }
    }
    return this.resolve();
  }

  private findApiKey(profile: ResolvedModelProfile): string | undefined {
    for (const name of profile.apiKeyEnvs) {
      const value = this.env[name]?.trim();
      if (value) return value;
    }
    const universalKey = this.env["TAU_API_KEY"]?.trim();
    if (universalKey) return universalKey;
    return undefined;
  }
}
