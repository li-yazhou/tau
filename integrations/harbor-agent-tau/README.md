# `harbor-agent-tau` — Tau Adapter for Harbor

Thin Python [`BaseInstalledAgent`](https://github.com/harbor-framework/harbor) integration for running **Tau** inside Harbor benchmark containers (e.g. `terminal-bench@2.0`) and exporting **native ATIF v2.0** (`trajectory.atif.jsonl`) + ATIF v1.7 compatibility (`trajectory.json`).

## Why this adapter is fast & lossless

1. **Zero `npm install` in containers**: uploads the prebuilt single-file `packages/cli/dist-bin/tau.mjs` bundle (~4.3 MB) plus its sibling `web-tree-sitter.wasm` / `tree-sitter-bash.wasm` files into `/installed-agent/tau/`, reusing container Node >= 22 or fetching a pinned Node 24 `.tar.gz` directly.
2. **Workspace-clean isolation**: runs with `--container --yes`, `TAU_STATE_DIR=/tmp/harbor-tau-<uuid>/state`, and `--trace-out /logs/agent/tau-trace.json`, avoiding `.tau/` pollution inside `/app`.
3. **Native ATIF v2.0**: preserves per-turn `time_to_first_token_ms`, `duration_ms`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, RFC 3339 timestamps, `CompactionInfo`, 28-variant `CanonicalAction` overlays (including `bash` `exit_code`), harness `decisions`, and exact terminal `status` (`completed` / `max_steps` / `failed` / `cancelled`) validated by `atif.validate()`.

## Prerequisites

1. Build Tau's standalone bundle in the repo root:
   ```bash
   pnpm cli:build
   ```
2. Install Harbor (`>= 0.30.0`, which bundles `atif>=2.0.0`).

## Running with Harbor

```bash
PYTHONPATH=/path/to/tau/integrations/harbor-agent-tau \
harbor run \
  -p /path/to/datasets/terminal-bench-sample \
  -i log-summary-date-ranges -i regex-log -i polyglot-c-py -i fix-code-vulnerability \
  --agent harbor_agent_tau.agent:TauHarborAgent \
  -m ollama/deepseek-v4.1-flash:1214 \
  --base-url https://ollama.com/v1 \
  --api-key-name OLLAMA_API_KEY \
  --api-format openai_chat_completions \
  --env-file /path/to/tau/.env \
  -n 2 --jobs-dir /path/to/harbor-jobs --job-name tb2-sample-tau-ollama
```

Optional agent kwargs (`--ak key=value`):
- `max_turns=80` (default `80`)
- `reasoning_effort=low|medium|high`
- `context_window=128000`
- `bundle_dir=/custom/path/to/dist-bin`

## Unit Tests

```bash
PYTHONPATH=integrations/harbor-agent-tau \
~/.local/share/uv/tools/harbor/bin/python -m unittest discover -s integrations/harbor-agent-tau/tests -v
```
