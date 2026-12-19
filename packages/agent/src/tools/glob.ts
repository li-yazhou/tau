import { stat } from "node:fs/promises";
import { relative } from "node:path";
import { glob as tinyGlob } from "tinyglobby";
import { z } from "zod";
import { defineTool, getProtectedPathReason, resolveSafePath } from "@tau/core";
import { compareAscii } from "../utils.js";
import { GitIgnoreFilter } from "./gitignore.js";
import { externalizeLargeOutput } from "./output-store.js";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const DEFAULT_IGNORED_GLOBS = [
  "**/.git/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/coverage/**",
  "**/.next/**",
  "**/.cache/**",
];

const TAU_RUNTIME_IGNORED_DIRS = new Set([
  ".tau/attachments",
  ".tau/backups",
  ".tau/outputs",
  ".tau/sessions",
  ".tau/acp-sessions",
]);

const TAU_RUNTIME_IGNORED_GLOBS = [
  ".tau/attachments/**",
  ".tau/backups/**",
  ".tau/outputs/**",
  ".tau/sessions/**",
  ".tau/acp-sessions/**",
  ".tau/*.jsonl",
  ".tau/**/*.jsonl",
];

/**
 * Returns true when a workspace-relative POSIX path points to Tau's own runtime
 * artifacts (backups, externalized tool outputs, session/trace JSONL logs) that
 * should be excluded from default workspace-wide retrieval to avoid self-pollution.
 * User-authored `.tau/skills/`, `.tau/extensions/`, `.tau/memory.md`, `.tau/mcp.json`
 * remain searchable.
 */
export function isTauRuntimeArtifact(relPosix: string): boolean {
  const normalized = relPosix.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  for (const dir of TAU_RUNTIME_IGNORED_DIRS) {
    if (normalized === dir || normalized.startsWith(`${dir}/`)) {
      return true;
    }
  }
  if (normalized.startsWith(".tau/") && normalized.endsWith(".jsonl")) {
    return true;
  }
  return false;
}

/**
 * Compiles a POSIX glob pattern (`*`, `**`, `?`, `{a,b}`, `[abc]`) into a RegExp.
 * Patterns without a `/` match either the full relative path or basename (e.g. `*.ts`).
 */
export function compileGlobRegExp(pattern: string): { regex: RegExp; matchBasename: boolean } {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const matchBasename = !normalized.includes("/");

  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === undefined) continue;

    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        // Consume `**/` as zero or more directory segments
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
      continue;
    }

    if (ch === "?") {
      re += "[^/]";
      continue;
    }

    if (ch === "{") {
      const closeIdx = normalized.indexOf("}", i + 1);
      if (closeIdx !== -1) {
        const alternatives = normalized
          .slice(i + 1, closeIdx)
          .split(",")
          .map((alt) =>
            alt
              .replace(/[.+^$|()[\]\\]/g, "\\$&")
              .replace(/\*\*/g, ".*")
              .replace(/\*/g, "[^/]*")
              .replace(/\?/g, "[^/]")
          );
        re += `(?:${alternatives.join("|")})`;
        i = closeIdx;
        continue;
      }
    }

    if (ch === "[") {
      const closeIdx = normalized.indexOf("]", i + 1);
      if (closeIdx !== -1) {
        const inner = normalized.slice(i + 1, closeIdx).replace(/^!/, "^");
        re += `[${inner}]`;
        i = closeIdx;
        continue;
      }
    }

    re += ch.replace(/[.+^$|()[\]\\]/g, "\\$&");
  }
  re += "$";

  return { regex: new RegExp(re), matchBasename };
}

function normalizeTinyGlobPatterns(rawPattern: string): string[] {
  const trimmed = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed) return [];
  // Bare basename patterns (e.g. `*.ts`) match files at any depth for parity with previous behavior
  if (!trimmed.includes("/")) {
    return [trimmed, `**/${trimmed}`];
  }
  return [trimmed];
}

export const globTool = defineTool({
  name: "glob",
  description:
    "Find files in the workspace matching a glob pattern (e.g. '**/*.ts', 'src/**/*.test.ts', '*.md'). Pure read-only tool; respects nested .gitignore rules and automatically ignores .git, node_modules, dist, runtime artifacts, and sensitive files.",
  readOnly: true,
  parameters: z.object({
    pattern: z.string().min(1).describe("Glob pattern (e.g. '**/*.ts', 'docs/*.md')"),
    path: z
      .string()
      .optional()
      .describe("Optional subdirectory relative to workspace root to search within"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(
        `Maximum number of matching file paths to return (default: ${DEFAULT_LIMIT}, max: ${MAX_LIMIT})`
      ),
  }),
  async execute(args, ctx) {
    if (ctx.signal.aborted) {
      return { content: "glob aborted.", isError: true };
    }

    const rootDir = resolveSafePath(ctx.cwd, ".", { mode: "read" });
    const searchRoot = args.path
      ? resolveSafePath(ctx.cwd, args.path, { mode: "read" })
      : rootDir;
    const searchRootRel = relative(rootDir, searchRoot).replace(/\\/g, "/");
    const includeTauRuntime = searchRootRel !== "" && isTauRuntimeArtifact(searchRootRel);
    const limit = args.limit ?? DEFAULT_LIMIT;

    const rootStat = await stat(searchRoot);
    if (!rootStat.isDirectory()) {
      return {
        content: `Path "${args.path ?? "."}" is not a directory.`,
        isError: true,
      };
    }

    const gitIgnore = new GitIgnoreFilter(rootDir);
    // If caller explicitly targeted an ignored subdirectory (e.g. `.tau/outputs` or a gitignored dir),
    // skip workspace-level gitignore filtering so explicit inspection still works.
    const explicitTargetIgnored =
      includeTauRuntime ||
      (searchRootRel !== "" && gitIgnore.isIgnored(searchRootRel, true));

    const ignoreGlobs = [
      ...DEFAULT_IGNORED_GLOBS,
      ...(!includeTauRuntime && searchRootRel === "" ? TAU_RUNTIME_IGNORED_GLOBS : []),
    ];

    const patterns = normalizeTinyGlobPatterns(args.pattern);
    const rawMatches = await tinyGlob(patterns, {
      cwd: searchRoot,
      onlyFiles: true,
      dot: true,
      followSymbolicLinks: false,
      expandDirectories: false,
      ignore: ignoreGlobs,
      signal: ctx.signal,
    });

    if (ctx.signal.aborted) {
      return { content: "glob aborted.", isError: true };
    }

    const filtered: string[] = [];
    for (const relFromSearch of rawMatches) {
      const normalizedFromSearch = relFromSearch.replace(/\\/g, "/");
      const relFromWorkspace = searchRootRel
        ? `${searchRootRel}/${normalizedFromSearch}`
        : normalizedFromSearch;

      if (
        getProtectedPathReason(relFromWorkspace, "read") ||
        (!includeTauRuntime && isTauRuntimeArtifact(relFromWorkspace))
      ) {
        continue;
      }
      if (!explicitTargetIgnored && gitIgnore.isIgnored(relFromWorkspace, false)) {
        continue;
      }
      filtered.push(relFromWorkspace);
    }

    filtered.sort(compareAscii);
    const truncatedByLimit = filtered.length > limit;
    const matches = truncatedByLimit ? filtered.slice(0, limit) : filtered;

    if (matches.length === 0) {
      return {
        content: `No files matched pattern "${args.pattern}"${args.path ? ` under "${args.path}"` : ""}.`,
        details: { count: 0, truncated: false },
      };
    }

    const header = `[glob "${args.pattern}" | ${matches.length} file(s)${
      truncatedByLimit ? ` (capped at limit ${limit})` : ""
    }]`;
    const rawContent = `${header}\n${matches.join("\n")}`;
    const stored = await externalizeLargeOutput({
      cwd: ctx.cwd,
      toolName: "glob",
      content: rawContent,
    });

    return {
      content: stored.content,
      details: {
        count: matches.length,
        truncated: truncatedByLimit,
        externalized: stored.externalized,
        ...(stored.filePath ? { outputFile: stored.filePath } : {}),
      },
    };
  },
});
