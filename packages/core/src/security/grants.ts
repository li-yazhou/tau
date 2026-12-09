import type { SessionGrantReaderWriter } from "./types.js";

/**
 * In-memory session-scoped approval grant store.
 * Grants live only for the lifetime of the current agent session (never persisted to disk)
 * and are NEVER consulted for L3 hard-denied red-line operations.
 */
export class SessionGrantStore implements SessionGrantReaderWriter {
  private readonly granted = new Set<string>();

  has(key: string): boolean {
    return this.granted.has(key);
  }

  grant(key: string): void {
    const trimmed = key.trim();
    if (trimmed) {
      this.granted.add(trimmed);
    }
  }

  revoke(key: string): boolean {
    return this.granted.delete(key);
  }

  list(): readonly string[] {
    return [...this.granted].sort();
  }

  clear(): void {
    this.granted.clear();
  }

  get size(): number {
    return this.granted.size;
  }
}
