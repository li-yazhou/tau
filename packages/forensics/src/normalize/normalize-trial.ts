import type { RawHarborTrial } from "../ingest/harbor-job.js";
import type {
  CanonicalToolKind,
  NormalizedAction,
  NormalizedStep,
  NormalizedTerminalStatus,
  NormalizedTrial,
  RepairNotice,
  TrialTimingSec,
} from "../types.js";

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asInt(v: unknown): number | null {
  const n = asNumber(v);
  return n !== null && Number.isInteger(n) ? n : null;
}

function durationSecBetween(timingObj: unknown): number | null {
  const rec = asRecord(timingObj);
  if (!rec) return null;
  const start = asString(rec["started_at"]);
  const end = asString(rec["finished_at"]);
  if (!start || !end) return null;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return Number(((endMs - startMs) / 1000).toFixed(3));
}

function extractTextFromParts(parts: unknown): {
  text: string;
  thinking: string;
} {
  if (typeof parts === "string") {
    return { text: parts, thinking: "" };
  }
  const textChunks: string[] = [];
  const thinkingChunks: string[] = [];
  for (const rawPart of asArray(parts)) {
    const part = asRecord(rawPart);
    if (!part) continue;
    const type = asString(part["type"]);
    if (type === "text") {
      const t = asString(part["text"]);
      if (t) textChunks.push(t);
    } else if (type === "reasoning") {
      const reasoning = asRecord(part["reasoning"]);
      const rt = asString(reasoning?.["text"]) ?? asString(part["text"]);
      if (rt) thinkingChunks.push(rt);
    }
  }
  return {
    text: textChunks.join("\n"),
    thinking: thinkingChunks.join("\n"),
  };
}

/**
 * Maps ATIF v2 canonical types or raw tool names across Harnesses (Tau, DSH,
 * OpenCode, Hermes, Codex, Claude Code) into a unified CanonicalToolKind.
 */
export function inferCanonicalToolKind(
  rawName: string,
  canonicalObj: Record<string, unknown> | null
): { kind: CanonicalToolKind; inferred: boolean } {
  const canonicalType = asString(canonicalObj?.["type"]);
  if (canonicalType) {
    switch (canonicalType) {
      case "shell_command":
      case "shell_send_input":
      case "script_exec":
        return { kind: "shell_command", inferred: false };
      case "file_read":
        return { kind: "file_read", inferred: false };
      case "file_write": {
        const fw = asRecord(canonicalObj?.["file_write"]);
        const op = asString(fw?.["operation"]);
        return { kind: op === "edit" ? "file_edit" : "file_write", inferred: false };
      }
      case "file_search":
        return { kind: "file_search", inferred: false };
      case "file_list":
        return { kind: "file_list", inferred: false };
      case "search":
        return { kind: "web_search", inferred: false };
      case "web_fetch":
        return { kind: "web_fetch", inferred: false };
      case "skill_activate":
      case "skill_reference":
      case "skill_script":
        return { kind: "skill_activate", inferred: false };
      case "subagent":
        return { kind: "subagent", inferred: false };
      case "elicitation":
        return { kind: "elicitation", inferred: false };
      default:
        break;
    }
  }

  const normalized = rawName.trim().toLowerCase();
  if (
    normalized === "bash" ||
    normalized === "shell" ||
    normalized === "run_command" ||
    normalized === "exec_command" ||
    normalized === "terminal"
  ) {
    return { kind: "shell_command", inferred: true };
  }
  if (normalized === "read" || normalized === "read_file" || normalized === "view_file") {
    return { kind: "file_read", inferred: true };
  }
  if (normalized === "write" || normalized === "write_file" || normalized === "create_file") {
    return { kind: "file_write", inferred: true };
  }
  if (
    normalized === "edit" ||
    normalized === "edit_file" ||
    normalized === "apply_patch" ||
    normalized === "str_replace" ||
    normalized === "str_replace_editor" ||
    normalized === "patch"
  ) {
    return { kind: "file_edit", inferred: true };
  }
  if (normalized === "grep" || normalized === "rg" || normalized === "search_files" || normalized === "ripgrep") {
    return { kind: "file_search", inferred: true };
  }
  if (normalized === "glob" || normalized === "list_files" || normalized === "find_files" || normalized === "ls") {
    return { kind: "file_list", inferred: true };
  }
  if (normalized === "web_search" || normalized === "websearch") {
    return { kind: "web_search", inferred: true };
  }
  if (normalized === "web_fetch" || normalized === "webfetch") {
    return { kind: "web_fetch", inferred: true };
  }
  if (normalized === "load_skill" || normalized === "skill") {
    return { kind: "skill_activate", inferred: true };
  }
  if (normalized === "delegate_explore" || normalized === "task" || normalized === "subagent") {
    return { kind: "subagent", inferred: true };
  }
  if (normalized === "ask_user" || normalized === "askuserquestion") {
    return { kind: "elicitation", inferred: true };
  }
  return { kind: "other", inferred: true };
}

const EXIT_CODE_RE = /\[(?:exit\s*code|Exit\s*code)\s*:\s*(-?\d+)\]/;
const TIMEOUT_OUTPUT_RE = /\[Command timed out|timed out after \d+/i;
const CMD_NOT_FOUND_RE = /:\s*command not found\b/i;

function extractImplicitBashFailure(outputText: string): {
  exitCode: number | null;
  timedOut: boolean;
  implicitError: boolean;
} {
  const timedOut = TIMEOUT_OUTPUT_RE.test(outputText);
  const exitMatch = EXIT_CODE_RE.exec(outputText);
  if (exitMatch && exitMatch[1] !== undefined) {
    const code = Number.parseInt(exitMatch[1], 10);
    if (Number.isFinite(code)) {
      return { exitCode: code, timedOut, implicitError: code !== 0 || timedOut };
    }
  }
  if (timedOut) {
    return { exitCode: 124, timedOut: true, implicitError: true };
  }
  // Catch DSH's `bash: line 1: foo: command not found` when tool result omits exit code
  if (CMD_NOT_FOUND_RE.test(outputText) && outputText.includes("[stderr]")) {
    return { exitCode: 127, timedOut: false, implicitError: true };
  }
  return { exitCode: null, timedOut: false, implicitError: false };
}

function summarizeAction(
  kind: CanonicalToolKind,
  rawName: string,
  args: Record<string, unknown>
): string {
  if (kind === "shell_command") {
    const cmd = asString(args["command"]) ?? asString(args["cmd"]) ?? "";
    const compact = cmd.replace(/\s+/g, " ").trim();
    return compact.length > 96 ? `${compact.slice(0, 93)}...` : compact || rawName;
  }
  if (kind === "file_read" || kind === "file_write" || kind === "file_edit") {
    const path = asString(args["path"]) ?? asString(args["file_path"]);
    if (path) return `${rawName}(${path})`;
    if (rawName === "apply_patch") {
      const patch = asString(args["input"]) ?? "";
      const fileMatch = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\n]+)/.exec(patch);
      if (fileMatch?.[1]) return `apply_patch(${fileMatch[1].trim()})`;
    }
    return rawName;
  }
  if (kind === "file_search" || kind === "file_list") {
    const pat = asString(args["pattern"]) ?? asString(args["query"]) ?? "";
    return `${rawName}(${pat.slice(0, 60)})`;
  }
  return rawName;
}

interface DshRepairContext {
  readonly finalReasonKind: string | null;
  readonly finalErrorText: string | null;
  readonly truncatedCallIds: ReadonlySet<string>;
  readonly truncatedThinkingSteps: ReadonlySet<number>;
  readonly totalTruncatedEvents: number;
}

function parseDshEvents(events: readonly Record<string, unknown>[]): DshRepairContext {
  let finalReasonKind: string | null = null;
  let finalErrorText: string | null = null;
  const truncatedCallIds = new Set<string>();
  const truncatedThinkingSteps = new Set<number>();
  let totalTruncatedEvents = 0;
  let currentStepNum = 0;

  for (const ev of events) {
    const type = asString(ev["type"]);
    if (type === "status" && asString(ev["phase"]) === "step_start") {
      const stepNum = asInt(ev["step"]);
      if (stepNum !== null) {
        currentStepNum = stepNum;
      } else {
        currentStepNum += 1;
      }
    }
    if (ev["truncated"] === true) {
      totalTruncatedEvents += 1;
      if (type === "thinking" && currentStepNum > 0) {
        truncatedThinkingSteps.add(currentStepNum);
      }
      const callId = asString(ev["callId"]);
      if (callId) {
        truncatedCallIds.add(callId);
      }
    }
    if (type === "final" || (type === "status" && asString(ev["phase"]) === "turn_end")) {
      const reason = asRecord(ev["reason"]);
      const kind = asString(reason?.["kind"]);
      if (kind) finalReasonKind = kind;
      const errMsg = asString(reason?.["message"]) ?? asString(ev["error"]);
      if (errMsg) finalErrorText = errMsg;
    }
  }

  return {
    finalReasonKind,
    finalErrorText,
    truncatedCallIds,
    truncatedThinkingSteps,
    totalTruncatedEvents,
  };
}

function mapStatusString(raw: string | null): NormalizedTerminalStatus {
  if (!raw) return "unknown";
  const s = raw.toLowerCase();
  if (s === "completed" || s === "complete" || s === "success") return "completed";
  if (s === "max_steps" || s === "max_turns") return "max_steps";
  if (s === "cancelled" || s === "canceled" || s === "aborted") return "cancelled";
  if (s === "timed_out" || s === "timeout") return "timeout";
  if (s === "failed" || s === "error" || s === "errored" || s === "doom_loop") return "failed";
  return "unknown";
}

function parseReward(resultJson: Record<string, unknown> | null, rewardTxt: string | null): number | null {
  const verifierRes = asRecord(resultJson?.["verifier_result"]);
  const rewards = asRecord(verifierRes?.["rewards"]);
  const fromJson = asNumber(rewards?.["reward"]);
  if (fromJson !== null) return fromJson;
  if (rewardTxt !== null) {
    const parsed = Number.parseFloat(rewardTxt.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Normalizes a raw Harbor trial (ATIF v2.0, ATIF v1.x fallback, DSH events,
 * or Tau trace) into a single cross-Harness `NormalizedTrial` with transparent
 * repair notices.
 */
export function normalizeHarborTrial(raw: RawHarborTrial): NormalizedTrial {
  const repairs: RepairNotice[] = [];
  const rj = raw.resultJson;
  const dsh = parseDshEvents(raw.dshEvents);

  const config = asRecord(rj?.["config"]);
  const agentInfo = asRecord(rj?.["agent_info"]);
  const modelInfo = asRecord(agentInfo?.["model_info"]);
  const agentResult = asRecord(rj?.["agent_result"]);
  const excInfo = asRecord(rj?.["exception_info"]);

  const taskName =
    asString(rj?.["task_name"]) ??
    raw.trialName.split("__")[0] ??
    raw.trialName;
  const taskChecksum = asString(rj?.["task_checksum"]);
  const datasetSource = asString(rj?.["source"]);
  let agentName = asString(agentInfo?.["name"]) ?? "unknown";
  let agentVersion = asString(agentInfo?.["version"]);
  let modelName = asString(modelInfo?.["name"]) ?? "unknown";
  const providerName = asString(modelInfo?.["provider"]);

  const reward = parseReward(rj, raw.rewardTxt);
  const rewardValid = rj?.["reward_valid"] !== false;
  const exceptionType = asString(excInfo?.["exception_type"]);
  const exceptionMessage = asString(excInfo?.["exception_message"]);

  const timing: TrialTimingSec = {
    envSetupSec: durationSecBetween(rj?.["environment_setup"]),
    agentSetupSec: durationSecBetween(rj?.["agent_setup"]),
    agentExecSec: durationSecBetween(rj?.["agent_execution"]),
    verifierSec: durationSecBetween(rj?.["verifier"]),
    totalSec: durationSecBetween(rj),
  };

  const agentCfg = asRecord(config?.["agent"]);
  const agentTimeoutSec =
    asNumber(agentCfg?.["override_timeout_sec"]) ??
    asNumber(agentCfg?.["max_timeout_sec"]);

  const steps: NormalizedStep[] = [];
  let rawTrajStatus: string | null = null;
  let totalInputTokens = asInt(agentResult?.["n_input_tokens"]);
  let totalOutputTokens = asInt(agentResult?.["n_output_tokens"]);
  let totalCacheReadTokens = asInt(agentResult?.["n_cache_tokens"]);
  let totalCacheWriteTokens: number | null = null;
  const reportedCostUsd = asNumber(agentResult?.["cost_usd"]);
  let rawDecisionsCount = 0;
  let deniedApprovalsCount = 0;

  let canonicalInferredCount = 0;
  let implicitExitCount = 0;
  let truncatedRecoveredCount = 0;

  // Prefer native/converted ATIF v2.0 records; fall back cleanly to ATIF v1.x
  if (raw.atifV2Records.length > 0) {
    let agentTurnOrdinal = 0;
    for (const rec of raw.atifV2Records) {
      const recType = asString(rec["type"]);
      if (recType === "trajectory") {
        const traj = asRecord(rec["trajectory"]);
        if (!traj) continue;
        rawTrajStatus = asString(traj["status"]);
        const ag = asRecord(traj["agent"]);
        if (ag) {
          agentName = asString(ag["name"]) ?? agentName;
          agentVersion = asString(ag["version"]) ?? agentVersion;
          const m = asRecord(ag["model"]);
          modelName = asString(m?.["name"]) ?? modelName;
        }
        const fm = asRecord(traj["final_metrics"]);
        if (fm) {
          totalInputTokens = asInt(fm["total_input_tokens"]) ?? totalInputTokens;
          totalOutputTokens = asInt(fm["total_output_tokens"]) ?? totalOutputTokens;
          totalCacheReadTokens = asInt(fm["total_cache_read_tokens"]) ?? totalCacheReadTokens;
          totalCacheWriteTokens = asInt(fm["total_cache_write_tokens"]) ?? totalCacheWriteTokens;
        }
        const ext = asRecord(traj["extensions"]);
        const tauExt = asRecord(ext?.["dev.tau.harness"]);
        if (tauExt) {
          rawDecisionsCount = asArray(tauExt["decisions"]).length;
          deniedApprovalsCount = asArray(tauExt["denied_approvals"]).length;
        }
      } else if (recType === "step") {
        const st = asRecord(rec["step"]);
        if (!st) continue;
        const stepId = asInt(st["step_id"]) ?? steps.length + 1;
        const sourceRaw = asString(st["source"]) ?? "agent";
        const source: NormalizedStep["source"] =
          sourceRaw === "system" || sourceRaw === "user" ? sourceRaw : "agent";
        if (source === "agent") {
          agentTurnOrdinal += 1;
        }

        const { text, thinking } = extractTextFromParts(st["content"]);
        const thinkingTruncated =
          source === "agent" && dsh.truncatedThinkingSteps.has(agentTurnOrdinal);
        if (thinkingTruncated) truncatedRecoveredCount += 1;

        const actions: NormalizedAction[] = [];
        for (const rawAct of asArray(st["actions"])) {
          const act = asRecord(rawAct);
          if (!act) continue;
          const actionId = asString(act["action_id"]) ?? `step-${stepId}-act-${actions.length + 1}`;
          const rawName = asString(act["name"]) ?? "unknown";
          const args = asRecord(act["arguments"]) ?? {};
          const canonicalObj = asRecord(act["canonical"]);
          const { kind: canonicalKind, inferred } = inferCanonicalToolKind(rawName, canonicalObj);
          if (inferred) canonicalInferredCount += 1;

          const outParts = extractTextFromParts(act["output"]);
          const outputText = outParts.text;
          const outputBytes = Buffer.byteLength(outputText, "utf8");

          const actErr = asRecord(act["error"]);
          let errored = act["errored"] === true || actErr !== null;
          let errorCode = asString(actErr?.["code"]);

          const shellCanon = asRecord(canonicalObj?.["shell_command"]);
          let exitCode = asInt(shellCanon?.["exit_code"]);

          const actExt = asRecord(act["extensions"]);
          const tauActExt = asRecord(actExt?.["dev.tau.harness"]);
          const tauDetails = asRecord(tauActExt?.["details"]);
          if (exitCode === null) {
            exitCode = asInt(tauDetails?.["exitCode"]);
          }
          let timedOut = tauDetails?.["timedOut"] === true;

          let truncated =
            tauDetails?.["truncated"] === true ||
            dsh.truncatedCallIds.has(actionId);
          if (dsh.truncatedCallIds.has(actionId)) {
            truncatedRecoveredCount += 1;
          }

          // DSH repair #4: recover implicit bash exit codes when ATIF marked errored=false/null
          if (canonicalKind === "shell_command" && !errored) {
            const implicit = extractImplicitBashFailure(outputText);
            if (implicit.implicitError) {
              errored = true;
              implicitExitCount += 1;
              if (exitCode === null) exitCode = implicit.exitCode;
              if (implicit.timedOut) timedOut = true;
              if (!errorCode && exitCode !== null) {
                errorCode = `implicit_exit_${exitCode}`;
              }
            }
          }

          const actMetrics = asRecord(act["metrics"]);
          const actDurationMs = asNumber(actMetrics?.["duration_ms"]);

          actions.push({
            actionId,
            stepId,
            rawName,
            canonicalKind,
            arguments: args,
            outputText,
            outputBytes,
            errored,
            errorCode,
            exitCode,
            timedOut,
            truncated,
            durationMs: actDurationMs,
            summary: summarizeAction(canonicalKind, rawName, args),
          });
        }

        const metrics = asRecord(st["metrics"]);
        const compaction = asRecord(st["compaction"]);
        const compTrigger = asString(compaction?.["trigger"]);
        const compactionKind: NormalizedStep["compactionKind"] =
          compTrigger === "pruning"
            ? "prune"
            : compaction !== null
              ? "compact"
              : null;

        const stepErr = asRecord(st["error"]);
        steps.push({
          stepId,
          source,
          startTime: asString(st["start_time"]),
          endTime: asString(st["end_time"]),
          thinking,
          thinkingTruncated,
          text,
          actions,
          inputTokens: asInt(metrics?.["input_tokens"]),
          outputTokens: asInt(metrics?.["output_tokens"]),
          cacheReadTokens: asInt(metrics?.["cache_read_tokens"]),
          cacheWriteTokens: asInt(metrics?.["cache_write_tokens"]),
          ttftMs: asNumber(metrics?.["time_to_first_token_ms"]),
          durationMs: asNumber(metrics?.["duration_ms"]),
          compactionTriggered: compactionKind !== null,
          compactionKind,
          stopReason: asString(st["stop_reason"]),
          errorCode: asString(stepErr?.["code"]),
        });
      }
    }
  } else if (raw.atifV1Json) {
    repairs.push({
      code: "v1_fallback_loaded",
      count: 1,
      detail: "Loaded ATIF v1.x trajectory.json because trajectory.atif.jsonl was absent",
    });
    const ag = asRecord(raw.atifV1Json["agent"]);
    if (ag) {
      agentName = asString(ag["name"]) ?? agentName;
      agentVersion = asString(ag["version"]) ?? agentVersion;
      modelName = asString(ag["model_name"]) ?? modelName;
    }
    for (const rawStep of asArray(raw.atifV1Json["steps"])) {
      const st = asRecord(rawStep);
      if (!st) continue;
      const stepId = asInt(st["step_id"]) ?? steps.length + 1;
      const sourceRaw = asString(st["source"]) ?? "agent";
      const source: NormalizedStep["source"] =
        sourceRaw === "system" || sourceRaw === "user" ? sourceRaw : "agent";
      const obs = asRecord(st["observation"]);
      const obsById = new Map<string, Record<string, unknown>>();
      for (const rawRes of asArray(obs?.["results"])) {
        const res = asRecord(rawRes);
        const cid = asString(res?.["source_call_id"]);
        if (cid && res) obsById.set(cid, res);
      }

      const actions: NormalizedAction[] = [];
      for (const rawTc of asArray(st["tool_calls"])) {
        const tc = asRecord(rawTc);
        if (!tc) continue;
        const actionId = asString(tc["tool_call_id"]) ?? `step-${stepId}-tc-${actions.length + 1}`;
        const rawName = asString(tc["function_name"]) ?? "unknown";
        const args = asRecord(tc["arguments"]) ?? {};
        const { kind: canonicalKind } = inferCanonicalToolKind(rawName, null);
        canonicalInferredCount += 1;
        const matchedObs = obsById.get(actionId);
        const outputText = asString(matchedObs?.["content"]) ?? "";
        const obsExtra = asRecord(matchedObs?.["extra"]);
        let errored = obsExtra?.["is_error"] === true;
        let exitCode: number | null = null;
        let timedOut = false;
        let errorCode: string | null = null;
        if (canonicalKind === "shell_command" && !errored) {
          const implicit = extractImplicitBashFailure(outputText);
          if (implicit.implicitError) {
            errored = true;
            implicitExitCount += 1;
            exitCode = implicit.exitCode;
            timedOut = implicit.timedOut;
            errorCode = exitCode !== null ? `implicit_exit_${exitCode}` : null;
          }
        }
        actions.push({
          actionId,
          stepId,
          rawName,
          canonicalKind,
          arguments: args,
          outputText,
          outputBytes: Buffer.byteLength(outputText, "utf8"),
          errored,
          errorCode,
          exitCode,
          timedOut,
          truncated: dsh.truncatedCallIds.has(actionId),
          durationMs: null,
          summary: summarizeAction(canonicalKind, rawName, args),
        });
      }

      const metrics = asRecord(st["metrics"]);
      steps.push({
        stepId,
        source,
        startTime: asString(st["timestamp"]),
        endTime: null,
        thinking: asString(st["reasoning_content"]) ?? "",
        thinkingTruncated: false,
        text: asString(st["message"]) ?? "",
        actions,
        inputTokens: asInt(metrics?.["prompt_tokens"]),
        outputTokens: asInt(metrics?.["completion_tokens"]),
        cacheReadTokens: asInt(metrics?.["cached_tokens"]),
        cacheWriteTokens: null,
        ttftMs: null,
        durationMs: null,
        compactionTriggered: false,
        compactionKind: null,
        stopReason: null,
        errorCode: null,
      });
    }
  } else {
    repairs.push({
      code: "missing_trajectory",
      count: 1,
      detail: "Neither trajectory.atif.jsonl nor trajectory.json found in agent/",
    });
  }

  // Enrich from tau-trace.json if present and ATIF didn't carry decisions
  if (raw.tauTraceJson && rawDecisionsCount === 0) {
    rawDecisionsCount = asArray(raw.tauTraceJson["decisions"]).length;
    deniedApprovalsCount = asArray(raw.tauTraceJson["deniedApprovals"]).length;
  }

  // Resolve terminal status (with DSH repair #1: fix ATIF v1->v2 `status: "running"` bug)
  const isTimeoutException =
    exceptionType !== null && /timeout/i.test(exceptionType);
  let terminalStatus = mapStatusString(rawTrajStatus);
  if (rawTrajStatus === "running" || terminalStatus === "unknown") {
    if (dsh.finalReasonKind) {
      terminalStatus = mapStatusString(dsh.finalReasonKind);
      repairs.push({
        code: "dsh_status_repaired",
        count: 1,
        detail: `Repaired ATIF status "${rawTrajStatus ?? "null"}" -> "${terminalStatus}" via dsh-events.jsonl final.reason.kind="${dsh.finalReasonKind}"`,
      });
    } else if (isTimeoutException) {
      terminalStatus = "timeout";
    } else if (exceptionType !== null) {
      terminalStatus = "failed";
    } else if (reward !== null) {
      terminalStatus = "completed";
      if (rawTrajStatus === "running") {
        repairs.push({
          code: "dsh_status_repaired",
          count: 1,
          detail: 'Repaired ATIF status "running" -> "completed" via result.json (no exception, verifier completed)',
        });
      }
    }
  }

  const timedOut = isTimeoutException || terminalStatus === "timeout";

  if (truncatedRecoveredCount > 0 || dsh.totalTruncatedEvents > 0) {
    repairs.push({
      code: "dsh_truncated_recovered",
      count: Math.max(truncatedRecoveredCount, dsh.totalTruncatedEvents),
      detail: `Recovered ${Math.max(truncatedRecoveredCount, dsh.totalTruncatedEvents)} truncated event flag(s) dropped during ATIF v1->v2 conversion`,
    });
  }
  if (canonicalInferredCount > 0) {
    repairs.push({
      code: "canonical_inferred",
      count: canonicalInferredCount,
      detail: `Normalized ${canonicalInferredCount} action(s) missing ATIF v2 canonical metadata`,
    });
  }
  if (implicitExitCount > 0) {
    repairs.push({
      code: "dsh_implicit_exit_code",
      count: implicitExitCount,
      detail: `Extracted ${implicitExitCount} implicit non-zero shell failure(s) from bash output`,
    });
  }

  // Backfill aggregate token counts from step sums if result.json/final_metrics omitted them
  const agentSteps = steps.filter((s) => s.source === "agent");
  if (totalInputTokens === null && agentSteps.some((s) => s.inputTokens !== null)) {
    totalInputTokens = agentSteps.reduce((acc, s) => acc + (s.inputTokens ?? 0), 0);
  }
  if (totalOutputTokens === null && agentSteps.some((s) => s.outputTokens !== null)) {
    totalOutputTokens = agentSteps.reduce((acc, s) => acc + (s.outputTokens ?? 0), 0);
  }
  if (totalCacheReadTokens === null && agentSteps.some((s) => s.cacheReadTokens !== null)) {
    totalCacheReadTokens = agentSteps.reduce((acc, s) => acc + (s.cacheReadTokens ?? 0), 0);
  }
  if (totalCacheWriteTokens === null && agentSteps.some((s) => s.cacheWriteTokens !== null)) {
    totalCacheWriteTokens = agentSteps.reduce((acc, s) => acc + (s.cacheWriteTokens ?? 0), 0);
  }

  const verifierStdoutSnippet = raw.verifierStdout
    ? extractVerifierFailureSnippet(raw.verifierStdout)
    : null;

  return {
    trialName: raw.trialName,
    trialDir: raw.trialDir,
    jobDir: raw.jobDir,
    taskName,
    taskChecksum,
    datasetSource,
    agentName,
    agentVersion,
    modelName,
    providerName,
    reward,
    passed: reward !== null && reward >= 1.0 && exceptionType === null,
    rewardValid,
    exceptionType,
    exceptionMessage,
    terminalStatus,
    timedOut,
    agentTimeoutSec,
    timing,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    reportedCostUsd,
    steps,
    verifierStdoutSnippet,
    repairs,
    rawDecisionsCount,
    deniedApprovalsCount,
  };
}

function extractVerifierFailureSnippet(stdout: string): string {
  const lines = stdout.split(/\r?\n/);
  const failIdx = lines.findIndex((l) =>
    /=== FAILURES ===|FAILED |AssertionError|E\s+AssertionError/i.test(l)
  );
  const slice = failIdx >= 0 ? lines.slice(failIdx, failIdx + 24) : lines.slice(-16);
  const text = slice.join("\n").trim();
  return text.length > 900 ? `${text.slice(0, 897)}...` : text;
}
