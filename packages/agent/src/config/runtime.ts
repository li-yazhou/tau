import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RetryAttemptInfo } from "@tau/ai";
import { AttachmentStore } from "@tau/core";
import { loadTauConfig, type ResolvedTauConfig } from "./loader.js";
import {
  ModelRegistry,
  type ProviderFactory,
  type ResolvedModel,
} from "./models.js";

export interface ResolveRuntimeConfigOptions {
  readonly cwd: string;
  /** Optional fallback directories for `.env` (e.g. Tau installation root under ACP) */
  readonly fallbackEnvDirs?: readonly string[];
  readonly homeDir?: string;
  readonly skipEnvFiles?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly onRetry?: (info: RetryAttemptInfo & { profile: string }) => void;
  readonly onWarning?: (message: string) => void;
  readonly providerFactory?: ProviderFactory;
}

export interface RuntimeConfig {
  readonly config: ResolvedTauConfig;
  readonly models: ModelRegistry;
  readonly defaultModel: ResolvedModel;
  readonly exploreModel: ResolvedModel;
  readonly compactModel: ResolvedModel;
  readonly attachments: AttachmentStore;
}

/**
 * Loads optional `.env` files (`cwd/.env`, then any fallback directories).
 * Existing process environment variables take precedence (Node's `process.loadEnvFile` behavior).
 */
export function loadEnvFiles(cwd: string, fallbackDirs: readonly string[] = []): void {
  if (typeof process.loadEnvFile !== "function") {
    return;
  }
  const seen = new Set<string>();
  const candidates = [resolve(cwd, ".env"), ...fallbackDirs.map((dir) => resolve(dir, ".env"))];
  for (const envPath of candidates) {
    if (seen.has(envPath) || !existsSync(envPath)) continue;
    seen.add(envPath);
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore malformed optional .env file
    }
  }
}

/**
 * Unified runtime bootstrapper shared by CLI, WebUI Control Plane, ACP, and Live Evals.
 * Loads `.env` + layered `tau.config.json`, constructs `ModelRegistry`, resolves main/explore/compact
 * models (with safe fallback to main), and initializes the content-addressed `AttachmentStore`.
 */
export function resolveRuntimeConfig(options: ResolveRuntimeConfigOptions): RuntimeConfig {
  const cwd = resolve(options.cwd);
  if (!options.skipEnvFiles && !options.env) {
    loadEnvFiles(cwd, options.fallbackEnvDirs);
  }

  const config = loadTauConfig({
    cwd,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });

  for (const warning of config.warnings) {
    options.onWarning?.(`[config] ${warning}`);
  }

  const models = new ModelRegistry(config, {
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.onRetry !== undefined ? { onRetry: options.onRetry } : {}),
    ...(options.providerFactory !== undefined ? { providerFactory: options.providerFactory } : {}),
  });

  const defaultModel = models.resolve();
  const exploreModel = models.resolveRole("explore", (msg) =>
    options.onWarning?.(`[config] ${msg}`)
  );
  const compactModel = models.resolveRole("compact", (msg) =>
    options.onWarning?.(`[config] ${msg}`)
  );
  const stateDir = (options.env ?? process.env)["TAU_STATE_DIR"]?.trim();
  const attachmentsDir = stateDir
    ? join(resolve(stateDir), "attachments")
    : join(cwd, ".tau", "attachments");
  const attachments = new AttachmentStore(attachmentsDir);

  return {
    config,
    models,
    defaultModel,
    exploreModel,
    compactModel,
    attachments,
  };
}
