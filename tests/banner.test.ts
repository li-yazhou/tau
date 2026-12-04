import { describe, expect, it } from "vitest";
import { renderStartupBanner, supportsColor } from "../src/surfaces/banner.js";

describe("startup banner", () => {
  it("renders aligned plain banner when color is disabled", () => {
    const out = renderStartupBanner({
      version: "0.1.0",
      model: "deepseek-v4.1-flash:1017",
      baseUrl: "https://ollama.com/v1",
      tools: ["read", "write", "edit", "bash"],
      sessionPath: "/tmp/.tau/session.jsonl",
      messageCount: 3,
      color: false,
    });

    expect(out).not.toContain("\x1b[");
    expect(out).toContain("╭────────╮");
    expect(out).toContain("│ ▄▄▄▄▄▄ │   tau  v0.1.0");
    expect(out).toContain("│   ██   │   τ = 2π · one full turn");
    expect(out).toContain("│   ██▄  │   model: deepseek-v4.1-flash:1017 (https://ollama.com/v1)");
    expect(out).toContain("╰────────╯   tools: read, write, edit, bash");
    expect(out).toContain("Session: /tmp/.tau/session.jsonl (3 messages loaded)");

    const withSandbox = renderStartupBanner({
      version: "0.1.0",
      model: "gpt-4o-mini",
      tools: ["read", "bash"],
      sandbox: "seatbelt",
      sessionPath: ".tau/session.jsonl",
      messageCount: 0,
      color: false,
    });
    expect(withSandbox).toContain("╰────────╯   tools: read, bash  | sandbox: seatbelt");
  });

  it("includes ANSI escape sequences when color is enabled", () => {
    const out = renderStartupBanner({
      version: "0.1.0",
      model: "gpt-4o-mini",
      tools: ["read"],
      sessionPath: ".tau/session.jsonl",
      messageCount: 0,
      color: true,
    });

    expect(out).toContain("\x1b[");
    expect(out).toContain("gpt-4o-mini");
    expect(out).not.toContain("(undefined)");
  });

  it("respects NO_COLOR and FORCE_COLOR in supportsColor", () => {
    expect(supportsColor(true, {})).toBe(true);
    expect(supportsColor(false, {})).toBe(false);
    expect(supportsColor(true, { NO_COLOR: "1" })).toBe(false);
    expect(supportsColor(false, { FORCE_COLOR: "1" })).toBe(true);
    expect(supportsColor(true, { FORCE_COLOR: "0" })).toBe(false);
  });
});
