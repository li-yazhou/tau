#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveRateCard } from "./attribution.js";
import {
  analyzeHarborJobDirs,
  compareHarborJobs,
  summarizeJobForensics,
} from "./paired-ab.js";
import { renderPairedMarkdownReport } from "./report/render.js";

function usage(): string {
  return [
    "Usage:",
    "  forensics compare --baseline <jobDir> [--baseline <jobDir2>] --candidate <jobDir> [--candidate <jobDir2>]",
    "                    [--baseline-label <name>] [--candidate-label <name>]",
    "                    [--pricing <deepseek-api|deepseek-v3-legacy|gpt-4.1-mini|path.json>]",
    "                    [--out-md <file.md>] [--out-json <file.json>]",
    "  forensics inspect --job <jobDir> [--job <jobDir2>] [--label <name>] [--pricing <card>] [--out-json <file.json>]",
  ].join("\n");
}

function writeOutFile(filePath: string, content: string): void {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

export function runForensicsCli(argv: readonly string[]): number {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  if (subcommand === "compare") {
    const parsed = parseArgs({
      args: [...rest],
      options: {
        baseline: { type: "string", multiple: true },
        candidate: { type: "string", multiple: true },
        "baseline-label": { type: "string" },
        "candidate-label": { type: "string" },
        pricing: { type: "string" },
        "out-md": { type: "string" },
        "out-json": { type: "string" },
      },
      strict: true,
    });

    const baselineDirs = parsed.values.baseline ?? [];
    const candidateDirs = parsed.values.candidate ?? [];
    if (baselineDirs.length === 0 || candidateDirs.length === 0) {
      process.stderr.write("Error: --baseline and --candidate are required.\n");
      process.stderr.write(`${usage()}\n`);
      return 2;
    }

    const rateCard = resolveRateCard(parsed.values.pricing);
    const report = compareHarborJobs({
      baselineDirs,
      candidateDirs,
      ...(parsed.values["baseline-label"] ? { baselineLabel: parsed.values["baseline-label"] } : {}),
      ...(parsed.values["candidate-label"]
        ? { candidateLabel: parsed.values["candidate-label"] }
        : {}),
      rateCard,
    });

    const md = renderPairedMarkdownReport(report);
    if (parsed.values["out-md"]) {
      writeOutFile(parsed.values["out-md"], md);
    }
    if (parsed.values["out-json"]) {
      writeOutFile(parsed.values["out-json"], `${JSON.stringify(report, null, 2)}\n`);
    }
    if (!parsed.values["out-md"]) {
      process.stdout.write(md);
    } else {
      process.stdout.write(
        `Wrote forensics report: ${resolve(parsed.values["out-md"])}` +
          (parsed.values["out-json"] ? ` + ${resolve(parsed.values["out-json"])}` : "") +
          "\n"
      );
    }
    return 0;
  }

  if (subcommand === "inspect") {
    const parsed = parseArgs({
      args: [...rest],
      options: {
        job: { type: "string", multiple: true },
        label: { type: "string" },
        pricing: { type: "string" },
        "out-json": { type: "string" },
      },
      strict: true,
    });

    const jobDirs = parsed.values.job ?? [];
    if (jobDirs.length === 0) {
      process.stderr.write("Error: at least one --job <dir> is required.\n");
      return 2;
    }

    const rateCard = resolveRateCard(parsed.values.pricing);
    const trials = analyzeHarborJobDirs(jobDirs, rateCard);
    const summary = summarizeJobForensics(
      parsed.values.label ?? trials[0]?.trial.agentName ?? "job",
      jobDirs,
      trials
    );
    const payload = `${JSON.stringify({ rateCard, summary, trials }, null, 2)}\n`;
    if (parsed.values["out-json"]) {
      writeOutFile(parsed.values["out-json"], payload);
    } else {
      process.stdout.write(payload);
    }
    return 0;
  }

  process.stderr.write(`Unknown subcommand: ${subcommand}\n${usage()}\n`);
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = runForensicsCli(process.argv.slice(2));
}
