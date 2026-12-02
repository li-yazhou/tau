import type { AgentTool } from "../core/tool.js";
import { bashTool } from "./bash.js";
import { editTool } from "./edit.js";
import { readTool } from "./read.js";
import { writeTool } from "./write.js";

export { bashTool } from "./bash.js";
export { editTool } from "./edit.js";
export { resolveSafePath } from "./path-guard.js";
export { readTool } from "./read.js";
export { writeTool } from "./write.js";

/** Pi-style minimal 4-tool coding suite */
export const builtinTools: AgentTool[] = [readTool, writeTool, editTool, bashTool];
