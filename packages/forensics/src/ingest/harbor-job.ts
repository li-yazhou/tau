import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/**
 * Raw un-normalized artifacts read from a single Harbor trial directory.
 * Tolerant by design: missing optional files never crash ingestion.
 */
export interface RawHarborTrial {
  readonly jobDir: string;
  readonly trialDir: string;
  readonly trialName: string;
  readonly resultJson: Record<string, unknown> | null;
  readonly atifV2Records: readonly Record<string, unknown>[];
  readonly atifV1Json: Record<string, unknown> | null;
  readonly dshEvents: readonly Record<string, unknown>[];
  readonly tauTraceJson: Record<string, unknown> | null;
  readonly verifierStdout: string | null;
  readonly rewardTxt: string | null;
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readJsonLines(filePath: string): Record<string, unknown>[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const records: Record<string, unknown>[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Tolerate partial trailing JSONL lines from aborted runs
      }
    }
    return records;
  } catch {
    return [];
  }
}

function readTextOptional(filePath: string, maxBytes = 256 * 1024): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    return raw.length > maxBytes ? raw.slice(-maxBytes) : raw;
  } catch {
    return null;
  }
}

function isTrialDirectory(dirPath: string): boolean {
  return (
    existsSync(join(dirPath, "result.json")) &&
    (existsSync(join(dirPath, "agent")) || existsSync(join(dirPath, "verifier")))
  );
}

/**
 * Discovers and reads all Harbor trial directories inside one or more Harbor Job
 * directories (or directly passed single trial directories).
 */
export function ingestHarborJobs(jobDirs: readonly string[]): RawHarborTrial[] {
  const trials: RawHarborTrial[] = [];

  for (const rawDir of jobDirs) {
    const absJobDir = resolve(rawDir);
    if (!existsSync(absJobDir) || !statSync(absJobDir).isDirectory()) {
      throw new Error(`Harbor job directory not found: ${absJobDir}`);
    }

    const candidateTrialDirs: string[] = [];
    if (isTrialDirectory(absJobDir)) {
      candidateTrialDirs.push(absJobDir);
    } else {
      for (const entry of readdirSync(absJobDir).sort()) {
        const child = join(absJobDir, entry);
        try {
          if (statSync(child).isDirectory() && isTrialDirectory(child)) {
            candidateTrialDirs.push(child);
          }
        } catch {
          // Ignore unreadable entries
        }
      }
    }

    for (const trialDir of candidateTrialDirs) {
      const agentDir = join(trialDir, "agent");
      const verifierDir = join(trialDir, "verifier");
      trials.push({
        jobDir: absJobDir,
        trialDir,
        trialName: basename(trialDir),
        resultJson: readJsonObject(join(trialDir, "result.json")),
        atifV2Records: readJsonLines(join(agentDir, "trajectory.atif.jsonl")),
        atifV1Json: readJsonObject(join(agentDir, "trajectory.json")),
        dshEvents: readJsonLines(join(agentDir, "dsh-events.jsonl")),
        tauTraceJson: readJsonObject(join(agentDir, "tau-trace.json")),
        verifierStdout: readTextOptional(join(verifierDir, "test-stdout.txt")),
        rewardTxt: readTextOptional(join(verifierDir, "reward.txt"), 1024),
      });
    }
  }

  return trials;
}
