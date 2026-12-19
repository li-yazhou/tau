export type TauErrorCode =
  | "PROVIDER_RATE_LIMIT"
  | "PROVIDER_AUTH"
  | "PROVIDER_SERVER"
  | "PROVIDER_NETWORK"
  | "TOOL_VALIDATION"
  | "TOOL_EXECUTION"
  | "SECURITY_HARD_DENY"
  | "APPROVAL_DENIED"
  | "APPROVAL_TIMEOUT"
  | "DOOM_LOOP"
  | "ABORTED"
  | "MCP_DISCONNECTED"
  | "INVALID_STATE";

export interface TauErrorOptions {
  readonly retryable?: boolean;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

const DEFAULT_RETRYABLE_CODES: ReadonlySet<TauErrorCode> = new Set([
  "PROVIDER_RATE_LIMIT",
  "PROVIDER_SERVER",
  "PROVIDER_NETWORK",
]);

/**
 * Structured, discriminated error type shared across `@tau/ai`, `@tau/core`,
 * `@tau/agent`, `@tau/cli`, and `@tau/evals`.
 * Replaces fragile string-matching in retryers, surfaces, and trajectory evals.
 */
export class TauError extends Error {
  readonly code: TauErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  override readonly cause?: unknown;

  constructor(code: TauErrorCode, message: string, options: TauErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "TauError";
    this.code = code;
    this.retryable = options.retryable ?? DEFAULT_RETRYABLE_CODES.has(code);
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.details !== undefined) {
      this.details = options.details;
    }
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isTauError(err: unknown, code?: TauErrorCode): err is TauError {
  if (!(err instanceof TauError)) {
    return false;
  }
  return code === undefined ? true : err.code === code;
}

export function getTauErrorCode(err: unknown): TauErrorCode | undefined {
  return err instanceof TauError ? err.code : undefined;
}

const RETRYABLE_HTTP_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const NETWORK_MESSAGE_RE =
  /\b(?:fetch failed|network\s*error|socket hang up|econnreset|etimedout|econnrefused|epipe|enotfound|eai_again|und_err_)\b/i;
const RATE_LIMIT_MESSAGE_RE = /\b(?:rate[\s-]?limit|too many requests|quota exceeded)\b/i;
const AUTH_MESSAGE_RE =
  /\b(?:unauthorized|invalid[\s_-]?api[\s_-]?key|authentication failed|forbidden|access denied)\b/i;
const TRANSIENT_SERVER_MESSAGE_RE =
  /\b(?:overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|internal server error)\b/i;

function extractHttpStatus(error: Error, explicitStatus?: number): number | undefined {
  if (explicitStatus !== undefined && Number.isInteger(explicitStatus)) {
    return explicitStatus;
  }
  const statusObj = error as Error & { status?: unknown; statusCode?: unknown };
  if (typeof statusObj.status === "number" && Number.isInteger(statusObj.status)) {
    return statusObj.status;
  }
  if (typeof statusObj.statusCode === "number" && Number.isInteger(statusObj.statusCode)) {
    return statusObj.statusCode;
  }
  const statusMatch = /\((\d{3})\)|\bstatus(?:\s+code)?[:\s]+(\d{3})\b/i.exec(error.message);
  if (statusMatch) {
    const parsed = Number(statusMatch[1] ?? statusMatch[2]);
    if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Classifies an arbitrary LLM provider / transport error into a structured `TauError`
 * with accurate `code` and `retryable` metadata while preserving the original message.
 */
export function classifyProviderError(
  error: unknown,
  options: { readonly status?: number; readonly provider?: string } = {}
): TauError {
  if (error instanceof TauError) {
    return error;
  }

  const baseError = error instanceof Error ? error : new Error(String(error));
  const details = options.provider ? { provider: options.provider } : undefined;

  if (baseError.name === "AbortError") {
    return new TauError("ABORTED", baseError.message || "Request aborted", {
      retryable: false,
      cause: baseError,
      ...(details ? { details } : {}),
    });
  }

  const status = extractHttpStatus(baseError, options.status);
  if (status !== undefined) {
    if (status === 429) {
      return new TauError("PROVIDER_RATE_LIMIT", baseError.message, {
        retryable: true,
        status,
        cause: baseError,
        ...(details ? { details } : {}),
      });
    }
    if (status === 401 || status === 403) {
      return new TauError("PROVIDER_AUTH", baseError.message, {
        retryable: false,
        status,
        cause: baseError,
        ...(details ? { details } : {}),
      });
    }
    const retryable = RETRYABLE_HTTP_STATUS.has(status) || (status >= 500 && status < 600);
    return new TauError("PROVIDER_SERVER", baseError.message, {
      retryable,
      status,
      cause: baseError,
      ...(details ? { details } : {}),
    });
  }

  if (RATE_LIMIT_MESSAGE_RE.test(baseError.message)) {
    return new TauError("PROVIDER_RATE_LIMIT", baseError.message, {
      retryable: true,
      cause: baseError,
      ...(details ? { details } : {}),
    });
  }

  if (AUTH_MESSAGE_RE.test(baseError.message)) {
    return new TauError("PROVIDER_AUTH", baseError.message, {
      retryable: false,
      cause: baseError,
      ...(details ? { details } : {}),
    });
  }

  if (NETWORK_MESSAGE_RE.test(baseError.message)) {
    return new TauError("PROVIDER_NETWORK", baseError.message, {
      retryable: true,
      cause: baseError,
      ...(details ? { details } : {}),
    });
  }

  if (TRANSIENT_SERVER_MESSAGE_RE.test(baseError.message)) {
    return new TauError("PROVIDER_SERVER", baseError.message, {
      retryable: true,
      cause: baseError,
      ...(details ? { details } : {}),
    });
  }

  return new TauError("PROVIDER_SERVER", baseError.message, {
    retryable: false,
    cause: baseError,
    ...(details ? { details } : {}),
  });
}
