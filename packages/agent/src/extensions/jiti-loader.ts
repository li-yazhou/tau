import { createJiti } from "jiti";
import type { ExtensionModuleLoader } from "@tau/core";

export interface JitiModuleLoaderOptions {
  /** Base module URL or file path used to anchor module resolution (defaults to `import.meta.url`) */
  readonly baseUrl?: string;
  /** Optional path aliases exposed to loaded extensions (e.g. `@tau/core`) */
  readonly alias?: Readonly<Record<string, string>>;
  /** Enable jiti debug logging */
  readonly debug?: boolean;
}

/**
 * Creates a `jiti`-backed `ExtensionModuleLoader` capable of loading and hot-reloading
 * `.ts`, `.js`, and `.mjs` extension files from arbitrary working directories under plain Node.js
 * without requiring `tsx` or native Node TS stripping flags.
 *
 * Uses `moduleCache: false`, `fsCache: false`, and `tryNative: false` so editing an extension
 * file and calling `reloadAll()` always picks up fresh code.
 */
export function createJitiModuleLoader(
  options: JitiModuleLoaderOptions = {}
): ExtensionModuleLoader {
  const baseUrl = options.baseUrl ?? import.meta.url;

  return async (filePath) => {
    const jiti = createJiti(baseUrl, {
      moduleCache: false,
      fsCache: false,
      interopDefault: false,
      tryNative: false,
      ...(options.alias ? { alias: { ...options.alias } } : {}),
      ...(options.debug ? { debug: true } : {}),
    });

    const loaded = await jiti.import<unknown>(filePath);
    if (typeof loaded === "function") {
      return { default: loaded };
    }
    if (loaded !== null && typeof loaded === "object") {
      return loaded as Record<string, unknown>;
    }
    return {};
  };
}
