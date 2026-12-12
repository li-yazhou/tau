import { z } from "zod";

export const MODEL_ADAPTERS = ["openai", "pi-ai"] as const;
export type ModelAdapter = (typeof MODEL_ADAPTERS)[number];
export const MODEL_ROLES = ["explore", "compact"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export const modelProfileSchema = z
  .object({
    /** Adapter implementation; `openai` (hand-written) or `pi-ai` (multi-vendor SDK) */
    adapter: z.enum(MODEL_ADAPTERS).optional(),
    /** Provider label / preset (e.g. "ollama-cloud", "deepseek", "google", "openai", "openrouter", "ollama-local") */
    provider: z.string().min(1),
    model: z.string().min(1),
    baseUrl: z.string().url().optional(),
    /** Optional wire API override for `pi-ai` custom models (e.g. "openai-completions", "google-generative-ai") */
    api: z.string().min(1).optional(),
    /** Name of the environment variable holding the API key (never the key itself) */
    apiKeyEnv: z.string().regex(ENV_NAME_PATTERN, "must be an environment variable name").optional(),
    reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
    /** Set false to reject image input for this model; omitted means allowed */
    vision: z.boolean().optional(),
    /** Optional model context window size in tokens (used for `/context` and pruner watermarks) */
    contextWindow: z.number().int().min(1024).max(10_000_000).optional(),
    description: z.string().max(200).optional(),
  })
  .strict();

export const tauConfigSchema = z
  .object({
    $schema: z.string().optional(),
    defaultProfile: z.string().regex(PROFILE_NAME_PATTERN).optional(),
    routing: z
      .object({
        explore: z.string().regex(PROFILE_NAME_PATTERN).optional(),
        compact: z.string().regex(PROFILE_NAME_PATTERN).optional(),
      })
      .strict()
      .optional(),
    profiles: z
      .record(z.string().regex(PROFILE_NAME_PATTERN, "invalid profile name"), modelProfileSchema)
      .optional(),
  })
  .strict();

export type ModelProfileConfig = z.infer<typeof modelProfileSchema>;
export type TauConfigFile = z.infer<typeof tauConfigSchema>;
