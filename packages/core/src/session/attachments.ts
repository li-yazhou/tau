import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ImageBlock, ImageMimeType, Message } from "@tau/ai";

/** Default per-image size cap (5 MB raw bytes). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const ATTACHMENT_ID_PATTERN = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;

const EXT_BY_MIME: Record<ImageMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const MIME_BY_EXT: Record<string, ImageMimeType> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

/**
 * Detects image MIME type from magic bytes (never trusts file extensions or client claims).
 */
export function detectImageMimeType(bytes: Uint8Array): ImageMimeType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function isValidAttachmentId(id: string): boolean {
  return ATTACHMENT_ID_PATTERN.test(id);
}

export function mimeTypeFromAttachmentId(id: string): ImageMimeType | null {
  if (!isValidAttachmentId(id)) return null;
  const ext = id.slice(id.lastIndexOf(".") + 1);
  return MIME_BY_EXT[ext] ?? null;
}

export interface AttachmentStoreOptions {
  readonly maxBytes?: number;
}

/**
 * Content-addressed image attachment store (`<dir>/<sha256>.<ext>`).
 * - Keeps large base64 payloads out of session JSONL files.
 * - Validates magic bytes and size on ingest; ids are strictly pattern-checked on read.
 */
export class AttachmentStore {
  private readonly dir: string;
  private readonly maxBytes: number;

  constructor(dir: string, options: AttachmentStoreOptions = {}) {
    this.dir = resolve(dir);
    this.maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  }

  getDir(): string {
    return this.dir;
  }

  getMaxBytes(): number {
    return this.maxBytes;
  }

  /**
   * Validates and stores raw image bytes, returning a fully hydrated `ImageBlock`.
   * Throws on unsupported formats or oversized payloads.
   */
  saveImage(bytes: Uint8Array, sourcePath?: string): ImageBlock {
    if (bytes.length === 0) {
      throw new Error("Image is empty");
    }
    if (bytes.length > this.maxBytes) {
      throw new Error(
        `Image exceeds size limit (${(bytes.length / 1024 / 1024).toFixed(1)} MB > ${(this.maxBytes / 1024 / 1024).toFixed(1)} MB)`
      );
    }
    const mimeType = detectImageMimeType(bytes);
    if (!mimeType) {
      throw new Error("Unsupported image format (expected PNG, JPEG, WebP, or GIF)");
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    const attachmentId = `${hash}.${EXT_BY_MIME[mimeType]}`;
    const target = join(this.dir, attachmentId);
    if (!existsSync(target)) {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, bytes);
      renameSync(tmp, target);
    }
    return {
      type: "image",
      mimeType,
      data: Buffer.from(bytes).toString("base64"),
      attachmentId,
      ...(sourcePath ? { sourcePath } : {}),
    };
  }

  /** Validates base64 input (e.g. WebUI upload) and stores it. */
  saveBase64Image(base64: string, sourcePath?: string): ImageBlock {
    const cleaned = base64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
      throw new Error("Invalid base64 image payload");
    }
    // Reject before decoding when the encoded size already exceeds the cap
    if (Math.floor((cleaned.length * 3) / 4) > this.maxBytes + 3) {
      throw new Error(
        `Image exceeds size limit (${(this.maxBytes / 1024 / 1024).toFixed(1)} MB)`
      );
    }
    return this.saveImage(Buffer.from(cleaned, "base64"), sourcePath);
  }

  /** Returns raw bytes for an attachment id, or null when invalid / missing. */
  read(attachmentId: string): Buffer | null {
    if (!isValidAttachmentId(attachmentId)) return null;
    try {
      return readFileSync(join(this.dir, attachmentId));
    } catch {
      return null;
    }
  }

  /** Returns base64 payload for an attachment id, or null when invalid / missing. */
  readBase64(attachmentId: string): string | null {
    return this.read(attachmentId)?.toString("base64") ?? null;
  }
}

/** Removes inline base64 from attachment-backed image blocks (for persistence / snapshots). */
export function stripImageData(message: Message): Message {
  if (!message.content.some((b) => b.type === "image" && b.attachmentId && b.data)) {
    return message;
  }
  return {
    ...message,
    content: message.content.map((b) =>
      b.type === "image" && b.attachmentId ? { ...b, data: "" } : b
    ),
  } as Message;
}

export function stripImageDataFromMessages(messages: readonly Message[]): Message[] {
  return messages.map(stripImageData);
}
