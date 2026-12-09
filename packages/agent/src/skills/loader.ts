import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { LoadedSkill, SkillMetadata, SkillRegistry } from "./types.js";

export interface ParsedSkillDocument {
  readonly name?: string;
  readonly description?: string;
  readonly body: string;
}

export interface DiscoverSkillsOptions {
  /** Additional skill root directories to scan besides `<cwd>/.tau/skills` */
  readonly extraDirs?: readonly string[];
  readonly onWarning?: (message: string) => void;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Lightweight zero-dependency YAML frontmatter parser for SKILL.md files.
 * Extracts `name` and `description` (including multiline block scalars) and returns the markdown body.
 */
export function parseSkillFrontmatter(raw: string): ParsedSkillDocument {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized.trim() };
  }

  const endMarker = normalized.indexOf("\n---", 4);
  if (endMarker === -1) {
    return { body: normalized.trim() };
  }

  const frontmatterText = normalized.slice(4, endMarker);
  const afterMarker = normalized.slice(endMarker + 4);
  const body = afterMarker.replace(/^\n+/, "").trim();

  const lines = frontmatterText.split("\n");
  const fields: Record<string, string> = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || /^\s*#/.test(line)) continue;

    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match || !match[1]) continue;

    const key = match[1].toLowerCase();
    const rest = (match[2] ?? "").trim();

    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      const blockLines: string[] = [];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine === undefined) break;
        if (nextLine.trim() === "" || /^\s+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          i++;
        } else {
          break;
        }
      }
      const sep = rest.startsWith(">") ? " " : "\n";
      fields[key] = blockLines.join(sep).trim();
    } else {
      fields[key] = unquoteYamlScalar(rest);
    }
  }

  return {
    ...(fields["name"] ? { name: fields["name"] } : {}),
    ...(fields["description"] ? { description: fields["description"] } : {}),
    body,
  };
}

class DefaultSkillRegistry implements SkillRegistry {
  private readonly ordered: readonly SkillMetadata[];
  private readonly byName: ReadonlyMap<string, SkillMetadata>;

  constructor(skills: readonly SkillMetadata[]) {
    // Byte-stable ASCII lexicographical ordering for Prompt Cache stability
    this.ordered = [...skills].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );
    const map = new Map<string, SkillMetadata>();
    for (const skill of this.ordered) {
      map.set(skill.name, skill);
    }
    this.byName = map;
  }

  list(): readonly SkillMetadata[] {
    return this.ordered;
  }

  get(name: string): SkillMetadata | undefined {
    return this.byName.get(name.trim());
  }

  load(name: string): LoadedSkill | undefined {
    const meta = this.get(name);
    if (!meta || !existsSync(meta.filePath)) {
      return undefined;
    }
    const raw = readFileSync(meta.filePath, "utf8");
    const parsed = parseSkillFrontmatter(raw);
    return {
      ...meta,
      body: parsed.body,
    };
  }

  buildPromptIndex(): string {
    if (this.ordered.length === 0) {
      return "";
    }

    const lines = [
      "## Available Skills",
      "Call `load_skill` with the exact skill name when a task matches one of the skills below:",
      ...this.ordered.map((s) => `- ${s.name}: ${s.description}`),
    ];
    return lines.join("\n");
  }
}

/**
 * Scans `<cwd>/.tau/skills/<dir>/SKILL.md` (and optional `extraDirs`), parses lightweight
 * metadata frontmatter, and builds a deterministic lexicographically sorted SkillRegistry.
 */
export function discoverSkills(
  cwd: string,
  options: DiscoverSkillsOptions = {}
): SkillRegistry {
  const root = resolve(cwd);
  const dirsToScan = [join(root, ".tau", "skills"), ...(options.extraDirs ?? []).map((d) => resolve(d))];
  const byName = new Map<string, SkillMetadata>();

  for (const skillsRoot of dirsToScan) {
    if (!existsSync(skillsRoot)) continue;

    let entries;
    try {
      entries = readdirSync(skillsRoot, { withFileTypes: true });
    } catch (err) {
      options.onWarning?.(
        `[tau:skills] Failed to read skills directory "${skillsRoot}": ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      continue;
    }

    const sortedEntries = entries.sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );

    for (const entry of sortedEntries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = join(skillsRoot, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) continue;

      try {
        const raw = readFileSync(skillFile, "utf8");
        const parsed = parseSkillFrontmatter(raw);
        const name = (parsed.name ?? entry.name).trim();
        const description = (
          parsed.description ?? `Skill loaded from ${basename(dirname(skillFile))}/SKILL.md`
        ).trim();

        if (!name) continue;
        byName.set(name, {
          name,
          description,
          filePath: skillFile,
          baseDir: dirname(skillFile),
        });
      } catch (err) {
        options.onWarning?.(
          `[tau:skills] Failed to parse "${skillFile}": ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  return new DefaultSkillRegistry([...byName.values()]);
}
