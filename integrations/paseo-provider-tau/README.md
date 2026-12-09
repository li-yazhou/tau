# Paseo Provider Plugin for Tau

Registers local **Tau** as a first-class coding agent provider in [Paseo](https://paseo.sh) via **ACP v1 (JSON-RPC 2.0 over stdio)**.

- Streams reasoning chunks, assistant text, and tool call status updates into Paseo timelines.
- Bridges Tau's Fail-Closed approval policy to native Paseo permission prompts (`session/request_permission`), while preserving Tau's L3 physical-deletion red line and `.tau/backups/` pre-write snapshots.

## Prerequisites

- **Node.js 22+** (`24+` recommended) & **pnpm 11+**
- **Paseo >= 0.18.1** (macOS or Linux)
- A local Tau checkout with dependencies installed (`pnpm install`) and a valid API key in Tau's `.env` (or in the Paseo daemon environment)

## Install & Verify

1. Install dependencies in both the Tau repo root and this plugin folder:

```bash
pnpm install
pnpm --dir integrations/paseo-provider-tau install
```

2. Install the local plugin folder into Paseo (use the absolute path to your checkout):

```bash
paseo plugin install /path/to/tau/integrations/paseo-provider-tau
```

3. Verify the plugin reaches `running`:

```bash
paseo plugin ls
```

4. After editing plugin code, reload and inspect logs if needed:

```bash
paseo plugin reload paseo-provider-tau
paseo plugin logs paseo-provider-tau
```

## Configuration Overrides

By default, `server/provider.ts` auto-detects the parent Tau checkout relative to this plugin folder and launches `<tau-root>/node_modules/.bin/tsx <tau-root>/packages/cli/src/surfaces/acp.ts`.

You can override launch resolution with environment variables:

- `TAU_ACP_BIN` — explicit executable path (highest priority)
- `TAU_ROOT` — custom Tau repository checkout path

You can also override `agents.providers.tau.command` directly in `~/.paseo/config.json`.

See [docs/features/261204-paseo-acp-integration.md](../../docs/features/261204-paseo-acp-integration.md) for the ACP protocol design details.
