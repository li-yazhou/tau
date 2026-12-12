import { spawn, spawnSync } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { z } from "zod";
import { defineTool, type AgentTool } from "@tau/core";
import { GitIgnoreFilter } from "./gitignore.js";
import { compileGlobRegExp, isTauRuntimeArtifact } from "./glob.js";
import { externalizeLargeOutput } from "./output-store.js";
import { getProtectedPathReason, resolveSafePath } from "./path-guard.js";

const DEFAULT_MAX_MATCHES = 100;
const MAX_MATCHES_CAP = 500;
const MAX_LINE_PREVIEW_CHARS = 300;
const MAX_NODE_FILE_BYTES = 2 * 1024 * 1024;
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "coverage", ".next", ".cache"]);

export interface GrepToolOptions {
  /** Force pure-Node search fallback instead of ripgrep (useful for testing) */
  readonly forceNodeFallback?: boolean;
}

let cachedRgAvailable: boolean | null = null;

function isRipgrepAvailable(): boolean {
  if (cachedRgAvailable !== null) {
    return cachedRgAvailable;
  }
  try {
    const probe = spawnSync("rg", ["--version"], { stdio: "ignore", timeout: 2000 });
    cachedRgAvailable = probe.status === 0;
  } catch {
    cachedRgAvailable = false;
  }
  return cachedRgAvailable;
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function formatLineSnippet(text: string): string {
  const cleaned = text.replace(/\r$/, "");
  if (cleaned.length <= MAX_LINE_PREVIEW_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_LINE_PREVIEW_CHARS)}...`;
}

async function isProbablyBinaryFile(absPath: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(absPath, "r");
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  } finally {
    await handle?.close();
  }
}

interface GrepMatch {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

async function runRipgrep(params: {
  rootDir: string;
  searchTarget: string;
  includeTauRuntime: boolean;
  pattern: string;
  glob?: string;
  caseSensitive: boolean;
  fixedStrings: boolean;
  maxMatches: number;
  signal: AbortSignal;
}): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
  const rgArgs: string[] = [
    "--line-number",
    "--no-heading",
    "--color=never",
    "--with-filename",
    "--glob=!.git",
    "--glob=!node_modules",
    "--glob=!dist",
    "--glob=!.env",
    "--glob=!.env.*",
    "--glob=!*.pem",
    "--glob=!*.key",
  ];

  if (params.includeTauRuntime) {
    rgArgs.push("--no-ignore");
  } else {
    rgArgs.push(
      "--no-require-git",
      "--glob=!.tau/backups",
      "--glob=!.tau/outputs",
      "--glob=!.tau/sessions",
      "--glob=!.tau/acp-sessions",
      "--glob=!.tau/*.jsonl",
      "--glob=!.tau/**/*.jsonl"
    );
  }

  if (!params.caseSensitive) {
    rgArgs.push("-i");
  }
  if (params.fixedStrings) {
    rgArgs.push("-F");
  }
  if (params.glob) {
    rgArgs.push("-g", params.glob);
  }

  rgArgs.push("--", params.pattern, params.searchTarget);

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("rg", rgArgs, {
      cwd: params.rootDir,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const matches: GrepMatch[] = [];
    let truncated = false;
    let buffer = "";
    let stderrText = "";
    let settled = false;

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      params.signal.removeEventListener("abort", onAbort);
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise({ matches, truncated });
      }
    };

    const onAbort = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      finish(new Error("grep aborted"));
    };
    params.signal.addEventListener("abort", onAbort, { once: true });

    const consumeLine = (rawLine: string): void => {
      if (!rawLine || truncated) return;
      const firstColon = rawLine.indexOf(":");
      if (firstColon === -1) return;
      const secondColon = rawLine.indexOf(":", firstColon + 1);
      if (secondColon === -1) return;

      const rawFile = rawLine.slice(0, firstColon);
      const lineNum = Number(rawLine.slice(firstColon + 1, secondColon));
      const text = rawLine.slice(secondColon + 1);
      if (!Number.isInteger(lineNum) || lineNum < 1) return;

      const relFile = relative(params.rootDir, resolve(params.rootDir, rawFile)).replace(/\\/g, "/");
      if (
        getProtectedPathReason(relFile, "read") ||
        (!params.includeTauRuntime && isTauRuntimeArtifact(relFile))
      ) {
        return;
      }

      if (matches.length >= params.maxMatches) {
        truncated = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
        return;
      }

      matches.push({ file: relFile, line: lineNum, text: formatLineSnippet(text) });
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        consumeLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrText.length < 1024) {
        stderrText += chunk;
      }
    });

    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (buffer.trim()) {
        consumeLine(buffer);
      }
      // rg returns exit code 0 (matches), 1 (no matches), 2 (regex/IO error)
      if (!truncated && code === 2) {
        finish(new Error(stderrText.trim() || "ripgrep search error"));
        return;
      }
      finish();
    });
  });
}

async function runNodeGrep(params: {
  rootDir: string;
  searchTarget: string;
  includeTauRuntime: boolean;
  pattern: string;
  glob?: string;
  caseSensitive: boolean;
  fixedStrings: boolean;
  maxMatches: number;
  signal: AbortSignal;
}): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
  let matcher: (line: string) => boolean;
  if (params.fixedStrings) {
    const needle = params.caseSensitive ? params.pattern : params.pattern.toLowerCase();
    matcher = (line) => (params.caseSensitive ? line : line.toLowerCase()).includes(needle);
  } else {
    const regex = new RegExp(params.pattern, params.caseSensitive ? "" : "i");
    matcher = (line) => regex.test(line);
  }

  const globFilter = params.glob ? compileGlobRegExp(params.glob) : null;
  const gitIgnore = new GitIgnoreFilter(params.rootDir);
  const searchTargetRel = relative(params.rootDir, params.searchTarget).replace(/\\/g, "/");
  const targetStat = await stat(params.searchTarget);
  const explicitTargetIgnored =
    params.includeTauRuntime ||
    (searchTargetRel !== "" && gitIgnore.isIgnored(searchTargetRel, targetStat.isDirectory()));

  const matches: GrepMatch[] = [];
  let truncated = false;

  const inspectFile = async (absFile: string): Promise<void> => {
    if (truncated || params.signal.aborted) return;
    const relFile = relative(params.rootDir, absFile).replace(/\\/g, "/");
    if (
      getProtectedPathReason(relFile, "read") ||
      (!params.includeTauRuntime && isTauRuntimeArtifact(relFile)) ||
      (!explicitTargetIgnored && gitIgnore.isIgnored(relFile, false))
    ) {
      return;
    }

    if (globFilter) {
      const candidate = globFilter.matchBasename ? basename(absFile) : relFile;
      if (!globFilter.regex.test(candidate)) return;
    }

    let fileStat;
    try {
      fileStat = await stat(absFile);
    } catch {
      return;
    }
    if (!fileStat.isFile() || fileStat.size > MAX_NODE_FILE_BYTES) {
      return;
    }
    if (await isProbablyBinaryFile(absFile)) {
      return;
    }

    let content: string;
    try {
      content = await readFile(absFile, "utf8");
    } catch {
      return;
    }

    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      if (params.signal.aborted) return;
      const lineText = lines[idx] ?? "";
      if (matcher(lineText)) {
        if (matches.length >= params.maxMatches) {
          truncated = true;
          return;
        }
        matches.push({
          file: relFile,
          line: idx + 1,
          text: formatLineSnippet(lineText),
        });
      }
    }
  };

  const walk = async (dir: string): Promise<void> => {
    if (truncated || params.signal.aborted) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareAscii(a.name, b.name));

    for (const entry of entries) {
      if (truncated || params.signal.aborted) return;
      const absChild = join(dir, entry.name);
      const relChild = relative(params.rootDir, absChild).replace(/\\/g, "/");

      if (entry.isDirectory()) {
        if (
          IGNORED_DIRS.has(entry.name) ||
          (!params.includeTauRuntime && isTauRuntimeArtifact(relChild)) ||
          (!explicitTargetIgnored && gitIgnore.isIgnored(relChild, true))
        ) {
          continue;
        }
        await walk(absChild);
      } else if (entry.isFile()) {
        await inspectFile(absChild);
      }
    }
  };

  if (targetStat.isFile()) {
    await inspectFile(params.searchTarget);
  } else if (targetStat.isDirectory()) {
    await walk(params.searchTarget);
  }

  return { matches, truncated };
}

const grepParameters = z.object({
  pattern: z.string().min(1).describe("Regular expression or literal string to search for"),
  path: z
    .string()
    .optional()
    .describe("Optional file or subdirectory relative to workspace root"),
  glob: z
    .string()
    .optional()
    .describe("Optional filename glob filter (e.g. '*.ts', 'src/**/*.md')"),
  caseSensitive: z
    .boolean()
    .optional()
    .describe("Whether matching is case-sensitive (default: true)"),
  fixedStrings: z
    .boolean()
    .optional()
    .describe("Treat pattern as a literal string instead of regex (default: false)"),
  maxMatches: z
    .number()
    .int()
    .min(1)
    .max(MAX_MATCHES_CAP)
    .optional()
    .describe(`Maximum number of matching lines to return (default: ${DEFAULT_MAX_MATCHES}, max: ${MAX_MATCHES_CAP})`),
});

export function createGrepTool(options: GrepToolOptions = {}): AgentTool<typeof grepParameters> {
  return defineTool({
    name: "grep",
    description:
      "Search file contents across the workspace using regex or literal text. Pure read-only tool; prefers ripgrep (rg) and falls back to pure Node.js automatically. Automatically ignores .git, node_modules, dist, binary files, and sensitive secrets.",
    readOnly: true,
    parameters: grepParameters,
    async execute(args, ctx) {
      if (ctx.signal.aborted) {
        return { content: "grep aborted.", isError: true };
      }

      const rootDir = resolveSafePath(ctx.cwd, ".", { mode: "read" });
      const searchTarget = args.path
        ? resolveSafePath(ctx.cwd, args.path, { mode: "read" })
        : rootDir;
      const searchTargetRel = relative(rootDir, searchTarget).replace(/\\/g, "/");
      const includeTauRuntime =
        searchTargetRel !== "" && isTauRuntimeArtifact(searchTargetRel);
      const caseSensitive = args.caseSensitive ?? true;
      const fixedStrings = args.fixedStrings ?? false;
      const maxMatches = args.maxMatches ?? DEFAULT_MAX_MATCHES;

      // Validate regex eagerly so invalid patterns produce a clear error
      if (!fixedStrings) {
        try {
          new RegExp(args.pattern, caseSensitive ? "" : "i");
        } catch (err) {
          return {
            content: `Invalid regex pattern "${args.pattern}": ${
              err instanceof Error ? err.message : String(err)
            }`,
            isError: true,
          };
        }
      }

      const useRg = !options.forceNodeFallback && isRipgrepAvailable();
      let result: { matches: GrepMatch[]; truncated: boolean };
      let engine: "rg" | "node" = useRg ? "rg" : "node";

      try {
        if (useRg) {
          result = await runRipgrep({
            rootDir,
            searchTarget,
            includeTauRuntime,
            pattern: args.pattern,
            ...(args.glob ? { glob: args.glob } : {}),
            caseSensitive,
            fixedStrings,
            maxMatches,
            signal: ctx.signal,
          });
        } else {
          result = await runNodeGrep({
            rootDir,
            searchTarget,
            includeTauRuntime,
            pattern: args.pattern,
            ...(args.glob ? { glob: args.glob } : {}),
            caseSensitive,
            fixedStrings,
            maxMatches,
            signal: ctx.signal,
          });
        }
      } catch (err) {
        if (ctx.signal.aborted) {
          return { content: "grep aborted.", isError: true };
        }
        if (useRg) {
          engine = "node";
          result = await runNodeGrep({
            rootDir,
            searchTarget,
            includeTauRuntime,
            pattern: args.pattern,
            ...(args.glob ? { glob: args.glob } : {}),
            caseSensitive,
            fixedStrings,
            maxMatches,
            signal: ctx.signal,
          });
        } else {
          return {
            content: `grep failed: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }

      if (ctx.signal.aborted) {
        return { content: "grep aborted.", isError: true };
      }

      const sorted = [...result.matches].sort((a, b) => {
        const cmp = compareAscii(a.file, b.file);
        return cmp !== 0 ? cmp : a.line - b.line;
      });

      if (sorted.length === 0) {
        return {
          content: `No matches found for "${args.pattern}"${args.path ? ` in "${args.path}"` : ""}.`,
          details: { count: 0, engine, truncated: false },
        };
      }

      const header = `[grep "${args.pattern}" | ${sorted.length} match(es) via ${engine}${
        result.truncated ? ` (capped at ${maxMatches})` : ""
      }]`;
      const body = sorted.map((m) => `${m.file}:${m.line}: ${m.text}`).join("\n");
      const stored = await externalizeLargeOutput({
        cwd: ctx.cwd,
        toolName: "grep",
        content: `${header}\n${body}`,
      });

      return {
        content: stored.content,
        details: {
          count: sorted.length,
          engine,
          truncated: result.truncated,
          externalized: stored.externalized,
          ...(stored.filePath ? { outputFile: stored.filePath } : {}),
        },
      };
    },
  });
}

export const grepTool = createGrepTool();
