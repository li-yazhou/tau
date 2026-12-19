import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FALLBACK_VERSION = "0.0.0-dev";

/** Optional build-time version injected by `tsup` when bundling standalone CLI artifacts. */
declare const __TAU_BUILD_VERSION__: string | undefined;

/**
 * Reads the canonical Tau version from the nearest Tau `package.json`.
 * Walks upward from `import.meta.url` so both source (`packages/core/src/version.ts`)
 * and bundled CLI outputs (`packages/cli/dist-bin/tau.mjs`) resolve the exact version.
 */
export function getTauVersion(startMetaUrl?: string): string {
  if (
    startMetaUrl === undefined &&
    typeof __TAU_BUILD_VERSION__ === "string" &&
    __TAU_BUILD_VERSION__.trim().length > 0
  ) {
    return __TAU_BUILD_VERSION__.trim();
  }
  const effectiveUrl = startMetaUrl ?? import.meta.url;
  try {
    let dir = dirname(fileURLToPath(effectiveUrl));
    for (let depth = 0; depth < 6; depth++) {
      const candidate = join(dir, "package.json");
      if (existsSync(candidate)) {
        const raw = readFileSync(candidate, "utf8");
        const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
        const name = typeof parsed.name === "string" ? parsed.name : "";
        const isTauPkg = name === "tau" || name.startsWith("@tau/");
        if (isTauPkg && typeof parsed.version === "string" && parsed.version.trim().length > 0) {
          return parsed.version.trim();
        }
      }
      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Fallback if package.json cannot be read
  }
  return FALLBACK_VERSION;
}

export const TAU_VERSION = getTauVersion();
