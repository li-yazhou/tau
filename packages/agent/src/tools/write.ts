import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { backupBeforeWrite, defineTool, resolveSafePath } from "@tau/core";

export const writeTool = defineTool({
  name: "write",
  description:
    "Create or overwrite a file. Automatically creates parent directories and snapshots existing files before overwriting.",
  parameters: z.object({
    path: z
      .string()
      .min(1)
      .describe("Path to the file (relative to the workspace, or absolute when permitted)"),
    content: z.string().describe("Full UTF-8 content to write to the file"),
  }),
  async execute(args, ctx) {
    const absPath = resolveSafePath(ctx.cwd, args.path, { mode: "write" });
    const backup = await backupBeforeWrite(ctx.cwd, absPath);

    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, args.content, "utf8");

    const bytes = Buffer.byteLength(args.content, "utf8");
    const lines = args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;
    const backupNote = backup ? ` (backup: ${backup.relativeBackupPath})` : "";

    return {
      content: `Wrote ${bytes} bytes (${lines} lines) to "${args.path}"${backupNote}.`,
      details: {
        path: args.path,
        bytes,
        lines,
        ...(backup ? { backupPath: backup.relativeBackupPath } : {}),
      },
    };
  },
});
