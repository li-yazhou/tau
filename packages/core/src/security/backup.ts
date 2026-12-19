import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { resolveSafePath } from "./path-guard.js";

const BACKUP_ROOT_REL = ".tau/backups";
const DEFAULT_MAX_BACKUPS = 50;
const DEFAULT_LIST_LIMIT = 20;
const SNAPSHOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

let backupSequence = 0;

export interface BackupRecord {
  readonly id: string;
  readonly backupPath: string;
  readonly relativeBackupPath: string;
}

export interface BackupSummary {
  readonly id: string;
  /** Workspace-relative path of the original file (POSIX-normalized slashes) */
  readonly targetPath: string;
  readonly backupPath: string;
  readonly relativeBackupPath: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
}

export interface RestoreBackupResult {
  readonly restoredId: string;
  readonly targetPath: string;
  readonly restoredFrom: string;
  /** Protective snapshot of the pre-restore file (when it existed), making `/undo` itself reversible. */
  readonly safetyBackup?: BackupRecord;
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
  if (
    process.env["TAU_DISABLE_BACKUPS"] === "1" ||
    (process.env["TAU_CONTAINER_HARNESS"] === "1" && process.env["TAU_ENABLE_BACKUPS"] !== "1")
  ) {
    return null;
  }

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
  const externalStateDir = process.env["TAU_STATE_DIR"]?.trim();
  const isOutsideWorkspace = !relTarget || relTarget.startsWith("..") || relTarget === "..";
  if (isOutsideWorkspace) {
    if (process.env["TAU_CONTAINER_HARNESS"] === "1") {
      return null;
    }
    throw new Error(`Refusing to back up file outside workspace root: "${absTargetPath}"`);
  }

  backupSequence = (backupSequence + 1) % 10000;
  const seq = String(backupSequence).padStart(4, "0");
  const snapshotId = `${formatTimestamp(new Date())}-${seq}`;

  const backupRoot = externalStateDir
    ? join(resolve(externalStateDir), "backups")
    : join(root, BACKUP_ROOT_REL);
  const backupPath = join(backupRoot, snapshotId, relTarget);
  await mkdir(dirname(backupPath), { recursive: true });
  await copyFile(realTarget, backupPath);

  await pruneOldBackups(backupRoot, maxBackups);

  return {
    id: snapshotId,
    backupPath,
    relativeBackupPath: externalStateDir ? backupPath : relative(root, backupPath),
  };
}

function toPosixPath(p: string): string {
  return p.split(sep).join("/");
}

async function findFirstRegularFile(dir: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isFile()) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = await findFirstRegularFile(full);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Lists available pre-write backup snapshots in `.tau/backups/`, newest first.
 */
export async function listBackups(
  cwd: string,
  limit: number = DEFAULT_LIST_LIMIT
): Promise<BackupSummary[]> {
  const root = canonicalizeRoot(cwd);
  const backupRoot = join(root, BACKUP_ROOT_REL);
  if (!existsSync(backupRoot)) {
    return [];
  }

  const maxItems = Math.max(1, Math.min(limit, 200));
  const entries = await readdir(backupRoot, { withFileTypes: true });
  const snapshotDirs = entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && SNAPSHOT_ID_PATTERN.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));

  const summaries: BackupSummary[] = [];
  for (const id of snapshotDirs) {
    if (summaries.length >= maxItems) {
      break;
    }
    const snapDir = join(backupRoot, id);
    const file = await findFirstRegularFile(snapDir);
    if (!file) continue;

    let realSnapDir: string;
    let realFile: string;
    try {
      realSnapDir = realpathSync(snapDir);
      realFile = realpathSync(file);
    } catch {
      continue;
    }

    const relFromSnap = relative(realSnapDir, realFile);
    if (!relFromSnap || relFromSnap.startsWith("..") || relFromSnap === "..") {
      continue;
    }

    try {
      const st = await stat(realFile);
      summaries.push({
        id,
        targetPath: toPosixPath(relFromSnap),
        backupPath: realFile,
        relativeBackupPath: toPosixPath(relative(root, realFile)),
        sizeBytes: st.size,
        createdAt: Math.round(st.mtimeMs),
      });
    } catch {
      // Skip disappeared entries
    }
  }

  return summaries;
}

/**
 * Restores a backed-up workspace file from `.tau/backups/<id>/...`.
 * - Defaults to the most recent backup when `backupId` is omitted.
 * - Validates the destination path through `resolveSafePath(..., { mode: "write" })`.
 * - Creates a protective backup of the current target file before overwriting so `/undo` itself is reversible.
 */
export async function restoreBackup(
  cwd: string,
  backupId?: string
): Promise<RestoreBackupResult> {
  const normalizedId = backupId?.trim();
  if (normalizedId !== undefined && normalizedId.length > 0 && !SNAPSHOT_ID_PATTERN.test(normalizedId)) {
    throw new Error(`Invalid backup id "${normalizedId}"`);
  }

  const backups = await listBackups(cwd, 200);
  if (backups.length === 0) {
    throw new Error("No backups found in .tau/backups/");
  }

  const chosen =
    normalizedId && normalizedId.length > 0
      ? backups.find((b) => b.id === normalizedId)
      : backups[0];

  if (!chosen) {
    throw new Error(`Backup "${normalizedId}" not found in .tau/backups/`);
  }

  // Re-validate destination through PathGuard so tampered backup trees cannot write outside workspace or into protected paths
  const absTargetPath = resolveSafePath(cwd, chosen.targetPath, { mode: "write" });

  let safetyBackup: BackupRecord | undefined;
  if (existsSync(absTargetPath)) {
    const rec = await backupBeforeWrite(cwd, absTargetPath);
    if (rec) {
      safetyBackup = rec;
    }
  }

  await mkdir(dirname(absTargetPath), { recursive: true });
  await copyFile(chosen.backupPath, absTargetPath);

  return {
    restoredId: chosen.id,
    targetPath: chosen.targetPath,
    restoredFrom: chosen.relativeBackupPath,
    ...(safetyBackup ? { safetyBackup } : {}),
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
