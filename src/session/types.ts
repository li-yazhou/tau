import type { Message } from "../ai/types.js";

interface BaseEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly timestamp: number;
}

export type SessionEntry =
  | (BaseEntry & { type: "message"; message: Message })
  | (BaseEntry & { type: "compaction"; summary: string; compactedUpToId: string })
  | (BaseEntry & { type: "branch_label"; label: string });
