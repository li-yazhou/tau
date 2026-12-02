import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { defineTool } from "../core/tool.js";
import { resolveSafePath } from "./path-guard.js";

export const editTool = defineTool({
  name: "edit",
  description:
    "Replace an exact, unique text snippet in a workspace file. Fails if oldText is not found or matches more than once.",
  parameters: z.object({
    path: z.string().min(1).describe("Relative path to the file inside the workspace"),
    oldText: z.string().min(1).describe("Exact existing text to replace (must match uniquely)"),
    newText: z.string().describe("Replacement text"),
  }),
  async execute(args, ctx) {
    const absPath = resolveSafePath(ctx.cwd, args.path);
    const original = await readFile(absPath, "utf8");

    const firstIndex = original.indexOf(args.oldText);
    if (firstIndex === -1) {
      return {
        content: `Edit failed: oldText was not found in "${args.path}".`,
        isError: true,
      };
    }

    const secondIndex = original.indexOf(args.oldText, firstIndex + args.oldText.length);
    if (secondIndex !== -1) {
      let count = 2;
      let cursor = secondIndex + args.oldText.length;
      while (true) {
        const next = original.indexOf(args.oldText, cursor);
        if (next === -1) break;
        count++;
        cursor = next + args.oldText.length;
      }
      return {
        content: `Edit failed: oldText matched ${count} times in "${args.path}". Include more surrounding context so it matches uniquely.`,
        isError: true,
      };
    }

    const updated =
      original.slice(0, firstIndex) +
      args.newText +
      original.slice(firstIndex + args.oldText.length);

    await writeFile(absPath, updated, "utf8");

    return {
      content: `Successfully edited "${args.path}".`,
      details: {
        path: args.path,
        replacedLength: args.oldText.length,
        insertedLength: args.newText.length,
      },
    };
  },
});
