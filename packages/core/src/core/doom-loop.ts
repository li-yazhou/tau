export interface DoomLoopConfig {
  /** Consecutive identical failing tool calls before injecting a corrective warning (default: 3) */
  readonly warnThreshold?: number;
  /** Consecutive identical failing tool calls before halting the turn loop (default: 5) */
  readonly haltThreshold?: number;
  /** Consecutive identical non-error tool calls before warning on idle spinning (default: 5) */
  readonly idleWarnThreshold?: number;
  /** Consecutive identical non-error tool calls before halting idle spinning (default: 7) */
  readonly idleHaltThreshold?: number;
}

export interface DoomLoopObservation {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly isError: boolean;
}

export interface DoomLoopDecision {
  readonly action: "ok" | "warn" | "halt";
  readonly count: number;
  readonly toolName: string;
  readonly message?: string;
}

/**
 * Deterministic JSON serialization with sorted keys so structurally equal
 * tool arguments always produce the exact same fingerprint.
 */
export function canonicalizeToolArgs(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeToolArgs(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeToolArgs(v)}`)
    .join(",")}}`;
}

/**
 * Tracks consecutive identical tool invocations `(toolName, canonicalArgs, isError)`
 * to detect doom-loops:
 * - At `warnThreshold` (default 3 identical failures), emits a corrective hint telling
 *   the model to switch strategy instead of repeating the same failing call.
 * - At `haltThreshold` (default 5 identical failures), trips the circuit breaker to
 *   prevent burning tokens in an infinite loop.
 */
export class DoomLoopDetector {
  private readonly warnThreshold: number;
  private readonly haltThreshold: number;
  private readonly idleWarnThreshold: number;
  private readonly idleHaltThreshold: number;
  private lastFingerprint: string | null = null;
  private streakCount = 0;

  constructor(config: DoomLoopConfig = {}) {
    this.warnThreshold = Math.max(2, config.warnThreshold ?? 3);
    this.haltThreshold = Math.max(this.warnThreshold + 1, config.haltThreshold ?? 5);
    this.idleWarnThreshold = Math.max(2, config.idleWarnThreshold ?? 5);
    this.idleHaltThreshold = Math.max(this.idleWarnThreshold + 1, config.idleHaltThreshold ?? 7);
  }

  reset(): void {
    this.lastFingerprint = null;
    this.streakCount = 0;
  }

  observe(obs: DoomLoopObservation): DoomLoopDecision {
    const fingerprint = `${obs.toolName}|${obs.isError ? "err" : "ok"}|${canonicalizeToolArgs(obs.input)}`;
    if (fingerprint === this.lastFingerprint) {
      this.streakCount += 1;
    } else {
      this.lastFingerprint = fingerprint;
      this.streakCount = 1;
    }

    const warnAt = obs.isError ? this.warnThreshold : this.idleWarnThreshold;
    const haltAt = obs.isError ? this.haltThreshold : this.idleHaltThreshold;

    if (this.streakCount >= haltAt) {
      return {
        action: "halt",
        count: this.streakCount,
        toolName: obs.toolName,
        message: obs.isError
          ? `[DOOM-LOOP HALT] Tool "${obs.toolName}" failed ${this.streakCount} consecutive times with identical arguments. Stopping loop to avoid wasting tokens.`
          : `[DOOM-LOOP HALT] Tool "${obs.toolName}" was invoked ${this.streakCount} consecutive times with identical arguments. Stopping loop to avoid infinite spinning.`,
      };
    }

    if (this.streakCount >= warnAt) {
      return {
        action: "warn",
        count: this.streakCount,
        toolName: obs.toolName,
        message: obs.isError
          ? `[DOOM-LOOP WARNING] Tool "${obs.toolName}" has failed ${this.streakCount} times in a row with identical arguments. Stop repeating the same call—inspect the error carefully, try a different approach, or explain the blocker to the user.`
          : `[DOOM-LOOP WARNING] Tool "${obs.toolName}" has been called ${this.streakCount} times in a row with identical arguments. Avoid redundant calls and move forward with the information already gathered.`,
      };
    }

    return {
      action: "ok",
      count: this.streakCount,
      toolName: obs.toolName,
    };
  }
}
