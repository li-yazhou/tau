import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { backupBeforeWrite, defineTool, resolveSafePath } from "@tau/core";

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findMatchIndices(haystack: string, needle: string): number[] {
  const indices: number[] = [];
  let cursor = 0;
  while (cursor <= haystack.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) break;
    indices.push(idx);
    cursor = idx + needle.length;
  }
  return indices;
}

function findTrimmedLineHint(content: string, needle: string): number | undefined {
  const firstLine = needle.split(/\r?\n/)[0]?.trim();
  if (!firstLine) return undefined;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.trim().includes(firstLine)) {
      return i + 1;
    }
  }
  return undefined;
}

export const editTool = defineTool({
  name: "edit",
  description:
    "Replace an exact text snippet in a file (preserves CRLF/LF line endings) and snapshots the original before writing. Fails if oldText is not found or matches more than once (unless replaceAll: true).",
  parameters: z.object({
    path: z
      .string()
      .min(1)
      .describe("Path to the file (relative to the workspace, or absolute when permitted)"),
    oldText: z.string().min(1).describe("Exact existing text to replace"),
    newText: z.string().describe("Replacement text"),
    replaceAll: z
      .boolean()
      .optional()
      .describe("Replace every occurrence of oldText when true (default: false)"),
  }),
  async execute(args, ctx) {
    if (args.oldText === args.newText) {
      return {
        content: `Edit skipped: oldText and newText are identical for "${args.path}".`,
        isError: true,
      };
    }

    const absPath = resolveSafePath(ctx.cwd, args.path, { mode: "write" });
    const original = await readFile(absPath, "utf8");
    const usesCrlf = original.includes("\r\n");

    let workingText = original;
    let searchText = args.oldText;
    let replaceText = args.newText;
    let normalizedCrlf = false;

    let matches = findMatchIndices(workingText, searchText);
    if (matches.length === 0 && usesCrlf) {
      workingText = original.replace(/\r\n/g, "\n");
      searchText = args.oldText.replace(/\r\n/g, "\n");
      replaceText = args.newText.replace(/\r\n/g, "\n");
      matches = findMatchIndices(workingText, searchText);
      normalizedCrlf = matches.length > 0;
    }

    if (matches.length === 0) {
      const totalLines = original.split(/\r?\n/).length;
      const hintLine = findTrimmedLineHint(original, args.oldText);
      const hint =
        hintLine !== undefined
          ? ` A similar line appears near line ${hintLine}; re-read around that line and copy exact indentation/whitespace.`
          : ` File has ${totalLines} lines; re-read the target region to verify exact text.`;
      return {
        content: `Edit failed: oldText was not found in "${args.path}".${hint}`,
        isError: true,
      };
    }

    if (matches.length > 1 && !args.replaceAll) {
      const lineNums = matches
        .slice(0, 8)
        .map((idx) => lineNumberAt(workingText, idx))
        .join(", ");
      const more = matches.length > 8 ? ", ..." : "";
      return {
        content: `Edit failed: oldText matched ${matches.length} times in "${args.path}" (lines: ${lineNums}${more}). Include more surrounding context so it matches uniquely, or set replaceAll: true.`,
        isError: true,
      };
    }

    const backup = await backupBeforeWrite(ctx.cwd, absPath);

    let updated: string;
    if (args.replaceAll && matches.length > 1) {
      updated = workingText.split(searchText).join(replaceText);
    } else {
      const firstIndex = matches[0]!;
      updated =
        workingText.slice(0, firstIndex) +
        replaceText +
        workingText.slice(firstIndex + searchText.length);
    }

    if (normalizedCrlf) {
      updated = updated.replace(/\n/g, "\r\n");
    }

    await writeFile(absPath, updated, "utf8");

    const backupNote = backup ? ` (backup: ${backup.relativeBackupPath})` : "";
    const countNote = matches.length > 1 ? ` (${matches.length} occurrences)` : "";
    return {
      content: `Successfully edited "${args.path}"${countNote}${backupNote}.`,
      details: {
        path: args.path,
        replacements: matches.length,
        replacedLength: searchText.length,
        insertedLength: replaceText.length,
        ...(backup ? { backupPath: backup.relativeBackupPath } : {}),
      },
    };
  },
});
