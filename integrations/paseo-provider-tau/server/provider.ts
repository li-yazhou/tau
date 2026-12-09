import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";

const DEFAULT_TAU_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  ".."
);

/**
 * Resolves the command tuple that launches tau's ACP stdio server.
 * Priority:
 * 1. `TAU_ACP_BIN` (explicit executable, e.g. a globally linked `tau-acp`)
 * 2. `TAU_ROOT` (or auto-detected repo root relative to this plugin) using its local `tsx` binary + `packages/cli/src/surfaces/acp.ts`
 * Note: Users can also override the command directly in `~/.paseo/config.json` under `agents.providers.tau.command`.
 */
export function resolveTauAcpCommand(): readonly [string, ...string[]] {
  const customBin = process.env["TAU_ACP_BIN"]?.trim();
  if (customBin) {
    return [customBin];
  }

  const tauRoot = resolve(process.env["TAU_ROOT"]?.trim() || DEFAULT_TAU_ROOT);
  const localTsx = join(tauRoot, "node_modules", ".bin", "tsx");
  const acpEntry = join(tauRoot, "packages", "cli", "src", "surfaces", "acp.ts");

  if (existsSync(localTsx)) {
    return [localTsx, acpEntry];
  }

  return ["pnpm", "--dir", tauRoot, "acp"];
}

export function createTauProvider(): ProviderRegistration {
  return runAcpProvider({
    id: "tau",
    label: "Tau",
    description:
      "Tau (τ = 2π) personal TypeScript Agent Harness over ACP with Fail-Closed safety guardrails",
    icon: "assets/tau.svg",
    command: resolveTauAcpCommand(),
    acpOptions: {
      protocol: "v1",
      startupTimeoutMs: 15_000,
    },
  });
}
