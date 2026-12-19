import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { ToolResultExternalizer } from "@tau/core";

export const DEFAULT_MAX_INLINE_BYTES = 32 * 1024;
const DEFAULT_HEAD_CHARS = 8 * 1024;
const DEFAULT_TAIL_CHARS = 4 * 1024;

export interface ExternalizeOutputOptions {
  readonly cwd: string;
  readonly toolName: string;
  readonly content: string;
  /** Byte threshold above which output is written to `.tau/outputs/` (default: 32KB) */
  readonly maxBytes?: number;
  readonly headChars?: number;
  readonly tailChars?: number;
}

export interface ExternalizedOutputResult {
  readonly content: string;
  readonly externalized: boolean;
  readonly filePath?: string;
  readonly totalBytes: number;
  readonly totalLines: number;
}

function sanitizeTag(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9_-]+/g, "_") || "tool";
}

function resolveOutputsDir(root: string): { readonly dir: string; readonly external: boolean } {
  const externalStateDir = process.env["TAU_STATE_DIR"]?.trim();
  if (externalStateDir) {
    return { dir: join(resolve(externalStateDir), "outputs"), external: true };
  }
  return { dir: join(root, ".tau", "outputs"), external: false };
}

/**
 * Externalizes oversized tool output (> `maxBytes`, default 32KB) to
 * `<cwd>/.tau/outputs/<timestamp>-<tool>-<id>.txt` (or `$TAU_STATE_DIR/outputs/` when set)
 * and returns a compact head+tail preview along with the path for targeted `read`.
 */
export async function externalizeLargeOutput(
  options: ExternalizeOutputOptions
): Promise<ExternalizedOutputResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_INLINE_BYTES;
  const totalBytes = Buffer.byteLength(options.content, "utf8");
  const totalLines = options.content.length === 0 ? 0 : options.content.split(/\r?\n/).length;

  if (totalBytes <= maxBytes) {
    return {
      content: options.content,
      externalized: false,
      totalBytes,
      totalLines,
    };
  }

  const root = resolve(options.cwd);
  const { dir: outputsDir, external } = resolveOutputsDir(root);
  await mkdir(outputsDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const shortId = randomBytes(4).toString("hex");
  const fileName = `${stamp}-${sanitizeTag(options.toolName)}-${shortId}.txt`;
  const absPath = join(outputsDir, fileName);
  await writeFile(absPath, options.content, "utf8");

  const displayPath = external ? absPath : relative(root, absPath).replace(/\\/g, "/");

  // Scale preview budgets gracefully when callers pass a small custom maxBytes
  const headBudget = Math.min(
    options.headChars ?? DEFAULT_HEAD_CHARS,
    Math.max(128, Math.floor(maxBytes * 0.5))
  );
  const tailBudget = Math.min(
    options.tailChars ?? DEFAULT_TAIL_CHARS,
    Math.max(64, Math.floor(maxBytes * 0.25))
  );

  const head = options.content.slice(0, headBudget).trimEnd();
  const tail = options.content.slice(Math.max(headBudget, options.content.length - tailBudget)).trimStart();

  const notice =
    `... [Output externalized: ${totalBytes} bytes (${totalLines} lines) saved to ${displayPath}. ` +
    `Use \`read\` with path="${displayPath}" and offset/limit to inspect specific ranges] ...`;

  const preview = tail.length > 0 ? `${head}\n\n${notice}\n\n${tail}` : `${head}\n\n${notice}`;

  return {
    content: preview,
    externalized: true,
    filePath: displayPath,
    totalBytes,
    totalLines,
  };
}

/**
 * Creates a `ToolResultExternalizer` callback for `@tau/core`'s `ToolResultPruner`
 * that spills un-externalized oversized historical tool results into `<cwd>/.tau/outputs/`
 * (or `$TAU_STATE_DIR/outputs/` when `TAU_STATE_DIR` is set).
 */
export function createToolResultExternalizer(cwd: string): ToolResultExternalizer {
  const root = resolve(cwd);
  return async ({ toolName, content }) => {
    const { dir: outputsDir, external } = resolveOutputsDir(root);
    await mkdir(outputsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const shortId = randomBytes(4).toString("hex");
    const fileName = `${stamp}-pruned-${sanitizeTag(toolName)}-${shortId}.txt`;
    const absPath = join(outputsDir, fileName);
    await writeFile(absPath, content, "utf8");
    return external ? absPath : relative(root, absPath).replace(/\\/g, "/");
  };
}
