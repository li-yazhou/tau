import { z } from "zod";
import { defineTool, type AgentTool } from "@tau/core";

export type TodoStatus = "pending" | "in_progress" | "done";

export interface TodoItem {
  readonly id: string;
  readonly content: string;
  readonly status: TodoStatus;
}

const TodoItemSchema = z.object({
  id: z.string().trim().min(1, "Todo id must be non-empty").max(64),
  content: z.string().trim().min(1, "Todo content must be non-empty").max(300),
  status: z.enum(["pending", "in_progress", "done"]),
});

const TodoWriteInputSchema = z.object({
  todos: z
    .array(TodoItemSchema)
    .max(50, "At most 50 todo items are allowed")
    .describe("Complete updated task checklist for the current session"),
});

/**
 * In-memory per-session structured task checklist store.
 * Observed by CLI / WebUI / TUI surfaces to display live multi-step progress.
 */
export class TodoStore {
  private items: TodoItem[] = [];
  private readonly listeners = new Set<(items: readonly TodoItem[]) => void>();

  getItems(): readonly TodoItem[] {
    return this.items;
  }

  replace(nextItems: readonly TodoItem[]): readonly TodoItem[] {
    const seen = new Set<string>();
    const normalized: TodoItem[] = [];
    for (const item of nextItems) {
      const id = item.id.trim();
      const content = item.content.trim();
      if (!id || !content || seen.has(id)) {
        continue;
      }
      seen.add(id);
      normalized.push({ id, content, status: item.status });
    }
    this.items = normalized;
    this.emit();
    return this.items;
  }

  clear(): void {
    if (this.items.length === 0) return;
    this.items = [];
    this.emit();
  }

  subscribe(listener: (items: readonly TodoItem[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = [...this.items];
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}

export function formatTodoChecklist(items: readonly TodoItem[]): string {
  if (items.length === 0) {
    return "(todo list is empty)";
  }
  const doneCount = items.filter((t) => t.status === "done").length;
  const lines = [`Todo progress: ${doneCount}/${items.length} done`];
  for (const item of items) {
    const marker =
      item.status === "done" ? "[x]" : item.status === "in_progress" ? "[>]" : "[ ]";
    lines.push(`${marker} ${item.id}: ${item.content}`);
  }
  return lines.join("\n");
}

export interface TodoWriteToolOptions {
  readonly store?: TodoStore;
  readonly onChange?: (items: readonly TodoItem[]) => void;
}

/**
 * Lightweight structured task list tool (`todo_write`).
 * Marked `readOnly: true` (does not mutate workspace files), so it is allowed in both Code and Plan modes.
 */
export function createTodoWriteTool(options: TodoWriteToolOptions = {}): AgentTool {
  const store = options.store ?? new TodoStore();

  return defineTool({
    name: "todo_write",
    description:
      "Create or update the session's structured multi-step task checklist (pending / in_progress / done). Pass the full updated list on each call to track progress cleanly across turns. Skip for trivial or single-step tasks.",
    readOnly: true,
    parameters: TodoWriteInputSchema,
    async execute(input) {
      const updated = store.replace(input.todos);
      options.onChange?.(updated);
      return {
        content: formatTodoChecklist(updated),
        details: {
          todos: updated,
          total: updated.length,
          done: updated.filter((t) => t.status === "done").length,
        },
      };
    },
  });
}
