import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ignore, { type Ignore } from "ignore";

function readIgnoreRules(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function normalizePosix(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Hierarchical `.gitignore` evaluator supporting:
 * - `<root>/.git/info/exclude`
 * - `<root>/.gitignore`
 * - Nested `<dir>/.gitignore` files at arbitrary depths
 * - Negation rules (`!pattern`) and directory-only rules (`dir/`)
 *
 * Rules are loaded lazily and cached per directory for the lifetime of a search call.
 */
export class GitIgnoreFilter {
  private readonly rootDir: string;
  private readonly dirCache = new Map<string, Ignore | null>();
  private readonly gitInfoExclude: Ignore | null;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    const excludeRules = readIgnoreRules(join(this.rootDir, ".git", "info", "exclude"));
    this.gitInfoExclude = excludeRules ? ignore().add(excludeRules) : null;
  }

  /**
   * Returns `true` if `relPosixPath` (relative to workspace root) is ignored by
   * `.git/info/exclude` or any ancestor `.gitignore`.
   */
  isIgnored(relPosixPath: string, isDirectory = false): boolean {
    const clean = normalizePosix(relPosixPath);
    if (!clean || clean === ".." || clean.startsWith("../")) return false;

    const segments = clean.split("/");
    let ignored = false;

    // 1. Check .git/info/exclude against ancestor dirs + target itself
    if (this.gitInfoExclude) {
      for (let i = 0; i < segments.length; i++) {
        const prefix = segments.slice(0, i + 1).join("/");
        const isDirStep = i < segments.length - 1 || isDirectory;
        const candidate = isDirStep ? `${prefix}/` : prefix;
        const result = this.gitInfoExclude.test(candidate);
        if (result.ignored) {
          ignored = true;
          if (i < segments.length - 1) return true;
        } else if (result.unignored) {
          ignored = false;
        }
      }
    }

    // 2. Walk directories top-down from workspace root ("") down to parent dir of target
    //    Checking each ancestor directory segment first: once an ancestor directory is ignored
    //    at a given level, Git does not descend into it (nested !negation cannot rescue it).
    for (let targetDepth = 0; targetDepth < segments.length; targetDepth++) {
      const targetPrefix = segments.slice(0, targetDepth + 1).join("/");
      const targetIsDir = targetDepth < segments.length - 1 || isDirectory;

      let stepIgnored: boolean = targetDepth === segments.length - 1 ? ignored : false;

      for (let dirDepth = 0; dirDepth <= targetDepth; dirDepth++) {
        const dirRel = dirDepth === 0 ? "" : segments.slice(0, dirDepth).join("/");
        const ig = this.getDirIgnore(dirRel);
        if (!ig) continue;

        const subRel = dirDepth === 0 ? targetPrefix : segments.slice(dirDepth, targetDepth + 1).join("/");
        const candidate = targetIsDir ? `${subRel}/` : subRel;
        const res = ig.test(candidate);
        if (res.ignored) {
          stepIgnored = true;
        } else if (res.unignored) {
          stepIgnored = false;
        }
      }

      if (targetDepth < segments.length - 1 && stepIgnored) {
        // An ancestor directory is ignored -> entire subtree is ignored
        return true;
      }
      if (targetDepth === segments.length - 1) {
        ignored = stepIgnored;
      }
    }

    return ignored;
  }

  private getDirIgnore(dirRel: string): Ignore | null {
    if (this.dirCache.has(dirRel)) {
      return this.dirCache.get(dirRel) ?? null;
    }
    const ignoreFile = dirRel
      ? join(this.rootDir, dirRel, ".gitignore")
      : join(this.rootDir, ".gitignore");
    const raw = readIgnoreRules(ignoreFile);
    const compiled = raw ? ignore().add(raw) : null;
    this.dirCache.set(dirRel, compiled);
    return compiled;
  }
}
