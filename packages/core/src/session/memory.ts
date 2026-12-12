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

export interface SystemPromptSections {
  readonly basePrompt: string;
  readonly projectInstructions: string;
  readonly skillsIndex: string;
  readonly projectMemory: string;
}

const SECTION_SEPARATOR = "\n\n---\n\n";
const PROJECT_INSTRUCTIONS_HEADING = "## Project Instructions\n\n";
const PROJECT_MEMORY_HEADING = "## Project Memory (.tau/memory.md)\n\n";
const SKILLS_INDEX_MARKER = "## Available Skills";

/**
 * Composes a byte-stable, Prompt-Cache-friendly static system prompt and returns
 * both the final prompt string and its structured sections for `/context` inspection.
 */
export function composeSystemPromptWithSections(params: {
  readonly basePrompt: string;
  readonly projectContext?: ProjectContextBundle;
  readonly skillsIndex?: string;
}): { readonly prompt: string; readonly sections: SystemPromptSections } {
  const basePrompt = params.basePrompt.trim();
  const instructionsBody = params.projectContext?.projectInstructions.trim() ?? "";
  const skillsBody = params.skillsIndex?.trim() ?? "";
  const memoryBody = params.projectContext?.memoryNotes.trim() ?? "";

  const projectInstructions = instructionsBody
    ? `${PROJECT_INSTRUCTIONS_HEADING}${instructionsBody}`
    : "";
  const projectMemory = memoryBody ? `${PROJECT_MEMORY_HEADING}${memoryBody}` : "";

  const ordered: string[] = [basePrompt];
  if (projectInstructions) ordered.push(projectInstructions);
  if (skillsBody) ordered.push(skillsBody);
  if (projectMemory) ordered.push(projectMemory);

  return {
    prompt: ordered.join(SECTION_SEPARATOR),
    sections: {
      basePrompt,
      projectInstructions,
      skillsIndex: skillsBody,
      projectMemory,
    },
  };
}

/**
 * Parses a system prompt produced by `composeSystemPrompt` back into its logical sections.
 * Any unrecognized segments are attributed to `basePrompt` so custom prompts degrade gracefully.
 */
export function parseSystemPromptSections(prompt: string): SystemPromptSections {
  const trimmed = prompt.trim();
  if (!trimmed) {
    return {
      basePrompt: "",
      projectInstructions: "",
      skillsIndex: "",
      projectMemory: "",
    };
  }

  const baseParts: string[] = [];
  const instructionParts: string[] = [];
  const skillParts: string[] = [];
  const memoryParts: string[] = [];

  for (const part of trimmed.split(SECTION_SEPARATOR)) {
    const chunk = part.trim();
    if (!chunk) continue;
    if (chunk.startsWith("## Project Instructions")) {
      instructionParts.push(chunk);
    } else if (chunk.startsWith("## Project Memory (.tau/memory.md)")) {
      memoryParts.push(chunk);
    } else if (
      chunk.startsWith(SKILLS_INDEX_MARKER) ||
      chunk.includes("load_skill") && chunk.startsWith("##")
    ) {
      skillParts.push(chunk);
    } else {
      baseParts.push(chunk);
    }
  }

  return {
    basePrompt: baseParts.join(SECTION_SEPARATOR),
    projectInstructions: instructionParts.join(SECTION_SEPARATOR),
    skillsIndex: skillParts.join(SECTION_SEPARATOR),
    projectMemory: memoryParts.join(SECTION_SEPARATOR),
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
  return composeSystemPromptWithSections(params).prompt;
}
