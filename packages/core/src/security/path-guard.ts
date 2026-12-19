import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export type PathAccessMode = "read" | "write";
export type PathAccessPolicy = "workspace" | "unrestricted";

export interface SafePathOptions {
  readonly mode?: PathAccessMode;
  readonly access?: PathAccessPolicy;
}

/**
 * Resolves the effective path access policy. Unrestricted access is ONLY permitted when
 * explicitly passed programmatically or when running inside an explicitly opted-in container harness
 * (`TAU_CONTAINER_HARNESS=1` + `TAU_PATH_ACCESS=unrestricted`); never loaded from `.tau/config.json`.
 */
export function resolveDefaultPathAccess(): PathAccessPolicy {
  if (
    process.env["TAU_CONTAINER_HARNESS"] === "1" &&
    process.env["TAU_PATH_ACCESS"] === "unrestricted"
  ) {
    return "unrestricted";
  }
  return "workspace";
}

const SAFE_ENV_TEMPLATE_SUFFIXES = new Set(["example", "sample", "template"]);
const PRIVATE_KEY_BASENAMES = new Set(["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);

function isSensitiveSecretPath(relPosix: string): string | null {
  const segments = relPosix.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === ".env") {
      return `Access to secret file "${relPosix}" (.env) is blocked by security policy`;
    }
    if (lower.startsWith(".env.")) {
      const suffix = lower.slice(".env.".length);
      if (!SAFE_ENV_TEMPLATE_SUFFIXES.has(suffix)) {
        return `Access to secret file "${relPosix}" (${seg}) is blocked by security policy`;
      }
    }
  }

  const base = basename(relPosix).toLowerCase();
  if (PRIVATE_KEY_BASENAMES.has(base) || base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) {
    return `Access to private key/certificate "${relPosix}" is blocked by security policy`;
  }

  return null;
}

/**
 * Checks whether a workspace-relative path is protected from the requested access mode.
 * Returns a human-readable denial reason if protected, or null if allowed.
 */
export function getProtectedPathReason(relPath: string, mode: PathAccessMode): string | null {
  const relPosix = relPath.replace(/\\/g, "/").replace(/^\.\/+/, "");

  const secretReason = isSensitiveSecretPath(relPosix);
  if (secretReason) {
    return secretReason;
  }

  if (mode === "write") {
    if (relPosix === "" || relPosix === ".") {
      return "Refusing to overwrite workspace root directory";
    }
    if (relPosix === ".git" || relPosix.startsWith(".git/")) {
      return `Modifying git internal path "${relPosix}" is forbidden by security policy`;
    }
    if (relPosix === ".tau/backups" || relPosix.startsWith(".tau/backups/")) {
      return `Modifying tau backup snapshot path "${relPosix}" is forbidden by security policy`;
    }
    if (relPosix === ".tau/session.jsonl" || relPosix === ".tau/server-session.jsonl") {
      return `Modifying tau session log "${relPosix}" directly is forbidden by security policy`;
    }
  }

  return null;
}

function canonicalizeExistingOrNearest(absPath: string): string {
  const tail: string[] = [];
  let cursor = absPath;

  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return absPath;
    }
    tail.unshift(basename(cursor));
    cursor = parent;
  }

  const realBase = realpathSync(cursor);
  return tail.length > 0 ? join(realBase, ...tail) : realBase;
}

/**
 * Resolves a user/LLM-supplied path against cwd and enforces:
 * 1. Lexical containment inside workspace root
 * 2. Realpath containment (blocks symlink escape outside workspace root)
 * 3. Protected/sensitive path restrictions (.env, private keys, .git/, .tau/backups/)
 */
export function resolveSafePath(
  cwd: string,
  targetPath: string,
  options: SafePathOptions = {}
): string {
  const mode = options.mode ?? "read";
  const access = options.access ?? resolveDefaultPathAccess();
  const lexicalRoot = resolve(cwd);
  const lexicalResolved = resolve(lexicalRoot, targetPath);

  if (access === "unrestricted") {
    return canonicalizeExistingOrNearest(lexicalResolved);
  }

  const lexicalRel = relative(lexicalRoot, lexicalResolved);

  if (
    lexicalRel.startsWith("..") ||
    lexicalRel === ".." ||
    isAbsolute(lexicalRel)
  ) {
    // Allow read-only inspection of externalized tool outputs stored under $TAU_STATE_DIR/outputs
    const stateDir = process.env["TAU_STATE_DIR"]?.trim();
    if (mode === "read" && stateDir) {
      const outputsLexRoot = resolve(stateDir, "outputs");
      const outputsLexRel = relative(outputsLexRoot, lexicalResolved);
      if (
        outputsLexRel &&
        !outputsLexRel.startsWith("..") &&
        outputsLexRel !== ".." &&
        !isAbsolute(outputsLexRel)
      ) {
        const outputsRealRoot = existsSync(outputsLexRoot)
          ? realpathSync(outputsLexRoot)
          : outputsLexRoot;
        const realTarget = canonicalizeExistingOrNearest(lexicalResolved);
        const outputsRealRel = relative(outputsRealRoot, realTarget);
        if (
          outputsRealRel &&
          !outputsRealRel.startsWith("..") &&
          outputsRealRel !== ".." &&
          !isAbsolute(outputsRealRel)
        ) {
          const secretReason = isSensitiveSecretPath(outputsRealRel.replace(/\\/g, "/"));
          if (secretReason) {
            throw new Error(secretReason);
          }
          return realTarget;
        }
      }
    }
    throw new Error(`Path "${targetPath}" escapes workspace root "${lexicalRoot}"`);
  }

  const realRoot = existsSync(lexicalRoot) ? realpathSync(lexicalRoot) : lexicalRoot;
  const realTarget = canonicalizeExistingOrNearest(lexicalResolved);
  const realRel = relative(realRoot, realTarget);

  if (realRel.startsWith("..") || realRel === ".." || isAbsolute(realRel)) {
    throw new Error(
      `Path "${targetPath}" escapes workspace root "${realRoot}" via symlink`
    );
  }

  const protectedReason = getProtectedPathReason(realRel, mode);
  if (protectedReason) {
    throw new Error(protectedReason);
  }

  return realTarget;
}
