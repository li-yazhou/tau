export interface StartupBannerOptions {
  version: string;
  model: string;
  profile?: string;
  baseUrl?: string;
  tools: readonly string[];
  sandbox?: string;
  sessionPath: string;
  messageCount: number;
  instructionCount?: number;
  skillCount?: number;
  extensionCount?: number;
  mcpCount?: number;
  color?: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  badge: "\x1b[1;7m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
} as const;

/**
 * Renders a unified diff with ANSI colors for CLI approval prompts.
 */
export function formatCliUnifiedDiff(
  diff: string,
  options?: { readonly color?: boolean; readonly indent?: string }
): string {
  const useColor = options?.color ?? true;
  const indent = options?.indent ?? "    ";
  const paint = (code: string, text: string): string =>
    useColor ? `${code}${text}${ANSI.reset}` : text;

  return diff
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) {
        return `${indent}${paint(ANSI.bold, line)}`;
      }
      if (line.startsWith("@@")) {
        return `${indent}${paint(ANSI.cyan, line)}`;
      }
      if (line.startsWith("+")) {
        return `${indent}${paint(ANSI.green, line)}`;
      }
      if (line.startsWith("-")) {
        return `${indent}${paint(ANSI.red, line)}`;
      }
      return `${indent}${paint(ANSI.dim, line)}`;
    })
    .join("\n");
}

export function supportsColor(
  isTTY: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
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

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function renderStartupBanner(options: StartupBannerOptions): string {
  const useColor = options.color ?? true;
  const paint = (code: string, text: string): string =>
    useColor ? `${code}${text}${ANSI.reset}` : text;

  const badge = useColor ? paint(ANSI.badge, " TAU ") : "[TAU]";
  const bold = (text: string): string => paint(ANSI.bold, text);
  const dim = (text: string): string => paint(ANSI.dim, text);

  const profileSuffix = options.profile ? ` ${dim(`[${options.profile}]`)}` : "";
  const modelValue = options.baseUrl
    ? `${options.model}${profileSuffix} ${dim(`(${options.baseUrl})`)}`
    : `${options.model}${profileSuffix}`;

  let sandboxSegment = "";
  if (options.sandbox) {
    const isConfined = options.sandbox === "seatbelt" || options.sandbox === "docker";
    const sandboxColor = isConfined ? ANSI.green : ANSI.yellow;
    sandboxSegment = ` ${dim("· sandbox:")} ${paint(sandboxColor, options.sandbox)}`;
  }

  const toolsValue = options.tools.length > 0 ? options.tools.join(", ") : "(none)";

  const hasResourceCounts =
    options.instructionCount !== undefined ||
    options.skillCount !== undefined ||
    options.extensionCount !== undefined ||
    options.mcpCount !== undefined;

  const loadedLine = hasResourceCounts
    ? [
        plural(options.instructionCount ?? 0, "instruction"),
        plural(options.skillCount ?? 0, "skill"),
        plural(options.extensionCount ?? 0, "extension"),
        `${options.mcpCount ?? 0} mcp`,
        `${options.messageCount} ${options.messageCount === 1 ? "msg" : "msgs"}`,
      ].join(" · ") + ` ${dim(`(${options.sessionPath})`)}`
    : `${options.sessionPath} ${dim(`(${options.messageCount} ${options.messageCount === 1 ? "msg" : "msgs"})`)}`;

  const lines = [
    "",
    `  ${badge} ${bold(`v${options.version}`)} ${dim("· τ = 2π · the full loop")}${sandboxSegment}`,
    "",
    `  ${dim("model  ")} ${modelValue}`,
    `  ${dim("tools  ")} ${toolsValue}`,
    `  ${dim("loaded ")} ${loadedLine}`,
    `  ${dim("help   ")} /model /context /stats /tools /skills /plan /code /backups /undo /grants /tree /compact /exit ${dim("· @img · Ctrl+C abort")}`,
    "",
  ];

  return `${lines.join("\n")}\n`;
}
