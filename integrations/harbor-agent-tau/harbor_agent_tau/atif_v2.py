"""Native ATIF v2.0 (and ATIF v1.7 compatibility) converter for Tau PipeTraceArtifact."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from atif.v2.canonical_actions import (
    CanonicalAction,
    CanonicalElicitation,
    CanonicalExtension,
    CanonicalFileList,
    CanonicalFileRead,
    CanonicalFileSearch,
    CanonicalFileWrite,
    CanonicalSearch,
    CanonicalShellCommand,
    CanonicalSkillActivate,
    CanonicalSubagent,
    CanonicalWebFetch,
)
from atif.v2.documents import AtifTrajectoriesDocument, TrajectoryWithSteps
from atif.v2.models import (
    Action,
    AgentMetadata,
    CompactionInfo,
    ContentPart,
    DocumentMeta,
    EnvironmentDefinition,
    ErrorInfo,
    FinalMetrics,
    ModelMetadata,
    ReasoningContent,
    SandboxConfig,
    Session,
    Step,
    StepMetrics,
    Trajectory,
)
from atif.v2.records import SessionRecord
from harbor.models.trajectories import (
    Agent as V1Agent,
    FinalMetrics as V1FinalMetrics,
    Metrics as V1Metrics,
    Observation as V1Observation,
    ObservationResult as V1ObservationResult,
    Step as V1Step,
    ToolCall as V1ToolCall,
    Trajectory as V1Trajectory,
)

TAU_EXT_NAMESPACE = "dev.tau.harness"

_ENV_EXECUTOR_TOOLS = frozenset({"bash", "read", "write", "edit", "glob", "grep"})
_EXTERNAL_EXECUTOR_TOOLS = frozenset({"web_search", "web_fetch"})


def _ms_to_rfc3339(value: Any) -> str | None:
    """Convert Unix epoch milliseconds to RFC 3339 UTC timestamp string."""
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    if value <= 0:
        return None
    try:
        return (
            datetime.fromtimestamp(float(value) / 1000.0, tz=timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (OSError, OverflowError, ValueError):
        return None


def _now_rfc3339() -> str:
    return (
        datetime.now(tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _as_nonneg_int(value: Any) -> int | None:
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, float) and not isinstance(value, bool) and value >= 0 and value.is_integer():
        return int(value)
    return None


def _as_nonneg_float(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
        return float(value)
    return None


def _as_str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _map_trajectory_status(stop_reason: str | None, ok: bool) -> str:
    if stop_reason == "completed" and ok:
        return "completed"
    if stop_reason == "max_turns":
        return "max_steps"
    if stop_reason == "aborted":
        return "cancelled"
    if stop_reason == "running":
        return "running"
    return "failed"


def _map_final_step_stop_reason(stop_reason: str | None, ok: bool) -> str:
    if stop_reason == "completed" and ok:
        return "completed"
    if stop_reason == "aborted":
        return "cancelled"
    if stop_reason == "max_turns":
        return "completed"
    return "errored"


def _build_canonical_action(tc: dict[str, Any]) -> CanonicalAction:
    """Build a strict ATIF v2.0 CanonicalAction overlay for Tau tools."""
    name = str(tc.get("name") or "")
    args = _as_dict(tc.get("input"))
    details = _as_dict(tc.get("details"))

    if name == "bash":
        command = _as_str(args.get("command")) or ""
        exit_code = details.get("exitCode")
        exit_code_int = exit_code if type(exit_code) is int else None
        timeout_ms = _as_nonneg_float(args.get("timeoutMs"))
        return CanonicalAction(
            type="shell_command",
            shell_command=CanonicalShellCommand(
                command=command,
                exit_code=exit_code_int,
                timeout_sec=(timeout_ms / 1000.0) if timeout_ms is not None else None,
            ),
        )

    if name == "read":
        path = _as_str(args.get("path")) or _as_str(args.get("file_path")) or ""
        offset = _as_nonneg_int(args.get("offset"))
        limit = _as_nonneg_int(args.get("limit"))
        line_start = offset if offset and offset >= 1 else None
        line_end = (
            (line_start + limit - 1)
            if (line_start is not None and limit is not None and limit >= 1)
            else None
        )
        return CanonicalAction(
            type="file_read",
            file_read=CanonicalFileRead(
                scope="workspace",
                path=path,
                line_start=line_start,
                line_end=line_end,
            ),
        )

    if name in ("write", "edit"):
        path = _as_str(args.get("path")) or _as_str(args.get("file_path")) or ""
        return CanonicalAction(
            type="file_write",
            file_write=CanonicalFileWrite(
                scope="workspace",
                path=path,
                operation="create" if name == "write" else "edit",
            ),
        )

    if name == "grep":
        query = _as_str(args.get("pattern")) or _as_str(args.get("query")) or ""
        directory = _as_str(args.get("path"))
        return CanonicalAction(
            type="file_search",
            file_search=CanonicalFileSearch(
                scope="workspace",
                query=query,
                directory=directory,
            ),
        )

    if name == "glob":
        directory = _as_str(args.get("path")) or "."
        pattern = _as_str(args.get("pattern"))
        return CanonicalAction(
            type="file_list",
            file_list=CanonicalFileList(
                scope="workspace",
                directory=directory,
                glob_pattern=pattern,
                recurse=True,
            ),
        )

    if name == "web_search":
        query = _as_str(args.get("query")) or ""
        return CanonicalAction(
            type="search",
            search=CanonicalSearch(query=query, source="web"),
        )

    if name == "web_fetch":
        url = _as_str(args.get("url")) or ""
        return CanonicalAction(
            type="web_fetch",
            web_fetch=CanonicalWebFetch(method="GET", url=url),
        )

    if name == "load_skill":
        skill_name = _as_str(args.get("name")) or _as_str(args.get("skill")) or ""
        return CanonicalAction(
            type="skill_activate",
            skill_activate=CanonicalSkillActivate(skill_name=skill_name),
        )

    if name == "delegate_explore":
        prompt = _as_str(args.get("task")) or _as_str(args.get("prompt"))
        return CanonicalAction(
            type="subagent",
            subagent=CanonicalSubagent(agent_name="explore", prompt=prompt),
        )

    if name == "ask_user":
        question = _as_str(args.get("question")) or ""
        return CanonicalAction(
            type="elicitation",
            elicitation=CanonicalElicitation(question=question),
        )

    return CanonicalAction(
        type="extension",
        extension=CanonicalExtension(
            namespace=TAU_EXT_NAMESPACE,
            data={"tool": name, "arguments": args},
        ),
    )


def _infer_executor(tool_name: str) -> str:
    if tool_name in _ENV_EXECUTOR_TOOLS:
        return "environment"
    if tool_name in _EXTERNAL_EXECUTOR_TOOLS:
        return "external"
    return "client"


def _build_compaction_info(turn_decisions: list[dict[str, Any]]) -> CompactionInfo | None:
    """Summarize per-turn compaction or pruning HarnessDecisions into ATIF v2 CompactionInfo."""
    compacts = [d for d in turn_decisions if d.get("kind") == "compact"]
    if compacts:
        last = compacts[-1]
        outcome = str(last.get("outcome") or "applied")
        reason = _as_str(last.get("reason"))
        return CompactionInfo(
            trigger="limit",
            boundary="replace",
            summary=f"tau compaction ({outcome})" + (f": {reason}" if reason else ""),
            extensions={TAU_EXT_NAMESPACE: {"decisions": compacts}},
        )

    prunes = [d for d in turn_decisions if d.get("kind") == "prune"]
    if prunes:
        last = prunes[-1]
        saved = _as_nonneg_int(last.get("activeSavedTokens"))
        pruned_count = _as_nonneg_int(last.get("prunedThisPass"))
        return CompactionInfo(
            trigger="pruning",
            boundary="truncate",
            summary=f"tau tool-result prune (blocks={pruned_count or 0}, saved_tokens={saved or 0})",
            extensions={TAU_EXT_NAMESPACE: {"decisions": prunes}},
        )

    return None


def convert_tau_trace_to_atif_v2(
    trace: dict[str, Any],
    *,
    model_name: str | None = None,
) -> AtifTrajectoriesDocument:
    """Convert a Tau ``PipeTraceArtifact`` dictionary to a native ATIF v2.0 document."""
    session_id = _as_str(trace.get("sessionId")) or "tau_session"
    trajectory_id = f"{session_id}_main"

    agent_block = _as_dict(trace.get("agent"))
    agent_version = _as_str(agent_block.get("version")) or "unknown"
    resolved_model = _as_str(model_name) or _as_str(trace.get("model")) or "unknown"
    provider_label = _as_str(trace.get("provider"))
    cwd = _as_str(trace.get("cwd"))
    env_profile = _as_str(trace.get("environmentProfile")) or "container"
    mode = _as_str(trace.get("mode")) or "code"
    prompt = trace.get("prompt") if isinstance(trace.get("prompt"), str) else ""
    ok = bool(trace.get("ok"))
    stop_reason = _as_str(trace.get("stopReason"))
    exit_code = trace.get("exitCode") if type(trace.get("exitCode")) is int else None
    duration_ms = _as_nonneg_float(trace.get("durationMs"))

    turns = [t for t in (trace.get("turns") or []) if isinstance(t, dict)]
    decisions = [d for d in (trace.get("decisions") or []) if isinstance(d, dict)]
    denied_approvals = [
        d for d in (trace.get("deniedApprovals") or []) if isinstance(d, dict)
    ]

    decisions_by_turn: dict[str, list[dict[str, Any]]] = {}
    for dec in decisions:
        tid = _as_str(dec.get("turnId"))
        if tid:
            decisions_by_turn.setdefault(tid, []).append(dec)

    first_turn_start = _ms_to_rfc3339(turns[0].get("startedAt")) if turns else None
    last_turn_end = _ms_to_rfc3339(turns[-1].get("finishedAt")) if turns else None
    traj_start = first_turn_start or _now_rfc3339()
    traj_end = last_turn_end or traj_start

    steps: list[Step] = []
    next_step_id = 1

    # Step 1: initial user prompt
    steps.append(
        Step(
            step_id=next_step_id,
            source="user",
            start_time=traj_start,
            end_time=traj_start,
            content=[ContentPart(type="text", text=prompt)],
        )
    )
    next_step_id += 1

    sum_input = 0
    sum_output = 0
    sum_cache_read = 0
    sum_cache_write = 0
    saw_cache_read = False
    saw_cache_write = False

    for idx, turn in enumerate(turns):
        turn_id = _as_str(turn.get("turnId")) or f"turn-{idx + 1}"
        turn_start = _ms_to_rfc3339(turn.get("startedAt"))
        turn_end = _ms_to_rfc3339(turn.get("finishedAt"))
        turn_model = _as_str(turn.get("model")) or resolved_model

        content_parts: list[ContentPart] = []
        thinking = turn.get("thinking")
        if isinstance(thinking, str) and thinking:
            content_parts.append(
                ContentPart(
                    type="reasoning",
                    reasoning=ReasoningContent(text=thinking),
                )
            )
        text = turn.get("text")
        if isinstance(text, str) and text:
            content_parts.append(ContentPart(type="text", text=text))

        raw_tool_calls = [
            tc for tc in (turn.get("toolCalls") or []) if isinstance(tc, dict)
        ]
        actions: list[Action] = []
        for tc_idx, tc in enumerate(raw_tool_calls):
            tc_id = _as_str(tc.get("toolUseId")) or f"{turn_id}_tc_{tc_idx + 1}"
            tc_name = _as_str(tc.get("name")) or "unknown"
            tc_input = _as_dict(tc.get("input"))
            tc_is_error = bool(tc.get("isError"))
            tc_error_code = _as_str(tc.get("errorCode"))
            tc_duration = _as_nonneg_float(tc.get("durationMs"))
            tc_output = tc.get("output")
            if not isinstance(tc_output, str):
                tc_output = tc.get("outputPreview") if isinstance(tc.get("outputPreview"), str) else ""
            tc_details = _as_dict(tc.get("details"))

            action_error: ErrorInfo | None = None
            if tc_is_error:
                err_code = tc_error_code
                if err_code is None and tc_details.get("timedOut"):
                    err_code = "timeout"
                elif err_code is None and type(tc_details.get("exitCode")) is int and tc_details["exitCode"] != 0:
                    err_code = f"exit_code_{tc_details['exitCode']}"
                action_error = ErrorInfo(
                    code=err_code or "tool_error",
                    message=(tc_output[:400] if tc_output else f"{tc_name} failed"),
                )

            action_ext: dict[str, dict[str, Any]] | None = None
            if tc_details:
                action_ext = {TAU_EXT_NAMESPACE: {"details": tc_details}}

            actions.append(
                Action(
                    action_id=tc_id,
                    type="tool",
                    executor=_infer_executor(tc_name),
                    name=tc_name,
                    arguments=tc_input,
                    errored=tc_is_error,
                    error=action_error,
                    output=[ContentPart(type="text", text=tc_output)],
                    canonical=_build_canonical_action(tc),
                    metrics=(
                        StepMetrics(duration_ms=tc_duration)
                        if tc_duration is not None
                        else None
                    ),
                    extensions=action_ext,
                )
            )

        usage = _as_dict(turn.get("usage"))
        in_tok = _as_nonneg_int(usage.get("inputTokens"))
        out_tok = _as_nonneg_int(usage.get("outputTokens"))
        cache_read = _as_nonneg_int(usage.get("cacheReadTokens"))
        cache_write = _as_nonneg_int(usage.get("cacheWriteTokens"))
        ttft_ms = _as_nonneg_float(turn.get("ttftMs"))
        total_ms = _as_nonneg_float(turn.get("totalMs"))

        if in_tok is not None:
            sum_input += in_tok
        if out_tok is not None:
            sum_output += out_tok
        if cache_read is not None:
            sum_cache_read += cache_read
            saw_cache_read = True
        if cache_write is not None:
            sum_cache_write += cache_write
            saw_cache_write = True

        step_metrics: StepMetrics | None = None
        if any(
            v is not None
            for v in (in_tok, out_tok, cache_read, cache_write, ttft_ms, total_ms)
        ):
            step_metrics = StepMetrics(
                input_tokens=in_tok,
                output_tokens=out_tok,
                cache_read_tokens=cache_read,
                cache_write_tokens=cache_write,
                time_to_first_token_ms=ttft_ms,
                duration_ms=total_ms,
            )

        turn_decisions = decisions_by_turn.get(turn_id, [])
        compaction = _build_compaction_info(turn_decisions)
        step_ext: dict[str, dict[str, Any]] | None = None
        turn_ext_data: dict[str, Any] = {"turn_id": turn_id}
        if turn_decisions:
            turn_ext_data["decisions"] = turn_decisions
        if turn.get("cacheHitRate") is not None and isinstance(turn.get("cacheHitRate"), (int, float)):
            turn_ext_data["cache_hit_rate"] = float(turn["cacheHitRate"])
        step_ext = {TAU_EXT_NAMESPACE: turn_ext_data}

        is_last = idx == len(turns) - 1
        step_stop_reason = (
            "tools" if actions else (_map_final_step_stop_reason(stop_reason, ok) if is_last else "completed")
        )

        step_error: ErrorInfo | None = None
        if is_last and not ok and (trace.get("error") or stop_reason in ("error", "doom_loop")):
            step_error = ErrorInfo(
                code=_as_str(trace.get("errorCode")) or stop_reason or "error",
                message=_as_str(trace.get("error")) or f"Run ended with stopReason={stop_reason}",
            )

        steps.append(
            Step(
                step_id=next_step_id,
                source="agent",
                agent_name="tau",
                start_time=turn_start,
                end_time=turn_end,
                model=ModelMetadata(name=turn_model, provider=provider_label),
                compaction=compaction,
                content=content_parts,
                actions=actions,
                error=step_error,
                stop_reason=step_stop_reason,
                metrics=step_metrics,
                extensions=step_ext,
            )
        )
        next_step_id += 1

    # Fall back to aggregate usage if no per-turn usage was recorded
    agg_usage = _as_dict(trace.get("usage"))
    if not turns:
        sum_input = _as_nonneg_int(agg_usage.get("inputTokens")) or 0
        sum_output = _as_nonneg_int(agg_usage.get("outputTokens")) or 0
        agg_cache = _as_nonneg_int(agg_usage.get("cacheReadTokens"))
        if agg_cache is not None:
            sum_cache_read = agg_cache
            saw_cache_read = True

    final_metrics = FinalMetrics(
        total_input_tokens=sum_input,
        total_output_tokens=sum_output,
        total_cache_read_tokens=sum_cache_read if saw_cache_read else 0,
        total_cache_write_tokens=sum_cache_write if saw_cache_write else None,
        total_steps=len(steps),
        total_llm_calls=len(turns),
        total_duration_ms=duration_ms,
    )

    traj_status = _map_trajectory_status(stop_reason, ok)
    traj_error: ErrorInfo | None = None
    if not ok:
        traj_error = ErrorInfo(
            code=_as_str(trace.get("errorCode")) or stop_reason or "error",
            message=_as_str(trace.get("error")) or f"Tau run finished with stopReason={stop_reason}",
        )

    traj_ext: dict[str, Any] = {
        "schema_version": trace.get("schemaVersion", 1),
        "mode": mode,
        "environment_profile": env_profile,
        "stop_reason": stop_reason,
        "exit_code": exit_code,
        "observer_error_count": _as_nonneg_int(trace.get("observerErrorCount")) or 0,
    }
    if decisions:
        traj_ext["decisions"] = decisions
    if denied_approvals:
        traj_ext["denied_approvals"] = denied_approvals

    trajectory = Trajectory(
        status=traj_status,
        error=traj_error,
        start_time=traj_start,
        end_time=traj_end,
        agent=AgentMetadata(
            name="tau",
            version=agent_version,
            model=ModelMetadata(name=resolved_model, provider=provider_label),
        ),
        environments=(
            [
                EnvironmentDefinition(
                    name="harbor-container",
                    cwd=cwd,
                    sandbox=SandboxConfig(
                        type="docker",
                        approval_mode=env_profile,
                    ),
                )
            ]
            if cwd
            else []
        ),
        step_count=len(steps),
        first_step_id=1,
        final_metrics=final_metrics,
        extensions={TAU_EXT_NAMESPACE: traj_ext},
    )

    session_record = SessionRecord(
        session_id=session_id,
        session=Session(
            start_time=traj_start,
            end_time=traj_end,
            final_metrics=final_metrics,
        ),
    )

    return AtifTrajectoriesDocument(
        meta=DocumentMeta(
            schema_version="ATIF-v2.0",
            document_type="trajectories",
            create_time=_now_rfc3339(),
            extensions={
                TAU_EXT_NAMESPACE: {
                    "native_exporter": "harbor-agent-tau",
                    "source_schema_version": trace.get("schemaVersion", 1),
                }
            },
        ),
        sessions=[session_record],
        trajectories=[
            TrajectoryWithSteps(
                session_id=session_id,
                trajectory_id=trajectory_id,
                trajectory=trajectory,
                steps=steps,
            )
        ],
    )


def convert_tau_trace_to_atif_v1(
    trace: dict[str, Any],
    *,
    model_name: str | None = None,
) -> V1Trajectory:
    """Build an ATIF v1.7 compatibility Trajectory for Harbor Viewer and model_usage rollups."""
    session_id = _as_str(trace.get("sessionId")) or "tau_session"
    agent_block = _as_dict(trace.get("agent"))
    agent_version = _as_str(agent_block.get("version")) or "unknown"
    resolved_model = _as_str(model_name) or _as_str(trace.get("model")) or "unknown"
    prompt = trace.get("prompt") if isinstance(trace.get("prompt"), str) else ""
    turns = [t for t in (trace.get("turns") or []) if isinstance(t, dict)]

    v1_steps: list[V1Step] = [
        V1Step(
            step_id=1,
            source="user",
            message=prompt,
            timestamp=_ms_to_rfc3339(turns[0].get("startedAt")) if turns else _now_rfc3339(),
        )
    ]

    total_in = 0
    total_out = 0
    total_cached = 0

    for idx, turn in enumerate(turns):
        turn_model = _as_str(turn.get("model")) or resolved_model
        raw_tcs = [tc for tc in (turn.get("toolCalls") or []) if isinstance(tc, dict)]
        v1_calls: list[V1ToolCall] = []
        v1_obs: list[V1ObservationResult] = []
        for tc_idx, tc in enumerate(raw_tcs):
            tc_id = _as_str(tc.get("toolUseId")) or f"turn-{idx + 1}-tc-{tc_idx + 1}"
            tc_name = _as_str(tc.get("name")) or "unknown"
            tc_input = _as_dict(tc.get("input"))
            tc_output = tc.get("output")
            if not isinstance(tc_output, str):
                tc_output = (
                    tc.get("outputPreview")
                    if isinstance(tc.get("outputPreview"), str)
                    else json.dumps(tc_output) if tc_output is not None else ""
                )
            v1_calls.append(
                V1ToolCall(
                    tool_call_id=tc_id,
                    function_name=tc_name,
                    arguments=tc_input,
                )
            )
            extra = {"is_error": True} if tc.get("isError") else None
            v1_obs.append(
                V1ObservationResult(
                    source_call_id=tc_id,
                    content=tc_output,
                    extra=extra,
                )
            )

        usage = _as_dict(turn.get("usage"))
        in_tok = _as_nonneg_int(usage.get("inputTokens"))
        out_tok = _as_nonneg_int(usage.get("outputTokens"))
        cache_tok = _as_nonneg_int(usage.get("cacheReadTokens"))
        if in_tok is not None:
            total_in += in_tok
        if out_tok is not None:
            total_out += out_tok
        if cache_tok is not None:
            total_cached += cache_tok

        v1_metrics = (
            V1Metrics(
                prompt_tokens=in_tok,
                completion_tokens=out_tok,
                cached_tokens=cache_tok,
            )
            if any(v is not None for v in (in_tok, out_tok, cache_tok))
            else None
        )

        v1_steps.append(
            V1Step(
                step_id=len(v1_steps) + 1,
                source="agent",
                message=turn.get("text") if isinstance(turn.get("text"), str) else "",
                reasoning_content=(
                    turn.get("thinking")
                    if isinstance(turn.get("thinking"), str) and turn.get("thinking")
                    else None
                ),
                timestamp=_ms_to_rfc3339(turn.get("startedAt")),
                model_name=turn_model,
                tool_calls=v1_calls or None,
                observation=V1Observation(results=v1_obs) if v1_obs else None,
                metrics=v1_metrics,
            )
        )

    return V1Trajectory(
        schema_version="ATIF-v1.7",
        session_id=session_id,
        agent=V1Agent(
            name="tau",
            version=agent_version,
            model_name=resolved_model,
        ),
        steps=v1_steps,
        final_metrics=V1FinalMetrics(
            total_steps=len(v1_steps),
            total_prompt_tokens=total_in,
            total_completion_tokens=total_out,
            total_cached_tokens=total_cached,
        ),
    )
