"""Harbor BaseInstalledAgent adapter for Tau (τ = 2π).

Uploads the prebuilt single-file ``packages/cli/dist-bin/tau.mjs`` bundle (along with
its sibling tree-sitter WASM grammars) directly into ``/installed-agent/tau/``, avoiding
``npm install`` inside every trial container, runs ``tau -p --container --yes --trace-out``
with isolated ``TAU_STATE_DIR``, and writes native ATIF v2.0 (``trajectory.atif.jsonl``)
plus ATIF v1.7 (``trajectory.json``) after the run.
"""

from __future__ import annotations

import json
import shlex
import uuid
from collections.abc import Mapping
from contextlib import suppress
from pathlib import Path, PurePosixPath
from typing import Any, ClassVar, Literal, override

import atif
from pydantic import Field

from harbor.agents.agent_auth_resolution import (
    ModelConnectionSpec,
    ProviderAccess,
    ResolvedModelConnection,
    require_model_api_key,
)
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import (
    AgentAuthenticationError,
    ApiInternalServerError,
    ApiRateLimitError,
    BaseInstalledAgent,
    ContextWindowExceededError,
    ErrorPattern,
    NetworkConnectionError,
    with_prompt_template,
)
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat
from harbor.models.trajectories import Trajectory as V1Trajectory
from harbor.utils.atif_conversion import ATIF_V2_TRAJECTORY_FILENAME, replace_file
from harbor.utils.trajectory_utils import format_trajectory_json

from harbor_agent_tau.atif_v2 import (
    convert_tau_trace_to_atif_v1,
    convert_tau_trace_to_atif_v2,
)

_DEFAULT_NODE_VERSION = "24.15.0"
_MIN_NODE_MAJOR = 22
_NODE_INSTALL_PREFIX = "/installed-agent/node"
_TAU_INSTALL_DIR = "/installed-agent/tau"
_TAU_BIN_PATH = "/installed-agent/bin/tau"
_TRACE_FILENAME = "tau-trace.json"
_STDOUT_FILENAME = "tau-stdout.json"
_STDERR_FILENAME = "tau-stderr.log"

_REQUIRED_BUNDLE_FILES = (
    "tau.mjs",
    "web-tree-sitter.wasm",
    "tree-sitter-bash.wasm",
)
_OPTIONAL_BUNDLE_FILES = ("jiti-babel.cjs",)


def _default_bundle_dir() -> Path:
    # integrations/harbor-agent-tau/harbor_agent_tau/agent.py -> repo root -> packages/cli/dist-bin
    return Path(__file__).resolve().parents[3] / "packages" / "cli" / "dist-bin"


class TauHarborOptions(InstalledAgentOptions):
    max_turns: int = Field(
        default=80,
        ge=1,
        le=500,
        description="Maximum agent loop turns passed via --max-turns.",
    )
    reasoning_effort: Literal["low", "medium", "high"] | None = Field(
        default=None,
        description="Optional reasoning effort passed via TAU_REASONING_EFFORT.",
    )
    context_window: int | None = Field(
        default=None,
        ge=4096,
        description="Optional context window override passed via TAU_CONTEXT_WINDOW.",
    )
    bundle_dir: str | None = Field(
        default=None,
        description="Path to built Tau CLI dist-bin directory containing tau.mjs and WASM files.",
    )
    node_version: str = Field(
        default=_DEFAULT_NODE_VERSION,
        description="Node.js version to download when container lacks Node >= 22.",
    )


class TauHarborAgent(BaseInstalledAgent):
    """Run Tau headlessly inside a Harbor container and emit native ATIF v2.0 trajectories."""

    capabilities = AgentCapabilities(base_url=True, atif=True)
    options_model: ClassVar[type[InstalledAgentOptions] | None] = TauHarborOptions
    options: TauHarborOptions

    MODEL_CONNECTION: ClassVar[ModelConnectionSpec | None] = ModelConnectionSpec(
        default_provider="openai",
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["TAU_API_KEY", "OLLAMA_API_KEY", "OPENAI_API_KEY"]
        ),
        inject_default_base_url=True,
        api_key_destination_names={"default": "TAU_API_KEY"},
        base_url_destination_names={"default": "TAU_BASE_URL"},
        supported_api_formats=[ModelApiFormat.OPENAI_CHAT_COMPLETIONS],
        default_api_format_by_provider={
            "default": ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
        },
    )

    ERROR_PATTERNS: ClassVar[list[ErrorPattern]] = [
        ErrorPattern(r"LLM error · auth\b", AgentAuthenticationError),
        ErrorPattern(r"LLM error · rate_limit\b", ApiRateLimitError),
        ErrorPattern(r"LLM error · context_length\b", ContextWindowExceededError),
        ErrorPattern(r"LLM error · server\b", ApiInternalServerError),
        ErrorPattern(r"LLM error · (?:network|timeout)\b", NetworkConnectionError),
        *BaseInstalledAgent.ERROR_PATTERNS,
    ]

    @staticmethod
    @override
    def name() -> str:
        return "tau"

    @classmethod
    @override
    def check_model_credentials(
        cls,
        connection: ResolvedModelConnection,
        *,
        kwargs: dict[str, Any],
        env: Mapping[str, str],
        explicit_env: Mapping[str, str] | None = None,
    ) -> None:
        del kwargs, env, explicit_env
        require_model_api_key(connection, agent_name=cls.name())
        if not connection.execution_base_url:
            raise ValueError("tau: no model endpoint resolved; pass --base-url")

    @override
    def get_version_command(self) -> str | None:
        return f"{_TAU_BIN_PATH} --version"

    @override
    def parse_version(self, stdout: str) -> str:
        lines = [line.strip() for line in stdout.splitlines() if line.strip()]
        return lines[-1] if lines else stdout.strip()

    def _resolve_bundle_dir(self) -> Path:
        candidate = (
            Path(self.options.bundle_dir).expanduser().resolve()
            if self.options.bundle_dir
            else _default_bundle_dir()
        )
        missing = [f for f in _REQUIRED_BUNDLE_FILES if not (candidate / f).is_file()]
        if missing:
            raise FileNotFoundError(
                f"Tau dist-bin bundle incomplete at {candidate} (missing: {', '.join(missing)}). "
                "Run `pnpm cli:build` in the tau repository first."
            )
        return candidate

    @staticmethod
    def _fast_node_install_script(node_version: str) -> str:
        """Install Node >= 22 quickly without nvm/npm when container lacks compatible Node."""
        node_major = int(node_version.split(".", 1)[0])
        return (
            "set -eu; "
            "node_ok=0; "
            f'if [ -x "{_NODE_INSTALL_PREFIX}/bin/node" ]; then '
            f'export PATH="{_NODE_INSTALL_PREFIX}/bin:$PATH"; '
            "fi; "
            "if command -v node >/dev/null 2>&1; then "
            "cur_major=$(node -v 2>/dev/null | sed -n 's/^v\\([0-9][0-9]*\\)\\..*/\\1/p'); "
            f'if [ "${{cur_major:-0}}" -ge {_MIN_NODE_MAJOR} ]; then node_ok=1; fi; '
            "fi; "
            'if [ "$node_ok" -ne 1 ]; then '
            "arch=$(uname -m); "
            'case "$arch" in '
            "x86_64|amd64) node_arch=x64 ;; "
            "aarch64|arm64) node_arch=arm64 ;; "
            '*) echo "Unsupported Linux arch for Node: $arch" >&2; exit 1 ;; '
            "esac; "
            "is_musl=0; "
            "if [ -f /etc/alpine-release ] || "
            "{ command -v ldd >/dev/null 2>&1 && { ldd --version 2>&1 || true; } | grep -qi musl; }; then "
            "is_musl=1; "
            "fi; "
            f'mkdir -p "{_NODE_INSTALL_PREFIX}"; '
            'if [ "$is_musl" -eq 1 ]; then '
            "node_index=$(curl -fsSL https://unofficial-builds.nodejs.org/download/release/index.json); "
            'musl_ver=$(printf "%s\\n" "$node_index" | '
            'awk -v arch="linux-${node_arch}-musl" '
            f'\'!found && index($0, arch) && match($0, /"version":"v{node_major}\\.[0-9]+\\.[0-9]+"/) '
            "{ print substr($0, RSTART+11, RLENGTH-12); found=1 }'); "
            '[ -n "$musl_ver" ] || { echo "Failed to resolve musl Node release" >&2; exit 1; }; '
            'curl -fsSL "https://unofficial-builds.nodejs.org/download/release/${musl_ver}/'
            f'node-${{musl_ver}}-linux-${{node_arch}}-musl.tar.gz" | '
            f'tar -xz -C "{_NODE_INSTALL_PREFIX}" --strip-components=1; '
            "else "
            f'if ! curl -fsSL "https://nodejs.org/dist/v{node_version}/'
            f'node-v{node_version}-linux-${{node_arch}}.tar.gz" | '
            f'tar -xz -C "{_NODE_INSTALL_PREFIX}" --strip-components=1; then '
            f"bash -c {shlex.quote(nvm_node_install_snippet(node_major))}; "
            "fi; "
            "fi; "
            "fi"
        )

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        bundle_dir = self._resolve_bundle_dir()

        # Check if container already has Node >= 22 before installing curl/tar or downloading Node.
        check_res = await environment.exec(
            command=(
                "if command -v node >/dev/null 2>&1; then "
                "cur=$(node -v 2>/dev/null | sed -n 's/^v\\([0-9][0-9]*\\)\\..*/\\1/p'); "
                f'if [ "${{cur:-0}}" -ge {_MIN_NODE_MAJOR} ]; then echo "NODE_OK"; fi; '
                "fi"
            ),
            user="root",
        )
        has_node = "NODE_OK" in (check_res.stdout or "")

        if not has_node:
            await self.ensure_system_dependencies(environment, ("curl",))
            await self.exec_as_root(
                environment,
                command=(
                    "if command -v apk >/dev/null 2>&1; then "
                    "apk add --no-cache libgcc libstdc++ ca-certificates tar; "
                    "fi"
                ),
            )
            await self.exec_as_root(
                environment,
                command=self._fast_node_install_script(self.options.node_version),
            )

        await self.exec_as_root(
            environment,
            command=f"mkdir -p {_TAU_INSTALL_DIR} /installed-agent/bin",
        )

        for filename in (*_REQUIRED_BUNDLE_FILES, *_OPTIONAL_BUNDLE_FILES):
            local_file = bundle_dir / filename
            if local_file.is_file():
                await environment.upload_file(local_file, f"{_TAU_INSTALL_DIR}/{filename}")

        launcher = (
            "#!/bin/sh\n"
            f'if [ -x "{_NODE_INSTALL_PREFIX}/bin/node" ]; then\n'
            f'  NODE_BIN="{_NODE_INSTALL_PREFIX}/bin/node"\n'
            'elif [ -s "$HOME/.nvm/nvm.sh" ]; then\n'
            '  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true\n'
            "  NODE_BIN=\"$(command -v node)\"\n"
            "else\n"
            "  NODE_BIN=\"$(command -v node)\"\n"
            "fi\n"
            f'exec "$NODE_BIN" "{_TAU_INSTALL_DIR}/tau.mjs" "$@"\n'
        )
        await self._upload_config_text(
            environment,
            content=launcher,
            remote_path=_TAU_BIN_PATH,
            filename="tau",
        )
        await self.exec_as_root(
            environment,
            command=(
                f"chmod -R a+rX {_TAU_INSTALL_DIR} /installed-agent/bin && "
                f"chmod 755 {_TAU_BIN_PATH} && "
                f"if [ -d {_NODE_INSTALL_PREFIX} ]; then chmod -R a+rX {_NODE_INSTALL_PREFIX}; fi && "
                f"{_TAU_BIN_PATH} --version"
            ),
        )

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        del context
        if not self.model_name or not self.model_name.strip():
            raise ValueError("Model name is required for tau.")

        connection = self.model_connection
        api_key = connection.api_key
        if not api_key or not api_key.strip():
            raise AgentAuthenticationError(
                f"No API key found for tau (provider={connection.provider!r})."
            )
        base_url = connection.execution_base_url
        if not base_url:
            raise ValueError("tau requires an execution_base_url (pass --base-url).")
        model_id = (
            connection.model_id
            if connection.model_id and connection.model_id.strip()
            else self.model_name
        )

        run_dir = PurePosixPath(f"/tmp/harbor-tau-{uuid.uuid4().hex}")
        state_dir = run_dir / "state"
        instruction_path = run_dir / "instruction.txt"

        trace_path = (self.environment_logs_dir / _TRACE_FILENAME).as_posix()
        stdout_path = (self.environment_logs_dir / _STDOUT_FILENAME).as_posix()
        stderr_path = (self.environment_logs_dir / _STDERR_FILENAME).as_posix()

        await self.exec_as_agent(
            environment,
            command=(
                f"mkdir -p -m 700 {shlex.quote(run_dir.as_posix())} "
                f"{shlex.quote(state_dir.as_posix())} && "
                f"mkdir -p {shlex.quote(self.environment_logs_dir.as_posix())}"
            ),
        )

        run_env: dict[str, str] = {
            **connection.env,
            "TAU_PROVIDER": "openai",
            "TAU_BASE_URL": base_url,
            "TAU_MODEL": model_id,
            "TAU_API_KEY": api_key,
            "TAU_API_KEY_ENV": "TAU_API_KEY",
            "OPENAI_API_KEY": api_key,
            "TAU_STATE_DIR": state_dir.as_posix(),
            "TAU_CONTAINER_HARNESS": "1",
            "TAU_PATH_ACCESS": "unrestricted",
            "TAU_MAX_TURNS": str(self.options.max_turns),
            "TAU_NO_UPDATE_CHECK": "1",
        }
        if self.options.reasoning_effort is not None:
            run_env["TAU_REASONING_EFFORT"] = self.options.reasoning_effort
        if self.options.context_window is not None:
            run_env["TAU_CONTEXT_WINDOW"] = str(self.options.context_window)

        # Distinguish clean harness stops (max_turns / doom_loop) from real API/runtime crashes:
        # for clean harness stops, exit 0 so Harbor downloads logs, records ATIF status, and runs verifier.
        check_stop_js = (
            "const fs=require('node:fs');"
            "try{"
            "const t=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));"
            "if(t&&(t.stopReason==='max_turns'||t.stopReason==='doom_loop'))process.exit(0);"
            "}catch{}"
            "process.exit(1);"
        )

        cmd = (
            f"{_TAU_BIN_PATH} -p - --container --yes "
            f"--max-turns {self.options.max_turns} "
            f"--model {shlex.quote(model_id)} "
            f"--output-format json "
            f"--trace-out {shlex.quote(trace_path)} "
            f"< {shlex.quote(instruction_path.as_posix())} "
            f"> {shlex.quote(stdout_path)} "
            f"2> {shlex.quote(stderr_path)}; "
            "status=$?; "
            'if [ "$status" -ne 0 ]; then '
            f'  NODE_BIN="{_NODE_INSTALL_PREFIX}/bin/node"; '
            '  [ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"; '
            f'  if [ -f {shlex.quote(trace_path)} ] && '
            f'     "$NODE_BIN" -e {shlex.quote(check_stop_js)} {shlex.quote(trace_path)}; then '
            '    exit 0; '
            "  fi; "
            f'  tail -c 8192 {shlex.quote(stderr_path)} >&2; '
            '  exit "$status"; '
            "fi"
        )

        try:
            await self._upload_config_text(
                environment,
                content=instruction,
                remote_path=instruction_path.as_posix(),
                filename="instruction.txt",
            )
            await self.exec_as_agent(environment, command=cmd, env=run_env)
        finally:
            with suppress(Exception):
                await self.exec_as_agent(
                    environment, f"rm -rf {shlex.quote(run_dir.as_posix())}"
                )

    def _load_trace(self, logs_dir: Path) -> dict[str, Any] | None:
        trace_file = logs_dir / _TRACE_FILENAME
        if not trace_file.is_file():
            return None
        try:
            data = json.loads(trace_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            self.logger.warning("Failed to parse %s: %s", trace_file, exc)
            return None
        return data if isinstance(data, dict) else None

    @override
    def convert_trajectory(self, logs_dir: Path) -> V1Trajectory | None:
        trace = self._load_trace(logs_dir)
        if trace is None:
            return None
        return convert_tau_trace_to_atif_v1(trace, model_name=self.model_name)

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        trace = self._load_trace(self.logs_dir)
        if trace is None:
            return

        # 1. Write native ATIF v2.0 (trajectory.atif.jsonl) with full TTFT/duration/cache/canonical/decisions.
        v2_doc = convert_tau_trace_to_atif_v2(trace, model_name=self.model_name)
        v2_bytes = atif.dumps(v2_doc)
        findings = atif.validate(v2_bytes)
        if findings:
            self.logger.warning(
                "ATIF v2 validation reported %d finding(s): %s",
                len(findings),
                "; ".join(f"{f.severity}:{f.code}:{f.message}" for f in findings[:5]),
            )
        replace_file(self.logs_dir / ATIF_V2_TRAJECTORY_FILENAME, v2_bytes)

        # 2. Write ATIF v1.7 compatibility trajectory.json for Harbor Viewer & usage rollups.
        v1_traj = convert_tau_trace_to_atif_v1(trace, model_name=self.model_name)
        replace_file(
            self.logs_dir / "trajectory.json",
            format_trajectory_json(v1_traj.to_json_dict()).encode("utf-8"),
        )

        # 3. Populate Harbor AgentContext token metrics.
        final_metrics = v2_doc.trajectories[0].trajectory.final_metrics if v2_doc.trajectories else None
        if final_metrics is not None:
            context.n_input_tokens = final_metrics.total_input_tokens
            context.n_output_tokens = final_metrics.total_output_tokens
            context.n_cache_tokens = final_metrics.total_cache_read_tokens
