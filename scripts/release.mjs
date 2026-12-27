#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_PACKAGE_FILES = [
  resolve(ROOT, "package.json"),
  resolve(ROOT, "packages/ai/package.json"),
  resolve(ROOT, "packages/core/package.json"),
  resolve(ROOT, "packages/agent/package.json"),
  resolve(ROOT, "packages/cli/package.json"),
  resolve(ROOT, "packages/evals/package.json"),
  resolve(ROOT, "packages/forensics/package.json"),
  resolve(ROOT, "packages/web/package.json"),
];
const PACKAGE_FILES = [
  ...WORKSPACE_PACKAGE_FILES,
  resolve(ROOT, "integrations/paseo-provider-tau/package.json"),
];
const LOCKFILE_PATH = resolve(ROOT, "pnpm-lock.yaml");
const CHANGELOG_PATH = resolve(ROOT, "CHANGELOG.md");
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

function parseArgs(argv) {
  let target = "";
  let dryRun = false;
  let noGit = false;
  let skipChecks = false;
  let checkOnly = false;

  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--no-git") noGit = true;
    else if (arg === "--skip-checks") skipChecks = true;
    else if (arg === "--check-only") checkOnly = true;
    else if (!arg.startsWith("-") && !target) target = arg;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  if (!checkOnly && !target) {
    console.error(
      "Usage: pnpm release <patch|minor|major|X.Y.Z> [--dry-run] [--no-git] [--skip-checks] | node scripts/release.mjs --check-only"
    );
    process.exit(1);
  }

  return { target, dryRun, noGit, skipChecks, checkOnly };
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse the top-level `importers:` block of pnpm-lock.yaml (lockfileVersion 9)
 * into `{ [importerPath]: { dependencies: { [pkg]: specifier }, ... } }` without external deps.
 */
function parseLockfileImporters(raw) {
  const lines = raw.split(/\r?\n/);
  const importers = new Map();
  let inImporters = false;
  let currentImporter = null;
  let currentSection = null;
  let currentDep = null;

  for (const line of lines) {
    if (!inImporters) {
      if (line === "importers:") {
        inImporters = true;
      }
      continue;
    }

    // Reached next top-level YAML key (no leading whitespace)
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) {
      break;
    }

    if (line.trim() === "" || line.trim().startsWith("#")) {
      continue;
    }

    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 2 && (trimmed.endsWith(":") || trimmed.endsWith(": {}"))) {
      const isEmptyInline = trimmed.endsWith(": {}");
      const rawKey = isEmptyInline ? trimmed.slice(0, -4) : trimmed.slice(0, -1);
      const key = unquoteYamlScalar(rawKey);
      currentImporter = isEmptyInline ? null : key;
      currentSection = null;
      currentDep = null;
      importers.set(key, {
        dependencies: new Map(),
        devDependencies: new Map(),
        optionalDependencies: new Map(),
      });
      continue;
    }

    if (indent === 4 && trimmed.endsWith(":") && currentImporter) {
      const section = unquoteYamlScalar(trimmed.slice(0, -1));
      currentSection = DEP_SECTIONS.includes(section) ? section : null;
      currentDep = null;
      continue;
    }

    if (indent === 6 && trimmed.endsWith(":") && currentImporter && currentSection) {
      currentDep = unquoteYamlScalar(trimmed.slice(0, -1));
      continue;
    }

    if (indent === 8 && currentImporter && currentSection && currentDep) {
      const match = /^specifier:\s*(.+)$/.exec(trimmed);
      if (match?.[1]) {
        importers.get(currentImporter)[currentSection].set(
          currentDep,
          unquoteYamlScalar(match[1])
        );
      }
    }
  }

  return importers;
}

/**
 * Offline guard verifying every workspace package.json dependency specifier matches pnpm-lock.yaml.
 * Prevents ERR_PNPM_OUTDATED_LOCKFILE failures on CI when package.json is edited without syncing lockfile.
 */
function verifyLockfileSync() {
  if (!existsSync(LOCKFILE_PATH)) {
    throw new Error("pnpm-lock.yaml not found at repository root");
  }

  const importers = parseLockfileImporters(readFileSync(LOCKFILE_PATH, "utf8"));
  const mismatches = [];

  for (const pkgPath of WORKSPACE_PACKAGE_FILES) {
    if (!existsSync(pkgPath)) continue;
    const relDir = relative(ROOT, dirname(pkgPath)).replace(/\\/g, "/") || ".";
    const importer = importers.get(relDir);
    if (!importer) {
      mismatches.push(`${relDir}: missing importer entry in pnpm-lock.yaml`);
      continue;
    }

    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    for (const section of DEP_SECTIONS) {
      const pkgDeps = pkg[section] ?? {};
      const lockDeps = importer[section];

      for (const [name, spec] of Object.entries(pkgDeps)) {
        const lockSpec = lockDeps.get(name);
        if (lockSpec === undefined) {
          mismatches.push(`${relDir} (${section}): "${name}@${spec}" missing from pnpm-lock.yaml`);
        } else if (lockSpec !== spec) {
          mismatches.push(
            `${relDir} (${section}): "${name}" package.json="${spec}" != lockfile="${lockSpec}"`
          );
        }
      }

      for (const [name, lockSpec] of lockDeps.entries()) {
        if (!(name in pkgDeps)) {
          mismatches.push(
            `${relDir} (${section}): stale "${name}@${lockSpec}" in pnpm-lock.yaml (removed from package.json)`
          );
        }
      }
    }
  }

  if (mismatches.length > 0) {
    throw new Error(
      `pnpm-lock.yaml is out of sync with workspace package.json:\n  - ${mismatches.join("\n  - ")}\nRun "pnpm install --lockfile-only" to fix.`
    );
  }
}

function computeNextVersion(current, target) {
  const cleanTarget = target.replace(/^v/, "");
  if (SEMVER_RE.test(cleanTarget)) {
    return cleanTarget;
  }

  const match = SEMVER_RE.exec(current);
  if (!match) {
    throw new Error(`Current package.json version "${current}" is not valid SemVer`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (cleanTarget === "major") return `${major + 1}.0.0`;
  if (cleanTarget === "minor") return `${major}.${minor + 1}.0`;
  if (cleanTarget === "patch") return `${major}.${minor}.${patch + 1}`;

  throw new Error(
    `Invalid version target "${target}". Expected patch, minor, major, or SemVer (e.g. 0.2.0).`
  );
}

function formatTodayLocal() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function updateChangelog(nextVersion, dateStr, dryRun) {
  if (!existsSync(CHANGELOG_PATH)) {
    return { changed: false, note: "CHANGELOG.md not found" };
  }
  const raw = readFileSync(CHANGELOG_PATH, "utf8");
  if (raw.includes(`## [${nextVersion}]`)) {
    return { changed: false, note: `CHANGELOG.md already contains [${nextVersion}]` };
  }

  const marker = "## [Unreleased]";
  const markerIdx = raw.indexOf(marker);
  if (markerIdx === -1) {
    throw new Error("CHANGELOG.md is missing an '## [Unreleased]' section");
  }

  const afterMarkerIdx = markerIdx + marker.length;
  const nextSectionMatch = /\n## \[/.exec(raw.slice(afterMarkerIdx));
  const unreleasedBodyEnd = nextSectionMatch
    ? afterMarkerIdx + nextSectionMatch.index
    : raw.length;
  const unreleasedBody = raw.slice(afterMarkerIdx, unreleasedBodyEnd).trim();

  if (!unreleasedBody) {
    throw new Error("CHANGELOG.md '## [Unreleased]' section is empty; nothing to release");
  }

  const updated =
    raw.slice(0, markerIdx) +
    `## [Unreleased]\n\n## [${nextVersion}] - ${dateStr}\n\n${unreleasedBody}\n` +
    raw.slice(unreleasedBodyEnd);

  if (!dryRun) {
    writeFileSync(CHANGELOG_PATH, updated, "utf8");
  }
  return { changed: true, note: `Archived [Unreleased] -> [${nextVersion}] - ${dateStr}` };
}

function runReleaseChecks(nextVersion) {
  console.log("[release] Running typecheck, CLI/WebUI build, tests, and offline evals...");
  execFileSync(resolve(ROOT, "node_modules/.bin/tsc"), ["-b"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  execFileSync(resolve(ROOT, "node_modules/.bin/tsc"), ["--noEmit", "-p", "tsconfig.check.json"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  execFileSync(resolve(ROOT, "packages/cli/node_modules/.bin/tsup"), [], {
    cwd: resolve(ROOT, "packages/cli"),
    stdio: "inherit",
    env: { ...process.env, TAU_BUILD_VERSION: nextVersion },
  });
  execFileSync(resolve(ROOT, "packages/web/node_modules/.bin/tsc"), ["--noEmit"], {
    cwd: resolve(ROOT, "packages/web"),
    stdio: "inherit",
  });
  execFileSync(resolve(ROOT, "packages/web/node_modules/.bin/vite"), ["build"], {
    cwd: resolve(ROOT, "packages/web"),
    stdio: "inherit",
  });
  execFileSync(resolve(ROOT, "node_modules/.bin/vitest"), ["run"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  execFileSync(resolve(ROOT, "node_modules/.bin/tsx"), ["packages/evals/src/runner.ts", "--mock"], {
    cwd: ROOT,
    stdio: "inherit",
  });
}

function main() {
  const { target, dryRun, noGit, skipChecks, checkOnly } = parseArgs(process.argv.slice(2));

  verifyLockfileSync();
  console.log("[release] Lockfile sync check passed (all 7 workspace packages match pnpm-lock.yaml).");
  if (checkOnly) {
    return;
  }

  const rootPkg = JSON.parse(readFileSync(PACKAGE_FILES[0], "utf8"));
  const currentVersion = String(rootPkg.version ?? "0.0.0");
  const nextVersion = computeNextVersion(currentVersion, target);
  const dateStr = formatTodayLocal();

  console.log(`[release] ${currentVersion} -> ${nextVersion}${dryRun ? " (dry-run)" : ""}`);

  if (!skipChecks && !dryRun) {
    runReleaseChecks(nextVersion);
  }

  const touched = [];
  for (const pkgPath of PACKAGE_FILES) {
    if (!existsSync(pkgPath)) continue;
    const data = JSON.parse(readFileSync(pkgPath, "utf8"));
    data.version = nextVersion;
    if (!dryRun) {
      writeFileSync(pkgPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    }
    touched.push(pkgPath);
    console.log(`[release] ${dryRun ? "Would update" : "Updated"} ${pkgPath} -> ${nextVersion}`);
  }

  const changelogResult = updateChangelog(nextVersion, dateStr, dryRun);
  console.log(`[release] ${changelogResult.note}`);
  if (changelogResult.changed) {
    touched.push(CHANGELOG_PATH);
  }

  if (dryRun) {
    console.log("[release] Dry run complete. No files modified.");
    return;
  }

  if (noGit) {
    console.log(
      `[release] Skipped git commit/tag (--no-git). Next:\n` +
        `  git add ${touched.map((p) => p.replace(`${ROOT}/`, "")).join(" ")}\n` +
        `  git commit -m "chore(release): v${nextVersion}"\n` +
        `  git tag -a v${nextVersion} -m "Release v${nextVersion}"`
    );
    return;
  }

  const relPaths = touched.map((p) => p.replace(`${ROOT}/`, ""));
  execFileSync("git", ["add", ...relPaths], { cwd: ROOT, stdio: "inherit" });
  execFileSync("git", ["commit", "-m", `chore(release): v${nextVersion}`], {
    cwd: ROOT,
    stdio: "inherit",
  });
  execFileSync("git", ["tag", "-a", `v${nextVersion}`, "-m", `Release v${nextVersion}`], {
    cwd: ROOT,
    stdio: "inherit",
  });
  console.log(`[release] Tagged v${nextVersion} successfully.`);
}

main();
