import type { Message } from "../ai/types.js";
import type { SessionEntry } from "./types.js";

export interface SessionStore {
  append(entry: SessionEntry): Promise<void>;
  getAll(): Promise<SessionEntry[]>;
  /** 从指定叶子节点沿 parentId 回溯到根节点（或最近的 compaction 节点），线性化为 LLM 上下文 */
  buildContext(leafId: string): Promise<Message[]>;
  /** 切换当前活跃分支指针 */
  checkout(entryId: string): Promise<void>;
}
