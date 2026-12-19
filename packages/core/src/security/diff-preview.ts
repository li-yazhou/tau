import { existsSync, readFileSync, statSync } from "node:fs";
import { createTwoFilesPatch } from "diff";

const MAX_DIFF_INPUT_BYTES = 64 * 1024;
const MAX_DIFF_LINES = 120;
const MAX_DIFF_CHARS = 6_000;

function truncateUnifiedDiff(patch: string): string {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const cleaned = lines[0]?.startsWith("===") ? lines.slice(1) : lines;

  let truncated = cleaned;
  let omittedLines = 0;
  if (cleaned.length > MAX_DIFF_LINES) {
    truncated = cleaned.slice(0, MAX_DIFF_LINES);
    omittedLines = cleaned.length - MAX_DIFF_LINES;
  }

  let joined = truncated.join("\n");
  if (joined.length > MAX_DIFF_CHARS) {
    joined = `${joined.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)`;
  } else if (omittedLines > 0) {
    joined = `${joined}\n... (+${omittedLines} more lines)`;
  }
  return joined;
}

export function buildUnifiedDiff(
  displayPath: string,
  oldText: string,
  newText: string,
  options?: { readonly isNewFile?: boolean }
): string | undefined {
  if (
    Buffer.byteLength(oldText, "utf8") > MAX_DIFF_INPUT_BYTES ||
    Buffer.byteLength(newText, "utf8") > MAX_DIFF_INPUT_BYTES
  ) {
    return undefined;
  }
  const oldName = options?.isNewFile ? "/dev/null" : `a/${displayPath}`;
  const newName = `b/${displayPath}`;
  const patch = createTwoFilesPatch(oldName, newName, oldText, newText, "", "", {
    context: 3,
  });
  return truncateUnifiedDiff(patch);
}

function readExistingTextForDiff(resolvedPath: string): string | null {
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size > MAX_DIFF_INPUT_BYTES) {
      return null;
    }
    return readFileSync(resolvedPath, "utf8");
  } catch {
    return null;
  }
}

export function buildWriteDiffPreview(
  resolvedPath: string,
  displayPath: string,
  newContent: string,
  overwriting: boolean
): string | undefined {
  const existingContent = overwriting ? readExistingTextForDiff(resolvedPath) : "";
  if (existingContent === null) {
    return undefined;
  }
  return buildUnifiedDiff(displayPath, existingContent, newContent, { isNewFile: !overwriting });
}

export function buildEditDiffPreview(
  resolvedPath: string,
  displayPath: string,
  oldText: string,
  newText: string
): string | undefined {
  const existingContent = existsSync(resolvedPath) ? readExistingTextForDiff(resolvedPath) : null;
  if (existingContent !== null && oldText.length > 0 && existingContent.includes(oldText)) {
    const patchedContent = existingContent.replace(oldText, newText);
    return buildUnifiedDiff(displayPath, existingContent, patchedContent);
  }
  return buildUnifiedDiff(displayPath, oldText, newText);
}
