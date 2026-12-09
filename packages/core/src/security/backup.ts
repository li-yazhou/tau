import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const BACKUP_ROOT_REL = ".tau/backups";
const DEFAULT_MAX_BACKUPS = 50;

let backupSequence = 0;

export interface BackupRecord {
  readonly backupPath: string;
  readonly relativeBackupPath: string;
}

function formatTimestamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

function canonicalizeRoot(cwd: string): string {
  const resolved = resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Copies an existing workspace file into `.tau/backups/<timestamp>-<seq>/<relativePath>`
 * before any write/edit mutation so accidental overwrites are always recoverable.
 * Returns null if the target file does not yet exist (creating a brand-new file).
 */
export async function backupBeforeWrite(
  cwd: string,
  absTargetPath: string,
  maxBackups: number = DEFAULT_MAX_BACKUPS
): Promise<BackupRecord | null> {
  if (!existsSync(absTargetPath)) {
    return null;
  }

  const root = canonicalizeRoot(cwd);
  let realTarget: string;
  try {
    realTarget = realpathSync(absTargetPath);
  } catch {
    realTarget = resolve(absTargetPath);
  }

  const relTarget = relative(root, realTarget);
  if (!relTarget || relTarget.startsWith("..") || relTarget === "..") {
    throw new Error(`Refusing to back up file outside workspace root: "${absTargetPath}"`);
  }

  backupSequence = (backupSequence + 1) % 10000;
  const seq = String(backupSequence).padStart(4, "0");
  const snapshotId = `${formatTimestamp(new Date())}-${seq}`;

  const backupRoot = join(root, BACKUP_ROOT_REL);
  const backupPath = join(backupRoot, snapshotId, relTarget);
  await mkdir(dirname(backupPath), { recursive: true });
  await copyFile(realTarget, backupPath);

  await pruneOldBackups(backupRoot, maxBackups);

  return {
    backupPath,
    relativeBackupPath: relative(root, backupPath),
  };
}

async function pruneOldBackups(backupRoot: string, maxBackups: number): Promise<void> {
  if (maxBackups <= 0 || !existsSync(backupRoot)) {
    return;
  }

  try {
    const entries = await readdir(backupRoot, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    if (dirs.length <= maxBackups) {
      return;
    }

    const toDelete = dirs.slice(0, dirs.length - maxBackups);
    for (const dirName of toDelete) {
      await rm(join(backupRoot, dirName), { recursive: true, force: true });
    }
  } catch {
    // Best-effort retention cleanup; never block the primary write after backup succeeded
  }
}
