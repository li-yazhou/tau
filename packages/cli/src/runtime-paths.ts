import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolves the Tau monorepo root directory regardless of whether code is executing from:
 * - source (`packages/cli/src/surfaces/*.ts` via `tsx`)
 * - compiled TS (`packages/cli/dist/...`)
 * - bundled standalone CLI (`packages/cli/dist-bin/tau.mjs`)
 *
 * Honors `TAU_ROOT` environment override when valid.
 */
export function resolveTauRepoRoot(startMetaUrl: string = import.meta.url): string | undefined {
  const envRoot = process.env["TAU_ROOT"]?.trim();
  if (envRoot && existsSync(envRoot)) {
    return resolve(envRoot);
  }

  let dir: string;
  try {
    dir = dirname(fileURLToPath(startMetaUrl));
  } catch {
    return undefined;
  }

  for (let depth = 0; depth < 7; depth++) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
        if (parsed.name === "tau" && existsSync(join(dir, "packages"))) {
          return dir;
        }
      } catch {
        // Ignore malformed package.json while walking up
      }
    }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }

  return undefined;
}

/**
 * Resolves the static WebUI build output directory (`packages/web/dist`).
 * Works both in source development (`tsx`) and bundled `tau` binary execution.
 */
export function resolveWebDistDir(startMetaUrl: string = import.meta.url): string {
  const repoRoot = resolveTauRepoRoot(startMetaUrl);
  if (repoRoot) {
    return join(repoRoot, "packages", "web", "dist");
  }
  return resolve(dirname(fileURLToPath(startMetaUrl)), "../../web/dist");
}
