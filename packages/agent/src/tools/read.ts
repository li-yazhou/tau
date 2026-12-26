import { open, readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { defineTool, resolveSafePath } from "@tau/core";

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 2000;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_LINE_CHARS = 8 * 1024;
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;

async function isBinaryFile(absPath: string): Promise<boolean> {
  const fh = await open(absPath, "r");
  try {
    const buf = Buffer.alloc(BINARY_PROBE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, BINARY_PROBE_BYTES, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    await fh.close();
  }
}

export const readTool = defineTool({
  name: "read",
  description:
    "Read a text file with 1-based line numbers. Supports pagination via offset and limit.",
  readOnly: true,
  parameters: z.object({
    path: z
      .string()
      .min(1)
      .describe("Path to the file (relative to the workspace, or absolute when permitted)"),
    offset: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("1-based starting line number (default: 1)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(`Maximum number of lines to read (default: ${DEFAULT_LIMIT}, max: ${MAX_LIMIT})`),
  }),
  async execute(args, ctx) {
    const absPath = resolveSafePath(ctx.cwd, args.path, { mode: "read" });
    const fileStat = await stat(absPath);
    if (fileStat.size > MAX_READ_FILE_BYTES) {
      return {
        content: `File "${args.path}" is too large to read directly (${fileStat.size} bytes; max ${MAX_READ_FILE_BYTES} bytes). Use \`grep\` or \`bash\` (e.g. \`sed -n\`, \`head\`, \`tail\`) to inspect targeted slices.`,
        isError: true,
      };
    }
    if (fileStat.size > 0 && (await isBinaryFile(absPath))) {
      return {
        content: `File "${args.path}" appears to be binary (${fileStat.size} bytes) and cannot be displayed as UTF-8 text.`,
        isError: true,
      };
    }
    const raw = await readFile(absPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;

    const startLine = args.offset ?? 1;
    const limit = args.limit ?? DEFAULT_LIMIT;

    if (startLine > totalLines) {
      return {
        content: `File "${args.path}" has only ${totalLines} lines (requested offset ${startLine}).`,
        isError: true,
      };
    }

    const endLine = Math.min(totalLines, startLine + limit - 1);
    const width = String(endLine).length;
    const formatted: string[] = [];
    let bytesUsed = 0;
    let truncatedByBytes = false;
    let actualEndLine = startLine - 1;

    for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
      const rawLine = lines[lineNum - 1] ?? "";
      const lineText =
        rawLine.length > MAX_LINE_CHARS
          ? `${rawLine.slice(0, MAX_LINE_CHARS)} ... [line truncated: ${rawLine.length} chars total]`
          : rawLine;
      const row = `${String(lineNum).padStart(width, " ")} | ${lineText}`;
      const rowBytes = Buffer.byteLength(row, "utf8") + 1;

      if (bytesUsed + rowBytes > MAX_OUTPUT_BYTES && formatted.length > 0) {
        truncatedByBytes = true;
        break;
      }

      formatted.push(row);
      bytesUsed += rowBytes;
      actualEndLine = lineNum;
    }

    const header = `[${args.path} | lines ${startLine}-${actualEndLine} of ${totalLines}${
      truncatedByBytes ? " (truncated at 32KB)" : ""
    }]`;

    return {
      content: `${header}\n${formatted.join("\n")}`,
      details: {
        path: args.path,
        startLine,
        endLine: actualEndLine,
        totalLines,
        truncatedByBytes,
      },
    };
  },
});
