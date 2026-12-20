export * from "./types.js";
export { ingestHarborJobs, type RawHarborTrial } from "./ingest/harbor-job.js";
export { inferCanonicalToolKind, normalizeHarborTrial } from "./normalize/normalize-trial.js";
export { analyzeCacheForensics } from "./cache-forensics.js";
export {
  BUILTIN_RATE_CARDS,
  attributeTrialFailure,
  estimateTrialCost,
  extractEngineeringSignals,
  resolveRateCard,
} from "./attribution.js";
export {
  analyzeHarborJobDirs,
  analyzeRawTrial,
  bootstrapPairedDiffCi95,
  compareAnalyzedTrials,
  compareHarborJobs,
  exactMcNemarPValue,
  summarizeJobForensics,
  type CompareHarborJobsOptions,
} from "./paired-ab.js";
export { renderPairedMarkdownReport } from "./report/render.js";
export { runForensicsCli } from "./cli.js";
