import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

const cliDir = dirname(fileURLToPath(import.meta.url));
const rootPkgPath = resolve(cliDir, "../../package.json");
const corePkgPath = resolve(cliDir, "../core/package.json");
const agentPkgPath = resolve(cliDir, "../agent/package.json");
const outDir = resolve(cliDir, "dist-bin");
const buildVersion = (() => {
  const override = process.env["TAU_BUILD_VERSION"]?.trim();
  if (override) {
    return override;
  }
  try {
    const raw = JSON.parse(readFileSync(rootPkgPath, "utf8")) as { version?: unknown };
    return typeof raw.version === "string" && raw.version.trim().length > 0
      ? raw.version.trim()
      : "0.0.0-dev";
  } catch {
    return "0.0.0-dev";
  }
})();
const enableSourcemap = process.env["TAU_BUILD_SOURCEMAP"] === "1";

const CJS_SHIM_BANNER = `#!/usr/bin/env node
import { createRequire as __tauCreateRequire } from "node:module";
import { fileURLToPath as __tauFileURLToPath } from "node:url";
import { dirname as __tauDirname } from "node:path";
const require = __tauCreateRequire(import.meta.url);
const __filename = __tauFileURLToPath(import.meta.url);
const __dirname = __tauDirname(__filename);
`;

export default defineConfig({
  entry: { tau: "src/bin.ts" },
  outDir: "dist-bin",
  format: ["esm"],
  outExtension: () => ({ js: ".mjs" }),
  target: "node22",
  platform: "node",
  bundle: true,
  minify: true,
  splitting: false,
  sourcemap: enableSourcemap,
  clean: true,
  dts: false,
  define: {
    __TAU_BUILD_VERSION__: JSON.stringify(buildVersion),
  },
  // Inline @tau/* workspace packages and pure JS dependencies so `dist-bin/tau.mjs`
  // runs cleanly via `pnpm link --global` without hitting pnpm strict node_modules isolation.
  noExternal: [/^(?!node:).*/],
  // Keep optional native/browser shims that some transitive packages probe dynamically out of bundle
  external: ["fsevents", "canvas", "bufferutil", "utf-8-validate"],
  banner: {
    js: CJS_SHIM_BANNER,
  },
  esbuildPlugins: [
    {
      name: "tau-jiti-babel-sibling",
      setup(build) {
        // When `jiti` is inlined into `dist-bin/tau.mjs`, its dynamic `require("../dist/babel.cjs")`
        // would look outside `dist-bin/`. Rewrite it to load the sibling `jiti-babel.cjs` copied in onSuccess.
        build.onLoad({ filter: /[\\/]jiti[\\/]lib[\\/]jiti\.mjs$/ }, (args) => {
          const source = readFileSync(args.path, "utf8");
          const patched = source.replace("../dist/babel.cjs", "./jiti-babel.cjs");
          return { contents: patched, loader: "js" };
        });
      },
    },
  ],
  async onSuccess() {
    const binFile = join(outDir, "tau.mjs");
    if (existsSync(binFile)) {
      chmodSync(binFile, 0o755);
    }
    if (existsSync(corePkgPath)) {
      const coreReq = createRequire(corePkgPath);
      const coreWasm = coreReq.resolve("web-tree-sitter/web-tree-sitter.wasm");
      const bashWasm = coreReq.resolve("tree-sitter-bash/tree-sitter-bash.wasm");
      copyFileSync(coreWasm, join(outDir, "web-tree-sitter.wasm"));
      copyFileSync(bashWasm, join(outDir, "tree-sitter-bash.wasm"));
    }
    if (existsSync(agentPkgPath)) {
      const agentReq = createRequire(agentPkgPath);
      const jitiPkg = agentReq.resolve("jiti/package.json");
      const jitiBabel = join(dirname(jitiPkg), "dist", "babel.cjs");
      if (existsSync(jitiBabel)) {
        copyFileSync(jitiBabel, join(outDir, "jiti-babel.cjs"));
      }
    }
  },
});
