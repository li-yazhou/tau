import { z } from "zod";
import { defineTool, type AgentTool } from "../core/tool.js";
import type { SkillRegistry } from "../skills/types.js";

const loadSkillParameters = z.object({
  name: z
    .string()
    .min(1)
    .describe("Exact skill name listed in the Available Skills index"),
});

/**
 * Progressive-disclosure skill loader tool (`readOnly: true` -> L0 auto-allow).
 * Accepts a getter so `/reload` hot-refreshes the skill registry without recreating TauAgent.
 */
export function createLoadSkillTool(
  getRegistry: () => SkillRegistry
): AgentTool<typeof loadSkillParameters> {
  return defineTool({
    name: "load_skill",
    description:
      "Load the full Markdown instructions (SKILL.md) of an available skill by name for progressive disclosure.",
    readOnly: true,
    parameters: loadSkillParameters,
    async execute(args) {
      const registry = getRegistry();
      const loaded = registry.load(args.name);
      if (!loaded) {
        const available = registry
          .list()
          .map((s) => s.name)
          .join(", ");
        return {
          content: available
            ? `Skill "${args.name}" not found. Available skills: ${available}`
            : `Skill "${args.name}" not found. No skills are currently installed in .tau/skills/.`,
          isError: true,
        };
      }

      const content = [
        `[Skill: ${loaded.name}]`,
        `Base directory: ${loaded.baseDir}`,
        "",
        loaded.body || "(empty skill body)",
      ].join("\n");

      return {
        content,
        details: {
          name: loaded.name,
          filePath: loaded.filePath,
          baseDir: loaded.baseDir,
        },
      };
    },
  });
}
