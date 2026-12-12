import type { EvalCase } from "../types.js";
import { codingBasicCases } from "./coding-basic.js";
import { v030SuiteCases } from "./v030-suite.js";

export { codingBasicCases } from "./coding-basic.js";
export { v030SuiteCases } from "./v030-suite.js";

/** Complete v0.3.0 10-case trajectory evaluation suite */
export const allEvalCases: readonly EvalCase[] = [...codingBasicCases, ...v030SuiteCases];
