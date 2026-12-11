export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export const IMAGE_MIME_TYPES: readonly ImageMimeType[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];

/**
 * User-supplied image input.
 * - `data` holds base64 (no data URI prefix) while in memory.
 * - `attachmentId` (e.g. `<sha256>.png`) references a content-addressed file under `.tau/attachments/`;
 *   persistent stores may strip `data` on write and rehydrate it on read.
 */
export interface ImageBlock {
  type: "image";
  mimeType: ImageMimeType;
  data: string;
  attachmentId?: string;
  /** Original workspace-relative path or upload file name (display only) */
  sourcePath?: string;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | ImageBlock
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; content: string; isError: boolean };

/** Content blocks a user prompt may carry (text + images). */
export type UserInputBlock = Extract<ContentBlock, { type: "text" }> | ImageBlock;

export type ReasoningEffort = "low" | "medium" | "high";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
}

export type Message =
  | { role: "user"; content: ContentBlock[]; timestamp: number }
  | {
      role: "assistant";
      content: ContentBlock[];
      model: string;
      usage?: TokenUsage;
      timestamp: number;
    };

export type LLMStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_call_complete"; id: string; name: string; input: Record<string, unknown> }
  | { type: "message_done"; message: Extract<Message, { role: "assistant" }> }
  | { type: "error"; error: Error };

export interface JSONSchemaToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
