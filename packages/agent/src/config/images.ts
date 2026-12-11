import { readFileSync, statSync } from "node:fs";
import type { ImageBlock, UserInputBlock } from "@tau/ai";
import { resolveSafePath, type AttachmentStore } from "@tau/core";

/** Matches `@path/to/image.png` tokens (start of input or after whitespace). */
const IMAGE_MENTION_PATTERN = /(^|\s)@((?:[^\s@]|\\ )+?\.(?:png|jpe?g|webp|gif))(?=\s|$)/gi;
export const MAX_IMAGES_PER_PROMPT = 4;

export function parseImageMentions(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(IMAGE_MENTION_PATTERN)) {
    const raw = match[2]?.replace(/\\ /g, " ");
    if (raw && !found.includes(raw)) found.push(raw);
  }
  return found;
}

export interface BuildPromptResult {
  readonly blocks: UserInputBlock[];
  readonly images: readonly ImageBlock[];
  readonly errors: readonly string[];
}

/**
 * Builds user prompt blocks from text containing `@image` mentions:
 * - Paths are validated through `resolveSafePath` (workspace containment, symlink escape, secret paths).
 * - Images are size/magic-byte checked and stored content-addressed via `AttachmentStore`.
 * - The original text is kept verbatim so the model sees which file each image came from.
 */
export function buildPromptWithImageMentions(
  text: string,
  options: { readonly cwd: string; readonly attachments: AttachmentStore }
): BuildPromptResult {
  const mentions = parseImageMentions(text);
  const images: ImageBlock[] = [];
  const errors: string[] = [];

  if (mentions.length > MAX_IMAGES_PER_PROMPT) {
    errors.push(`Too many images (${mentions.length}); at most ${MAX_IMAGES_PER_PROMPT} per prompt`);
  }

  for (const relPath of mentions.slice(0, MAX_IMAGES_PER_PROMPT)) {
    try {
      const absPath = resolveSafePath(options.cwd, relPath, { mode: "read" });
      const size = statSync(absPath).size;
      if (size > options.attachments.getMaxBytes()) {
        throw new Error(
          `exceeds size limit (${(size / 1024 / 1024).toFixed(1)} MB > ${(options.attachments.getMaxBytes() / 1024 / 1024).toFixed(1)} MB)`
        );
      }
      images.push(options.attachments.saveImage(readFileSync(absPath), relPath));
    } catch (err) {
      errors.push(`@${relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    blocks: [{ type: "text", text }, ...images],
    images,
    errors,
  };
}
