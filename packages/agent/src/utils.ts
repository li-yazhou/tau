/**
 * Deterministic ASCII lexicographical comparison (locale-independent).
 */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Combines a caller-provided `AbortSignal` with a defensive per-request timeout.
 */
export function combineSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}
