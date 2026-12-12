import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionRegistry } from "./registry.js";
import type { TauExtension } from "./types.js";

export interface LoadedExtensionHandle {
  readonly name: string;
  readonly filePath: string;
  unload(): void;
}

/**
 * Custom module loader for dynamic extensions (e.g. `@tau/agent`'s `jiti`-backed loader
 * for zero-config `.ts` hot-reloading from arbitrary working directories).
 */
export type ExtensionModuleLoader = (
  filePath: string,
  context: { readonly mtimeMs: number; readonly loadSeq: number }
) => Promise<Record<string, unknown>>;

export interface DynamicExtensionLoaderOptions {
  /** Override default `<cwd>/.tau/extensions` directory */
  extensionsDir?: string;
  /** Additional directories to scan after the primary directory */
  extraDirs?: string[];
  /** Custom module loader (defaults to native ESM `import()` with cache-busting query string) */
  moduleLoader?: ExtensionModuleLoader;
  /** Invoked when a file has no valid extension export */
  onWarning?: (filePath: string, message: string) => void;
  /** Invoked when loading or initializing an extension fails (isolated per file) */
  onError?: (filePath: string, error: unknown) => void;
}

const SUPPORTED_EXTENSIONS = new Set([".ts", ".js", ".mjs"]);

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Discovers candidate extension files in a directory (`*.ts`, `*.js`, `*.mjs`),
 * ignoring dotfiles and `.d.ts` declarations, sorted deterministically.
 */
export function discoverExtensionFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const ext = extname(entry.name).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) continue;

    files.push(resolve(join(dir, entry.name)));
  }

  files.sort(compareAscii);
  return files;
}

function extractExtensionExport(mod: Record<string, unknown>): TauExtension | null {
  if (typeof mod.default === "function") {
    return mod.default as TauExtension;
  }
  if (typeof mod.extension === "function") {
    return mod.extension as TauExtension;
  }
  return null;
}

function deriveExtensionName(filePath: string, mod: Record<string, unknown>): string {
  if (typeof mod.name === "string" && mod.name.trim().length > 0) {
    return mod.name.trim();
  }
  return basename(filePath, extname(filePath));
}

/**
 * Manages hot-reloadable dynamic extensions from `.tau/extensions/`.
 * - Uses ESM cache-busting query strings (`?v=<mtimeMs>-<seq>`) so updated files reload cleanly.
 * - Uses `ExtensionRegistry.useScoped` so `unloadAll()` / `reloadAll()` never leak hooks or tools.
 * - Isolates per-file syntax/runtime failures via `onError`.
 */
export class DynamicExtensionManager {
  private readonly cwd: string;
  private readonly registry: ExtensionRegistry;
  private readonly options: DynamicExtensionLoaderOptions;
  private readonly handles: LoadedExtensionHandle[] = [];
  private loadSeq = 0;

  constructor(
    cwd: string,
    registry: ExtensionRegistry,
    options: DynamicExtensionLoaderOptions = {}
  ) {
    this.cwd = resolve(cwd);
    this.registry = registry;
    this.options = options;
  }

  list(): readonly LoadedExtensionHandle[] {
    return this.handles;
  }

  unloadAll(): void {
    for (let i = this.handles.length - 1; i >= 0; i--) {
      this.handles[i]?.unload();
    }
    this.handles.length = 0;
  }

  async loadAll(): Promise<LoadedExtensionHandle[]> {
    const primaryDir = this.options.extensionsDir
      ? resolve(this.cwd, this.options.extensionsDir)
      : join(this.cwd, ".tau", "extensions");
    const scanDirs = [primaryDir, ...(this.options.extraDirs ?? []).map((d) => resolve(d))];

    const seenFiles = new Set<string>();
    const candidateFiles: string[] = [];
    for (const dir of scanDirs) {
      for (const file of discoverExtensionFiles(dir)) {
        if (!seenFiles.has(file)) {
          seenFiles.add(file);
          candidateFiles.push(file);
        }
      }
    }

    const loadedNow: LoadedExtensionHandle[] = [];

    for (const filePath of candidateFiles) {
      try {
        const mtimeMs = Math.trunc(statSync(filePath).mtimeMs);
        this.loadSeq += 1;
        const mod = this.options.moduleLoader
          ? await this.options.moduleLoader(filePath, { mtimeMs, loadSeq: this.loadSeq })
          : ((await import(`${pathToFileURL(filePath).href}?v=${mtimeMs}-${this.loadSeq}`)) as Record<
              string,
              unknown
            >);
        const extensionFn = extractExtensionExport(mod);

        if (!extensionFn) {
          this.options.onWarning?.(
            filePath,
            "Skipped: expected a default or named `extension` function export."
          );
          continue;
        }

        const unload = await this.registry.useScoped(extensionFn);
        const handle: LoadedExtensionHandle = {
          name: deriveExtensionName(filePath, mod),
          filePath,
          unload,
        };
        this.handles.push(handle);
        loadedNow.push(handle);
      } catch (err) {
        this.options.onError?.(filePath, err);
      }
    }

    return loadedNow;
  }

  async reloadAll(): Promise<LoadedExtensionHandle[]> {
    this.unloadAll();
    return this.loadAll();
  }
}

export async function loadExtensionsFromDir(
  dir: string,
  registry: ExtensionRegistry,
  options: Omit<DynamicExtensionLoaderOptions, "extensionsDir"> = {}
): Promise<LoadedExtensionHandle[]> {
  const manager = new DynamicExtensionManager(dir, registry, {
    ...options,
    extensionsDir: dir,
  });
  return manager.loadAll();
}
