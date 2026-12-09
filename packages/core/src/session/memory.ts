import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const INSTRUCTION_FILENAMES = ["AGENTS.md", "TAU.md"] as const;
const MEMORY_RELATIVE_PATH = join(".tau", "memory.md");

export interface ProjectContextBundle {
  /** Merged AGENTS.md / TAU.md text discovered from repo root down to cwd (Prompt Cache friendly) */
  readonly projectInstructions: string;
  /** Absolute paths of discovered instruction files in outermost-to-innermost order */
  readonly instructionFiles: readonly string[];
  /** Cross-session notes stored in `<cwd>/.tau/memory.md` */
  readonly memoryNotes: string;
  /** Resolved path to `<cwd>/.tau/memory.md` */
  readonly memoryFilePath: string;
}

export interface DiscoverInstructionsOptions {
  /** Stop walking upward at the nearest `.git` directory (default: true) */
  readonly stopAtGitRoot?: boolean;
}

/**
 * Walks upward from `cwd` (stopping at the nearest `.git` root by default, or staying
 * at `cwd` if no `.git` exists) and merges `AGENTS.md` / `TAU.md` from outermost to innermost.
 */
export function discoverProjectInstructions(
  cwd: string,
  options: DiscoverInstructionsOptions = {}
): { readonly content: string; readonly files: readonly string[] } {
  const stopAtGitRoot = options.stopAtGitRoot ?? true;
  const startDir = resolve(cwd);
  const dirsBottomUp: string[] = [];

  let cursor = startDir;
  let foundGitRoot = false;
  while (true) {
    dirsBottomUp.push(cursor);
    if (existsSync(join(cursor, ".git"))) {
      foundGitRoot = true;
      break;
    }
    if (!stopAtGitRoot) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
      continue;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // If no git root was found upward in default mode, only inspect `startDir` so unrelated
  // ancestor directories outside the workspace are never accidentally loaded.
  const dirsTopDown = foundGitRoot || !stopAtGitRoot ? dirsBottomUp.reverse() : [startDir];

  const files: string[] = [];
  const sections: string[] = [];

  for (const dir of dirsTopDown) {
    for (const fileName of INSTRUCTION_FILENAMES) {
      const candidate = join(dir, fileName);
      if (!existsSync(candidate)) continue;
      try {
        const text = readFileSync(candidate, "utf8").trim();
        if (!text) continue;
        files.push(candidate);
        const label = relative(startDir, candidate) || fileName;
        sections.push(`<!-- Project Instructions: ${label} -->\n${text}`);
      } catch {
        // Ignore unreadable instruction file
      }
    }
  }

  return {
    content: sections.join("\n\n"),
    files,
  };
}

/**
 * Reads `<cwd>/.tau/memory.md` if present, otherwise returns an empty string.
 */
export function readProjectMemory(cwd: string): string {
  const memoryPath = join(resolve(cwd), MEMORY_RELATIVE_PATH);
  if (!existsSync(memoryPath)) {
    return "";
  }
  try {
    return readFileSync(memoryPath, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Appends a timestamped bullet note into `<cwd>/.tau/memory.md`.
 */
export async function appendProjectMemory(
  cwd: string,
  note: string,
  now: Date = new Date()
): Promise<{ readonly filePath: string; readonly entry: string }> {
  const trimmed = note.trim();
  if (!trimmed) {
    throw new Error("Memory note must not be empty");
  }

  const filePath = join(resolve(cwd), MEMORY_RELATIVE_PATH);
  await mkdir(dirname(filePath), { recursive: true });

  const pad = (n: number): string => String(n).padStart(2, "0");
  const dateStamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const entry = `- [${dateStamp}] ${trimmed}`;
  const prefix = existsSync(filePath) && readFileSync(filePath, "utf8").length > 0 ? "\n" : "# Tau Project Memory\n\n";
  await appendFile(filePath, `${prefix}${entry}\n`, "utf8");

  return { filePath, entry };
}

/**
 * Loads both project-level instructions (`AGENTS.md` / `TAU.md`) and `.tau/memory.md`.
 */
export function loadProjectContext(
  cwd: string,
  options: DiscoverInstructionsOptions = {}
): ProjectContextBundle {
  const instructions = discoverProjectInstructions(cwd, options);
  const memoryFilePath = join(resolve(cwd), MEMORY_RELATIVE_PATH);
  const memoryNotes = readProjectMemory(cwd);

  return {
    projectInstructions: instructions.content,
    instructionFiles: instructions.files,
    memoryNotes,
    memoryFilePath,
  };
}

/**
 * Composes a byte-stable, Prompt-Cache-friendly static system prompt:
 * 1. Base system prompt
 * 2. Project instructions (AGENTS.md / TAU.md)
 * 3. Sorted Skills metadata index
 * 4. Persistent project memory (.tau/memory.md)
 */
export function composeSystemPrompt(params: {
  readonly basePrompt: string;
  readonly projectContext?: ProjectContextBundle;
  readonly skillsIndex?: string;
}): string {
  const sections: string[] = [params.basePrompt.trim()];

  const instructions = params.projectContext?.projectInstructions.trim();
  if (instructions) {
    sections.push(`## Project Instructions\n\n${instructions}`);
  }

  const skillsIndex = params.skillsIndex?.trim();
  if (skillsIndex) {
    sections.push(skillsIndex);
  }

  const memory = params.projectContext?.memoryNotes.trim();
  if (memory) {
    sections.push(`## Project Memory (.tau/memory.md)\n\n${memory}`);
  }

  return sections.join("\n\n---\n\n");
}
