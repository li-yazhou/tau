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
 * 1. `TAU_ACP_BIN` (explicit executable, e.g. a globally linked `tau` or custom wrapper)
 * 2. Bundled CLI binary `<TAU_ROOT>/packages/cli/dist-bin/tau.mjs` (`node tau.mjs acp`, zero tsx overhead)
 * 3. Dev repo source `<TAU_ROOT>/node_modules/.bin/tsx` + `packages/cli/src/surfaces/acp.ts`
 * 4. Global `tau acp` on PATH (after `pnpm link --global`)
 * Note: Users can also override the command directly in `~/.paseo/config.json` under `agents.providers.tau.command`.
 */
export function resolveTauAcpCommand(): readonly [string, ...string[]] {
  const customBin = process.env["TAU_ACP_BIN"]?.trim();
  if (customBin) {
    return customBin.endsWith("/tau") || customBin === "tau" ? [customBin, "acp"] : [customBin];
  }

  const tauRoot = resolve(process.env["TAU_ROOT"]?.trim() || DEFAULT_TAU_ROOT);
  const bundledBin = join(tauRoot, "packages", "cli", "dist-bin", "tau.mjs");
  if (existsSync(bundledBin)) {
    return [process.execPath, bundledBin, "acp"];
  }

  const localTsx = join(tauRoot, "node_modules", ".bin", "tsx");
  const acpEntry = join(tauRoot, "packages", "cli", "src", "surfaces", "acp.ts");

  if (existsSync(localTsx) && existsSync(acpEntry)) {
    return [localTsx, acpEntry];
  }

  return ["tau", "acp"];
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
