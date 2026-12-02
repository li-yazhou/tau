import { relative, resolve } from "node:path";

/**
 * Resolves a user/LLM-supplied path against cwd and prevents escaping the workspace root.
 */
export function resolveSafePath(cwd: string, targetPath: string): string {
  const root = resolve(cwd);
  const resolved = resolve(root, targetPath);
  const rel = relative(root, resolved);

  if (rel.startsWith("..") || rel === ".." || (rel.length > 0 && resolve(root, rel) !== resolved)) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}"`);
  }

  return resolved;
}
