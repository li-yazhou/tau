import { describe, expect, it } from "vitest";
import { formatCliUnifiedDiff, renderStartupBanner, supportsColor } from "@tau/cli";

describe("startup banner", () => {
  it("renders zero-gap plain banner with loaded resource summary when color is disabled", () => {
    const out = renderStartupBanner({
      version: "0.2.0",
      model: "deepseek-v4.1-flash:1017",
      baseUrl: "https://ollama.com/v1",
      tools: ["read", "glob", "grep", "bash"],
      sandbox: "seatbelt",
      sessionPath: "/tmp/.tau/session.jsonl",
      messageCount: 3,
      instructionCount: 1,
      skillCount: 2,
      extensionCount: 0,
      mcpCount: 1,
      color: false,
    });

    expect(out).not.toContain("\x1b[");
    expect(out).toContain("[TAU] v0.2.0 · τ = 2π · the full loop · sandbox: seatbelt\n");
    expect(out).toContain("model   deepseek-v4.1-flash:1017 (https://ollama.com/v1)");
    expect(out).toContain("tools   read, glob, grep, bash");
    expect(out).toContain(
      "loaded  1 instruction · 2 skills · 0 extensions · 1 mcp · 3 msgs (/tmp/.tau/session.jsonl)"
    );
    expect(out).toContain("help    /model /context /stats /tools /skills");
  });

  it("renders inverse monochrome TAU badge and semantic sandbox color when enabled", () => {
    const out = renderStartupBanner({
      version: "0.2.0",
      model: "gpt-4o-mini",
      tools: ["read"],
      sandbox: "docker",
      sessionPath: ".tau/session.jsonl",
      messageCount: 0,
      color: true,
    });

    expect(out).toContain("\x1b[1;7m TAU \x1b[0m");
    expect(out).toContain("\x1b[32mdocker\x1b[0m");
    expect(out).toContain("gpt-4o-mini");
    expect(out).not.toContain("(undefined)");

    const localOut = renderStartupBanner({
      version: "0.2.0",
      model: "gpt-4o-mini",
      tools: ["read"],
      sandbox: "local",
      sessionPath: ".tau/session.jsonl",
      messageCount: 0,
      color: true,
    });
    expect(localOut).toContain("\x1b[33mlocal\x1b[0m");
  });

  it("respects NO_COLOR and FORCE_COLOR in supportsColor", () => {
    expect(supportsColor(true, {})).toBe(true);
    expect(supportsColor(false, {})).toBe(false);
    expect(supportsColor(true, { NO_COLOR: "1" })).toBe(false);
    expect(supportsColor(false, { FORCE_COLOR: "1" })).toBe(true);
    expect(supportsColor(true, { FORCE_COLOR: "0" })).toBe(false);
  });

  it("formats unified diffs with ANSI colors when enabled and plain text when disabled", () => {
    const sample = "--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n export {};";
    const colored = formatCliUnifiedDiff(sample, { color: true, indent: "  " });
    expect(colored).toContain("\x1b[31m-const a = 1;\x1b[0m");
    expect(colored).toContain("\x1b[32m+const a = 2;\x1b[0m");
    expect(colored).toContain("\x1b[36m@@ -1,2 +1,2 @@\x1b[0m");

    const plain = formatCliUnifiedDiff(sample, { color: false, indent: "  " });
    expect(plain).not.toContain("\x1b[");
    expect(plain).toContain("  -const a = 1;");
    expect(plain).toContain("  +const a = 2;");
  });
});
