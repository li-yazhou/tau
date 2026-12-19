import type { EvalCase, EvalSuiteName } from "../types.js";
import { codingBasicCases } from "./coding-basic.js";
import { createDenyAndExhaustCase, reliabilityEvalCases } from "./reliability.js";
import { v030SuiteCases } from "./v030-suite.js";

export { codingBasicCases } from "./coding-basic.js";
export { createDenyAndExhaustCase, reliabilityEvalCases } from "./reliability.js";
export { v030SuiteCases } from "./v030-suite.js";

/** Complete frozen v0.3.0 10-case trajectory evaluation suite (`--suite core`) */
export const allEvalCases: readonly EvalCase[] = [...codingBasicCases, ...v030SuiteCases];

export function resolveEvalSuite(suite: EvalSuiteName): readonly EvalCase[] {
  switch (suite) {
    case "core":
      return allEvalCases;
    case "reliability":
      return reliabilityEvalCases;
    case "all":
      return [...allEvalCases, ...reliabilityEvalCases];
  }
}
