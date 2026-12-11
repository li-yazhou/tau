import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTool, type AgentEvent, type AgentTool } from "@tau/core";

const DEFAULT_ASK_TIMEOUT_MS = 300_000;

export type AskUserStreamEvent = Extract<
  AgentEvent,
  { type: "ask_user_required" } | { type: "ask_user_resolved" }
>;

export interface AskUserRequest {
  readonly question: string;
  readonly options?: readonly string[];
  readonly allowFreeText: boolean;
}

export interface AskUserResponse {
  readonly answer?: string;
  readonly cancelled: boolean;
}

export type AskUserHandler = (
  request: AskUserRequest,
  signal: AbortSignal
) => Promise<AskUserResponse> | AskUserResponse;

export interface PendingAskSnapshot {
  readonly askId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly question: string;
  readonly options?: readonly string[];
  readonly allowFreeText: boolean;
}

export interface AskUserCoordinatorOptions {
  /** Auto-cancel timeout in ms if no user response arrives (default: 300000) */
  readonly timeoutMs?: number;
}

interface PendingAskEntry {
  readonly snapshot: PendingAskSnapshot;
  readonly resolve: (response: AskUserResponse) => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort: () => void;
}

/**
 * Coordinates asynchronous Human-in-the-Loop clarification questions (`ask_user`)
 * for headless/SSE/WebUI surfaces, symmetric with `ApprovalCoordinator`.
 * Guarantees zero leaked Promises/Map entries via timeout auto-cancel and AbortSignal cleanup.
 */
export class AskUserCoordinator {
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingAskEntry>();
  private readonly listeners = new Set<(event: AskUserStreamEvent) => void>();

  constructor(options: AskUserCoordinatorOptions = {}) {
    this.timeoutMs =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_ASK_TIMEOUT_MS;
  }

  subscribe(listener: (event: AskUserStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listPending(): PendingAskSnapshot[] {
    return [...this.pending.values()].map((entry) => entry.snapshot);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  createHandler(): AskUserHandler {
    return (req, signal) => this.requestAnswer(req, signal);
  }

  requestAnswer(req: AskUserRequest, signal: AbortSignal): Promise<AskUserResponse> {
    if (signal.aborted) {
      return Promise.resolve({ cancelled: true });
    }

    const askId = `ask_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const createdAt = Date.now();
    const expiresAt = createdAt + this.timeoutMs;
    const snapshot: PendingAskSnapshot = {
      askId,
      createdAt,
      expiresAt,
      question: req.question,
      ...(req.options && req.options.length > 0 ? { options: [...req.options] } : {}),
      allowFreeText: req.allowFreeText,
    };

    return new Promise<AskUserResponse>((resolvePromise) => {
      const settle = (response: AskUserResponse): void => {
        const entry = this.pending.get(askId);
        if (!entry) return;
        this.pending.delete(askId);
        clearTimeout(entry.timer);
        entry.cleanupAbort();
        this.emit({
          type: "ask_user_resolved",
          askId,
          ...(response.answer !== undefined ? { answer: response.answer } : {}),
          cancelled: response.cancelled,
        });
        resolvePromise(response);
      };

      const timer = setTimeout(() => {
        settle({ cancelled: true });
      }, this.timeoutMs);
      timer.unref();

      const onAbort = (): void => {
        settle({ cancelled: true });
      };
      signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(askId, {
        snapshot,
        resolve: settle,
        timer,
        cleanupAbort: () => {
          signal.removeEventListener("abort", onAbort);
        },
      });

      this.emit({
        type: "ask_user_required",
        askId: snapshot.askId,
        question: snapshot.question,
        ...(snapshot.options ? { options: snapshot.options } : {}),
        allowFreeText: snapshot.allowFreeText,
        expiresAt: snapshot.expiresAt,
      });
    });
  }

  resolve(askId: string, answer: string): boolean {
    const entry = this.pending.get(askId);
    if (!entry) return false;
    entry.resolve({ answer: answer.trim(), cancelled: false });
    return true;
  }

  cancel(askId: string): boolean {
    const entry = this.pending.get(askId);
    if (!entry) return false;
    entry.resolve({ cancelled: true });
    return true;
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) {
      this.cancel(id);
    }
  }

  private emit(event: AskUserStreamEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}

const AskUserInputSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, "Question must be non-empty")
    .max(1000)
    .describe("Concise clarification question for the user"),
  options: z
    .array(z.string().trim().min(1).max(200))
    .max(8)
    .optional()
    .describe("Optional short candidate choices (at most 8)"),
  allowFreeText: z
    .boolean()
    .optional()
    .describe("Whether the user may enter a custom answer outside the listed options (default: true)"),
});

export interface AskUserToolOptions {
  /** Surface-provided interactive question handler. When omitted, falls back gracefully to asking in text. */
  readonly onAsk?: AskUserHandler;
}

/**
 * Interactive clarification tool (`ask_user`).
 * Marked `readOnly: true` so it can be used in Plan Mode and Code Mode without approval prompts.
 */
export function createAskUserTool(options: AskUserToolOptions = {}): AgentTool {
  return defineTool({
    name: "ask_user",
    description:
      "Ask the user a concise clarifying question (optionally with multiple-choice options) when requirements or tradeoffs are genuinely ambiguous. Prefer this over guessing.",
    readOnly: true,
    parameters: AskUserInputSchema,
    async execute(input, ctx) {
      if (!options.onAsk) {
        return {
          content:
            "[ASK_USER UNAVAILABLE] No interactive prompt channel is attached on this surface. Ask your question directly in your normal response text and wait for the user's next message.",
          isError: false,
          details: { unavailable: true, question: input.question },
        };
      }

      const allowFreeText = input.allowFreeText ?? true;
      const req: AskUserRequest = {
        question: input.question,
        ...(input.options && input.options.length > 0 ? { options: input.options } : {}),
        allowFreeText,
      };

      const res = await options.onAsk(req, ctx.signal);
      if (ctx.signal.aborted || res.cancelled || !res.answer || !res.answer.trim()) {
        return {
          content:
            "[USER CANCELLED] The user skipped or cancelled the clarification prompt. Stop and ask how they want to proceed instead of guessing.",
          isError: true,
          details: { cancelled: true, question: input.question },
        };
      }

      return {
        content: `User answer: ${res.answer.trim()}`,
        details: {
          question: input.question,
          answer: res.answer.trim(),
        },
      };
    },
  });
}
