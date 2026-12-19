import { z } from "zod";
import { defineTool, type AgentEvent, type AgentTool } from "@tau/core";
import { DeferredRequestCoordinator } from "../deferred-coordinator.js";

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

/**
 * Coordinates asynchronous Human-in-the-Loop clarification questions (`ask_user`)
 * for headless/SSE/WebUI surfaces, symmetric with `ApprovalCoordinator`.
 * Guarantees zero leaked Promises/Map entries via timeout auto-cancel and AbortSignal cleanup.
 */
export class AskUserCoordinator {
  private readonly coordinator: DeferredRequestCoordinator<
    PendingAskSnapshot,
    AskUserResponse,
    AskUserStreamEvent
  >;

  constructor(options: AskUserCoordinatorOptions = {}) {
    const timeoutMs =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_ASK_TIMEOUT_MS;
    this.coordinator = new DeferredRequestCoordinator<
      PendingAskSnapshot,
      AskUserResponse,
      AskUserStreamEvent
    >({
      idPrefix: "ask",
      timeoutMs,
      onTimeoutOutcome: () => ({ cancelled: true }),
      onAbortOutcome: () => ({ cancelled: true }),
      buildRequiredEvent: (snapshot) => ({
        type: "ask_user_required",
        askId: snapshot.askId,
        question: snapshot.question,
        ...(snapshot.options ? { options: snapshot.options } : {}),
        allowFreeText: snapshot.allowFreeText,
        expiresAt: snapshot.expiresAt,
      }),
      buildResolvedEvent: (askId, response) => ({
        type: "ask_user_resolved",
        askId,
        ...(response.answer !== undefined ? { answer: response.answer } : {}),
        cancelled: response.cancelled,
      }),
    });
  }

  subscribe(listener: (event: AskUserStreamEvent) => void): () => void {
    return this.coordinator.subscribe(listener);
  }

  listPending(): PendingAskSnapshot[] {
    return this.coordinator.listPending();
  }

  get pendingCount(): number {
    return this.coordinator.pendingCount;
  }

  createHandler(): AskUserHandler {
    return (req, signal) => this.requestAnswer(req, signal);
  }

  requestAnswer(req: AskUserRequest, signal: AbortSignal): Promise<AskUserResponse> {
    return this.coordinator
      .request(
        ({ id, createdAt, expiresAt }) => ({
          askId: id,
          createdAt,
          expiresAt,
          question: req.question,
          ...(req.options && req.options.length > 0 ? { options: [...req.options] } : {}),
          allowFreeText: req.allowFreeText,
        }),
        signal
      )
      .then((res) => res.outcome);
  }

  resolve(askId: string, answer: string): boolean {
    return this.coordinator.resolve(askId, { answer: answer.trim(), cancelled: false });
  }

  cancel(askId: string): boolean {
    return this.coordinator.resolve(askId, { cancelled: true });
  }

  cancelAll(): void {
    this.coordinator.cancelAll(() => ({ cancelled: true }));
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
