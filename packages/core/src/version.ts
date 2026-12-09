import { readFileSync } from "node:fs";

const FALLBACK_VERSION = "0.0.0-dev";

/**
 * Reads the canonical Tau version from the root `package.json` (Single Source of Truth).
 */
export function getTauVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback if package.json cannot be read
  }
  return FALLBACK_VERSION;
}

export const TAU_VERSION = getTauVersion();
