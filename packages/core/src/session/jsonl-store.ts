import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Message } from "@tau/ai";
import { stripImageData, type AttachmentStore } from "./attachments.js";
import type { SessionStore } from "./store.js";
import type { SessionEntry } from "./types.js";

export interface JsonlSessionStoreOptions {
  /** When set, attachment-backed image data is stripped on write and rehydrated on read */
  readonly attachments?: AttachmentStore;
}

function isLeafEntry(entry: SessionEntry): boolean {
  return entry.type === "message" || entry.type === "compaction" || entry.type === "model_change";
}

/**
 * Append-only tree-structured JSONL session store.
 * - Serializes writes via a Promise chain to prevent interleaved lines.
 * - Tolerates a truncated/corrupted trailing line caused by abrupt crashes.
 * - Supports non-destructive branching & checkout by moving the active leaf pointer.
 */
export class JsonlSessionStore implements SessionStore {
  private readonly filePath: string;
  private writeChain: Promise<void> = Promise.resolve();
  private activeLeafId: string | null = null;
  private readonly attachments?: AttachmentStore;

  constructor(filePath: string, options: JsonlSessionStoreOptions = {}) {
    this.filePath = filePath;
    if (options.attachments) {
      this.attachments = options.attachments;
    }
  }

  getFilePath(): string {
    return this.filePath;
  }

  getActiveLeafId(): string | null {
    return this.activeLeafId;
  }

  async append(entry: SessionEntry): Promise<void> {
    const persisted: SessionEntry =
      this.attachments && entry.type === "message"
        ? { ...entry, message: stripImageData(entry.message) }
        : entry;
    const line = `${JSON.stringify(persisted)}\n`;
    const task = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, line, "utf8");
      if (isLeafEntry(entry)) {
        this.activeLeafId = entry.id;
      }
    });
    // Keep the chain alive even if a single write fails
    this.writeChain = task.catch(() => undefined);
    await task;
  }

  async getAll(): Promise<SessionEntry[]> {
    await this.writeChain;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const lines = raw.split("\n");
    const entries: SessionEntry[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as SessionEntry;
        if (parsed && typeof parsed.id === "string" && typeof parsed.type === "string") {
          entries.push(parsed);
        }
      } catch {
        // Tolerate a partially written trailing line from an unclean shutdown
        const isLastNonEmpty = lines.slice(i + 1).every((l) => l.trim().length === 0);
        if (!isLastNonEmpty) {
          // Skip malformed intermediate line rather than crashing recovery
          continue;
        }
      }
    }

    if (this.activeLeafId === null && entries.length > 0) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e && isLeafEntry(e)) {
          this.activeLeafId = e.id;
          break;
        }
      }
    }

    return entries;
  }

  async buildContext(leafId: string): Promise<Message[]> {
    const entries = await this.getAll();
    const byId = new Map<string, SessionEntry>();
    for (const entry of entries) {
      byId.set(entry.id, entry);
    }

    const path: SessionEntry[] = [];
    const visited = new Set<string>();
    let currentId: string | null = leafId;

    while (currentId !== null) {
      if (visited.has(currentId)) {
        break;
      }
      visited.add(currentId);

      const node = byId.get(currentId);
      if (!node) {
        break;
      }

      path.push(node);

      // Stop traversing toward root at the nearest compaction boundary
      if (node.type === "compaction") {
        break;
      }

      currentId = node.parentId;
    }

    path.reverse();

    const messages: Message[] = [];
    for (const node of path) {
      if (node.type === "compaction") {
        messages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `[Conversation summary up to entry ${node.compactedUpToId}]\n${node.summary}`,
            },
          ],
          timestamp: node.timestamp,
        });
      } else if (node.type === "message") {
        messages.push(this.hydrateMessage(node.message));
      }
    }

    return messages;
  }

  private hydrateMessage(message: Message): Message {
    const store = this.attachments;
    if (!store || !message.content.some((b) => b.type === "image" && b.attachmentId && !b.data)) {
      return message;
    }
    return {
      ...message,
      content: message.content.map((b) => {
        if (b.type !== "image" || !b.attachmentId || b.data) return b;
        const data = store.readBase64(b.attachmentId);
        return data ? { ...b, data } : b;
      }),
    } as Message;
  }

  async checkout(entryId: string): Promise<void> {
    const entries = await this.getAll();
    const exists = entries.some((e) => e.id === entryId);
    if (!exists) {
      throw new Error(`Session entry "${entryId}" not found`);
    }
    this.activeLeafId = entryId;
  }
}
