import type { LLMProvider, LLMStreamParams } from "./provider.js";
import type { LLMStreamEvent } from "./types.js";

export interface RetryAttemptInfo {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly delayMs: number;
  readonly error: Error;
}

export interface RetryPolicy {
  /** Maximum retry attempts after the initial try (default: 3) */
  readonly maxRetries?: number;
  /** Initial backoff delay in ms (default: 500) */
  readonly baseDelayMs?: number;
  /** Upper bound for backoff delay in ms (default: 8000) */
  readonly maxDelayMs?: number;
  /** Symmetric jitter ratio in [0, 1] (default: 0.2; set 0 for deterministic backoff) */
  readonly jitterRatio?: number;
  /** Custom predicate deciding whether an error should be retried */
  readonly isRetryable?: (error: Error) => boolean;
  /** Optional observer invoked before sleeping for a retry */
  readonly onRetry?: (info: RetryAttemptInfo) => void;
}

const RETRYABLE_HTTP_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const RETRYABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\b(?:fetch failed|network\s*error|socket hang up|econnreset|etimedout|econnrefused|epipe|enotfound|eai_again|und_err_)/i,
  /\b(?:rate[\s-]?limit|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout)\b/i,
];

/**
 * Classifies transient LLM API/network errors (429, 5xx, network hiccups) as retryable,
 * while never retrying deterministic client errors (400/401/403/404/422) or aborts.
 */
export function isDefaultRetryableError(error: Error): boolean {
  if (error.name === "AbortError") {
    return false;
  }

  const statusObj = error as Error & { status?: unknown };
  if (typeof statusObj.status === "number") {
    return RETRYABLE_HTTP_STATUS.has(statusObj.status);
  }

  const statusMatch = /\((\d{3})\)|\bstatus(?:\s+code)?[:\s]+(\d{3})\b/i.exec(error.message);
  if (statusMatch) {
    const code = Number(statusMatch[1] ?? statusMatch[2]);
    if (Number.isInteger(code)) {
      return RETRYABLE_HTTP_STATUS.has(code);
    }
  }

  return RETRYABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(error.message));
}

function sleepWithAbort(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  if (delayMs <= 0) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise(true);
    }, delayMs);

    const onAbort = (): void => {
      clearTimeout(timer);
      resolvePromise(false);
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * LLMProvider decorator that retries transient 429/5xx/network failures with
 * exponential backoff + jitter and immediate AbortSignal cancellation.
 * Only retries if the underlying stream failed before emitting content deltas,
 * preventing duplicated partial output.
 */
export class RetryingProvider implements LLMProvider {
  readonly name: string;
  private readonly inner: LLMProvider;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly isRetryable: (error: Error) => boolean;
  private readonly onRetry?: (info: RetryAttemptInfo) => void;

  constructor(inner: LLMProvider, policy: RetryPolicy = {}) {
    this.inner = inner;
    this.name = inner.name ? `retrying(${inner.name})` : "retrying";
    this.maxRetries = Math.max(0, policy.maxRetries ?? 3);
    this.baseDelayMs = Math.max(0, policy.baseDelayMs ?? 500);
    this.maxDelayMs = Math.max(this.baseDelayMs, policy.maxDelayMs ?? 8000);
    this.jitterRatio = Math.min(1, Math.max(0, policy.jitterRatio ?? 0.2));
    this.isRetryable = policy.isRetryable ?? isDefaultRetryableError;
    if (policy.onRetry) {
      this.onRetry = policy.onRetry;
    }
  }

  async *stream(params: LLMStreamParams): AsyncIterable<LLMStreamEvent> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (params.signal.aborted) {
        return;
      }

      let emittedOutput = false;
      let retryableError: Error | null = null;

      try {
        for await (const event of this.inner.stream(params)) {
          if (params.signal.aborted) {
            return;
          }

          if (event.type === "error") {
            const canRetry =
              !emittedOutput &&
              attempt < this.maxRetries &&
              this.isRetryable(event.error);
            if (canRetry) {
              retryableError = event.error;
              break;
            }
            yield event;
            return;
          }

          emittedOutput = true;
          yield event;
        }
      } catch (err) {
        if (params.signal.aborted) {
          return;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        const canRetry =
          !emittedOutput &&
          attempt < this.maxRetries &&
          this.isRetryable(error);
        if (canRetry) {
          retryableError = error;
        } else {
          yield { type: "error", error };
          return;
        }
      }

      if (!retryableError) {
        return;
      }

      const expDelay = Math.min(this.maxDelayMs, this.baseDelayMs * Math.pow(2, attempt));
      const jitterSpan = expDelay * this.jitterRatio;
      const jitterOffset = jitterSpan > 0 ? (Math.random() * 2 - 1) * jitterSpan : 0;
      const delayMs = Math.max(0, Math.round(expDelay + jitterOffset));

      this.onRetry?.({
        attempt: attempt + 1,
        maxRetries: this.maxRetries,
        delayMs,
        error: retryableError,
      });

      const waited = await sleepWithAbort(delayMs, params.signal);
      if (!waited) {
        return;
      }
    }
  }
}
