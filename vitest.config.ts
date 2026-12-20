import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const fromRoot = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@tau/ai": fromRoot("./packages/ai/src/index.ts"),
      "@tau/core": fromRoot("./packages/core/src/index.ts"),
      "@tau/agent": fromRoot("./packages/agent/src/index.ts"),
      "@tau/cli": fromRoot("./packages/cli/src/index.ts"),
      "@tau/evals": fromRoot("./packages/evals/src/index.ts"),
      "@tau/forensics": fromRoot("./packages/forensics/src/index.ts"),
    },
  },
  test: {
    include: [
      "packages/*/tests/**/*.test.ts",
    ],
  },
});
