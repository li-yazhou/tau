#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_FILES = [
  resolve(ROOT, "package.json"),
  resolve(ROOT, "packages/ai/package.json"),
  resolve(ROOT, "packages/core/package.json"),
  resolve(ROOT, "packages/agent/package.json"),
  resolve(ROOT, "packages/cli/package.json"),
  resolve(ROOT, "packages/evals/package.json"),
  resolve(ROOT, "packages/web/package.json"),
  resolve(ROOT, "integrations/paseo-provider-tau/package.json"),
];
const CHANGELOG_PATH = resolve(ROOT, "CHANGELOG.md");
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

function parseArgs(argv) {
  let target = "";
  let dryRun = false;
  let noGit = false;
  let skipChecks = false;

  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--no-git") noGit = true;
    else if (arg === "--skip-checks") skipChecks = true;
    else if (!arg.startsWith("-") && !target) target = arg;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  if (!target) {
    console.error(
      "Usage: pnpm release <patch|minor|major|X.Y.Z> [--dry-run] [--no-git] [--skip-checks]"
    );
    process.exit(1);
  }

  return { target, dryRun, noGit, skipChecks };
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

function main() {
  const { target, dryRun, noGit, skipChecks } = parseArgs(process.argv.slice(2));
  const rootPkg = JSON.parse(readFileSync(PACKAGE_FILES[0], "utf8"));
  const currentVersion = String(rootPkg.version ?? "0.0.0");
  const nextVersion = computeNextVersion(currentVersion, target);
  const dateStr = formatTodayLocal();

  console.log(`[release] ${currentVersion} -> ${nextVersion}${dryRun ? " (dry-run)" : ""}`);

  if (!skipChecks && !dryRun) {
    console.log("[release] Running typecheck and tests...");
    execFileSync(resolve(ROOT, "node_modules/.bin/tsc"), ["-b"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    execFileSync(resolve(ROOT, "node_modules/.bin/tsc"), ["--noEmit", "-p", "tsconfig.check.json"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    execFileSync(resolve(ROOT, "node_modules/.bin/vitest"), ["run"], {
      cwd: ROOT,
      stdio: "inherit",
    });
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
