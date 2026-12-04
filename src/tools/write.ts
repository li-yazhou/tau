import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { defineTool } from "../core/tool.js";
import { backupBeforeWrite } from "../security/backup.js";
import { resolveSafePath } from "./path-guard.js";

export const writeTool = defineTool({
  name: "write",
  description:
    "Create or overwrite a file in the workspace. Automatically creates parent directories and backs up existing files to .tau/backups/ before overwriting.",
  parameters: z.object({
    path: z.string().min(1).describe("Relative path to the file inside the workspace"),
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
