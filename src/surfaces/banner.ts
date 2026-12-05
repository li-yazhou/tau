export interface StartupBannerOptions {
  version: string;
  model: string;
  baseUrl?: string;
  tools: readonly string[];
  sandbox?: string;
  sessionPath: string;
  messageCount: number;
  color?: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  brightCyan: "\x1b[96m",
} as const;

export function supportsColor(isTTY: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "") {
    return false;
  }
  if (env["FORCE_COLOR"] === "0") {
    return false;
  }
  if (env["FORCE_COLOR"] !== undefined && env["FORCE_COLOR"] !== "") {
    return true;
  }
  return Boolean(isTTY);
}

export function renderStartupBanner(options: StartupBannerOptions): string {
  const useColor = options.color ?? true;
  const paint = (code: string, text: string): string =>
    useColor ? `${code}${text}${ANSI.reset}` : text;

  const frame = (text: string): string => paint(`${ANSI.dim}${ANSI.cyan}`, text);
  const glyph = (text: string): string => paint(`${ANSI.bold}${ANSI.brightCyan}`, text);
  const title = (text: string): string => paint(`${ANSI.bold}${ANSI.cyan}`, text);
  const dim = (text: string): string => paint(ANSI.dim, text);

  const modelValue = options.baseUrl
    ? `${options.model} ${dim(`(${options.baseUrl})`)}`
    : options.model;
  const toolsValue = options.tools.length > 0 ? options.tools.join(", ") : "(none)";
  const sandboxSuffix = options.sandbox ? `  ${dim(`| sandbox: ${options.sandbox}`)}` : "";

  const lines = [
    "",
    `  ${frame("╭────────╮")}`,
    `  ${frame("│")} ${glyph("▄▄▄▄▄▄")} ${frame("│")}   ${title("tau")}  ${dim(`v${options.version}`)}`,
    `  ${frame("│")}   ${glyph("██")}   ${frame("│")}   ${dim("τ = 2π · one full turn")}`,
    `  ${frame("│")}   ${glyph("██▄")}  ${frame("│")}   ${dim("model:")} ${modelValue}`,
    `  ${frame("╰────────╯")}   ${dim("tools:")} ${toolsValue}${sandboxSuffix}`,
    "",
    `  ${dim(`Session: ${options.sessionPath} (${options.messageCount} messages loaded)`)}`,
    `  ${dim("Commands: /history, /stats, /tools, /skills, /extensions, /mcp, /reload, /remember, /grants, /tree, /checkout <id>, /compact, /exit | Ctrl+C to abort")}`,
    "",
  ];

  return `${lines.join("\n")}\n`;
}
