"""Unit tests for harbor-agent-tau (native ATIF v2.0 validation + Harbor agent integration)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import atif
from harbor.models.agent.context import AgentContext

from harbor_agent_tau.agent import TauHarborAgent, TauHarborOptions
from harbor_agent_tau.atif_v2 import (
    TAU_EXT_NAMESPACE,
    convert_tau_trace_to_atif_v1,
    convert_tau_trace_to_atif_v2,
)


def _sample_trace(
    *,
    ok: bool = True,
    stop_reason: str = "completed",
    error: str | None = None,
    error_code: str | None = None,
) -> dict:
    return {
        "schemaVersion": 1,
        "sessionId": "pipe_abc123def456",
        "agent": {"name": "tau", "version": "0.3.0"},
        "cwd": "/app",
        "mode": "code",
        "environmentProfile": "container",
        "model": "deepseek-v4.1-flash:1214",
        "provider": "openai",
        "prompt": "Fix the bug in app.py and verify with pytest.",
        "ok": ok,
        "exitCode": 0 if ok else 1,
        "stopReason": stop_reason,
        "durationMs": 4820,
        "usage": {
            "inputTokens": 6200,
            "outputTokens": 450,
            "cacheReadTokens": 3840,
        },
        "turns": [
            {
                "turnIndex": 0,
                "turnId": "turn-1",
                "startedAt": 1766200000000,
                "finishedAt": 1766200002100,
                "ttftMs": 420,
                "totalMs": 2100,
                "model": "deepseek-v4.1-flash:1214",
                "thinking": "Let me inspect app.py and run pytest first.",
                "text": "Reading app.py and running tests.",
                "toolCalls": [
                    {
                        "toolUseId": "call_read_1",
                        "name": "read",
                        "input": {"path": "app.py", "offset": 1, "limit": 50},
                        "isError": False,
                        "durationMs": 12,
                        "outputPreview": "def add(a, b): return a - b",
                        "output": "def add(a, b): return a - b\n",
                    },
                    {
                        "toolUseId": "call_bash_1",
                        "name": "bash",
                        "input": {"command": "pytest -q", "timeoutMs": 30000},
                        "isError": True,
                        "durationMs": 680,
                        "outputPreview": "[Exit code: 1]\n1 failed",
                        "output": "[Exit code: 1]\nFAILED test_app.py::test_add\n",
                        "details": {
                            "executor": "local",
                            "exitCode": 1,
                            "timedOut": False,
                            "truncated": False,
                        },
                    },
                    {
                        "toolUseId": "call_glob_1",
                        "name": "glob",
                        "input": {"pattern": "*.py"},
                        "isError": False,
                        "durationMs": 5,
                        "outputPreview": "app.py\ntest_app.py",
                        "output": "app.py\ntest_app.py",
                    },
                    {
                        "toolUseId": "call_grep_1",
                        "name": "grep",
                        "input": {"pattern": "def add", "path": "."},
                        "isError": False,
                        "durationMs": 6,
                        "outputPreview": "app.py:1:def add(a, b):",
                        "output": "app.py:1:def add(a, b):",
                    },
                ],
                "usage": {
                    "inputTokens": 2000,
                    "outputTokens": 200,
                    "cacheReadTokens": 0,
                    "cacheWriteTokens": 1920,
                },
                "cacheHitRate": 0.0,
            },
            {
                "turnIndex": 1,
                "turnId": "turn-2",
                "startedAt": 1766200002200,
                "finishedAt": 1766200004820,
                "ttftMs": 310,
                "totalMs": 2620,
                "model": "deepseek-v4.1-flash:1214",
                "thinking": "Fixing subtraction to addition.",
                "text": "Fixed app.py and confirmed pytest passes.",
                "toolCalls": [
                    {
                        "toolUseId": "call_edit_1",
                        "name": "edit",
                        "input": {
                            "path": "app.py",
                            "oldText": "return a - b",
                            "newText": "return a + b",
                        },
                        "isError": False,
                        "durationMs": 10,
                        "outputPreview": "Edited app.py",
                        "output": "Edited app.py",
                    },
                    {
                        "toolUseId": "call_bash_2",
                        "name": "bash",
                        "input": {"command": "pytest -q"},
                        "isError": False,
                        "durationMs": 520,
                        "outputPreview": "1 passed",
                        "output": "1 passed in 0.02s\n",
                        "details": {
                            "executor": "local",
                            "exitCode": 0,
                            "timedOut": False,
                            "truncated": False,
                        },
                    },
                ],
                "usage": {
                    "inputTokens": 4200,
                    "outputTokens": 250,
                    "cacheReadTokens": 3840,
                },
                "cacheHitRate": 3840 / 4200,
            },
        ],
        "decisions": [
            {
                "v": 1,
                "runId": "run-1",
                "turnId": "turn-2",
                "seq": 1,
                "kind": "prune",
                "prunedThisPass": 1,
                "totalPrunedBlocks": 1,
                "activeSavedTokens": 512,
            }
        ],
        "observerErrorCount": 0,
        "deniedApprovals": [],
        **({"error": error} if error is not None else {}),
        **({"errorCode": error_code} if error_code is not None else {}),
    }


class TestAtifV2Conversion(unittest.TestCase):
    def test_native_atif_v2_passes_strict_validation(self) -> None:
        trace = _sample_trace()
        doc = convert_tau_trace_to_atif_v2(
            trace, model_name="ollama/deepseek-v4.1-flash:1214"
        )
        wire_bytes = atif.dumps(doc)

        # Wire-level strict validation must emit zero findings (0 errors, 0 warnings).
        findings = atif.validate(wire_bytes)
        self.assertEqual(
            findings,
            [],
            f"Expected zero ATIF v2 validation findings, got: {findings}",
        )

        # Round-trip load via atif.loads()
        loaded = atif.loads(wire_bytes)
        self.assertEqual(loaded.meta.schema_version, "ATIF-v2.0")
        self.assertEqual(loaded.meta.document_type, "trajectories")
        self.assertEqual(len(loaded.trajectories), 1)

        tws = loaded.trajectories[0]
        traj = tws.trajectory
        self.assertEqual(traj.status, "completed")
        self.assertEqual(traj.agent.name, "tau")
        self.assertEqual(traj.agent.version, "0.3.0")
        self.assertEqual(traj.agent.model.name, "ollama/deepseek-v4.1-flash:1214")
        self.assertEqual(traj.final_metrics.total_input_tokens, 6200)
        self.assertEqual(traj.final_metrics.total_output_tokens, 450)
        self.assertEqual(traj.final_metrics.total_cache_read_tokens, 3840)
        self.assertEqual(traj.final_metrics.total_cache_write_tokens, 1920)
        self.assertEqual(traj.final_metrics.total_llm_calls, 2)
        self.assertEqual(traj.final_metrics.total_steps, 3)

        # Step 1 = user, Step 2 = agent turn-1, Step 3 = agent turn-2
        self.assertEqual(len(tws.steps), 3)
        self.assertEqual(tws.steps[0].source, "user")
        step2 = tws.steps[1]
        self.assertEqual(step2.metrics.time_to_first_token_ms, 420.0)
        self.assertEqual(step2.metrics.duration_ms, 2100.0)
        self.assertEqual(step2.metrics.cache_write_tokens, 1920)
        self.assertEqual(len(step2.actions), 4)

        read_act, bash_err_act, glob_act, grep_act = step2.actions
        self.assertEqual(read_act.canonical.type, "file_read")
        self.assertEqual(read_act.canonical.file_read.path, "app.py")
        self.assertEqual(read_act.canonical.file_read.line_start, 1)
        self.assertEqual(read_act.canonical.file_read.line_end, 50)

        self.assertEqual(bash_err_act.canonical.type, "shell_command")
        self.assertEqual(bash_err_act.canonical.shell_command.exit_code, 1)
        self.assertEqual(bash_err_act.canonical.shell_command.timeout_sec, 30.0)
        self.assertTrue(bash_err_act.errored)
        self.assertEqual(bash_err_act.error.code, "exit_code_1")

        self.assertEqual(glob_act.canonical.type, "file_list")
        self.assertEqual(glob_act.canonical.file_list.directory, ".")
        self.assertEqual(grep_act.canonical.type, "file_search")
        self.assertEqual(grep_act.canonical.file_search.query, "def add")

        step3 = tws.steps[2]
        self.assertIsNotNone(step3.compaction)
        self.assertEqual(step3.compaction.trigger, "pruning")
        self.assertEqual(step3.metrics.cache_read_tokens, 3840)
        self.assertIn(TAU_EXT_NAMESPACE, step3.extensions)

    def test_max_turns_and_doom_loop_statuses_validate(self) -> None:
        for stop_reason, expected_status in (
            ("max_turns", "max_steps"),
            ("doom_loop", "failed"),
            ("aborted", "cancelled"),
            ("running", "running"),
        ):
            with self.subTest(stop_reason=stop_reason):
                trace = _sample_trace(ok=False, stop_reason=stop_reason)
                doc = convert_tau_trace_to_atif_v2(trace)
                wire_bytes = atif.dumps(doc)
                self.assertEqual(atif.validate(wire_bytes), [])
                self.assertEqual(doc.trajectories[0].trajectory.status, expected_status)

    def test_all_canonical_tools_and_compaction_validate(self) -> None:
        trace = _sample_trace(ok=False, stop_reason="error", error="boom", error_code="LLM_SERVER")
        trace["turns"][1]["toolCalls"].extend(
            [
                {
                    "toolUseId": "call_write_1",
                    "name": "write",
                    "input": {"path": "out.txt", "content": "hi"},
                    "isError": False,
                    "durationMs": 4,
                    "output": "Wrote out.txt",
                },
                {
                    "toolUseId": "call_ws_1",
                    "name": "web_search",
                    "input": {"query": "harbor atif v2"},
                    "isError": False,
                    "durationMs": 200,
                    "output": "result",
                },
                {
                    "toolUseId": "call_wf_1",
                    "name": "web_fetch",
                    "input": {"url": "https://example.com"},
                    "isError": False,
                    "durationMs": 150,
                    "output": "html",
                },
                {
                    "toolUseId": "call_skill_1",
                    "name": "load_skill",
                    "input": {"name": "debug"},
                    "isError": False,
                    "durationMs": 2,
                    "output": "loaded",
                },
                {
                    "toolUseId": "call_sub_1",
                    "name": "delegate_explore",
                    "input": {"task": "inspect src/"},
                    "isError": False,
                    "durationMs": 1000,
                    "output": "summary",
                },
                {
                    "toolUseId": "call_todo_1",
                    "name": "todo_write",
                    "input": {"todos": [{"id": "1", "content": "fix", "status": "done"}]},
                    "isError": False,
                    "durationMs": 1,
                    "output": "ok",
                },
            ]
        )
        trace["decisions"].append(
            {
                "v": 1,
                "runId": "run-1",
                "turnId": "turn-1",
                "seq": 2,
                "kind": "compact",
                "outcome": "applied",
                "reason": "context_limit",
            }
        )
        doc = convert_tau_trace_to_atif_v2(trace)
        wire_bytes = atif.dumps(doc)
        self.assertEqual(atif.validate(wire_bytes), [])
        self.assertEqual(doc.trajectories[0].trajectory.status, "failed")
        self.assertEqual(doc.trajectories[0].trajectory.error.code, "LLM_SERVER")
        self.assertEqual(doc.trajectories[0].steps[1].compaction.trigger, "limit")

    def test_v1_compatibility_conversion(self) -> None:
        v1 = convert_tau_trace_to_atif_v1(
            _sample_trace(), model_name="ollama/deepseek-v4.1-flash:1214"
        )
        self.assertEqual(v1.schema_version, "ATIF-v1.7")
        self.assertEqual(v1.final_metrics.total_prompt_tokens, 6200)
        self.assertEqual(v1.final_metrics.total_completion_tokens, 450)
        self.assertEqual(v1.final_metrics.total_cached_tokens, 3840)


class TestTauHarborAgent(unittest.TestCase):
    def test_populate_context_writes_native_v2_and_v1(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp)
            (logs_dir / "tau-trace.json").write_text(
                json.dumps(_sample_trace()), encoding="utf-8"
            )
            agent = TauHarborAgent(
                logs_dir=logs_dir,
                model_name="ollama/deepseek-v4.1-flash:1214",
            )
            ctx = AgentContext()
            agent.populate_context_post_run(ctx)

            v2_path = logs_dir / "trajectory.atif.jsonl"
            v1_path = logs_dir / "trajectory.json"
            self.assertTrue(v2_path.is_file())
            self.assertTrue(v1_path.is_file())
            self.assertEqual(atif.validate(v2_path.read_bytes()), [])
            loaded_from_disk = atif.load(v2_path)
            self.assertEqual(loaded_from_disk.meta.schema_version, "ATIF-v2.0")
            self.assertEqual(ctx.n_input_tokens, 6200)
            self.assertEqual(ctx.n_output_tokens, 450)
            self.assertEqual(ctx.n_cache_tokens, 3840)

    def test_default_options_and_bundle_resolution(self) -> None:
        opts = TauHarborOptions()
        self.assertEqual(opts.max_turns, 80)
        with tempfile.TemporaryDirectory() as tmp:
            agent = TauHarborAgent(
                logs_dir=Path(tmp),
                model_name="ollama/deepseek-v4.1-flash:1214",
            )
            bundle = agent._resolve_bundle_dir()
            self.assertTrue((bundle / "tau.mjs").is_file())
            self.assertTrue((bundle / "tree-sitter-bash.wasm").is_file())
            self.assertTrue((bundle / "web-tree-sitter.wasm").is_file())


if __name__ == "__main__":
    unittest.main()
