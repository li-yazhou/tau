import { existsSync } from "node:fs";
import { resolve } from "node:path";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { OpenAIProvider } from "../ai/adapters/openai.js";
import { NanoPiAgent } from "../core/agent-loop.js";
import { builtinTools } from "../tools/index.js";

const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

function loadLocalEnv(): void {
  const envPath = resolve(process.cwd(), ".env");
  if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore malformed optional .env file
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnv();

  const providerName = (process.env["NANO_PI_PROVIDER"] ?? "openai").trim().toLowerCase();
  const isOllamaCloud = providerName === "ollama-cloud" || providerName === "ollama";

  const apiKey = isOllamaCloud
    ? (process.env["OLLAMA_API_KEY"] ?? process.env["OPENAI_API_KEY"] ?? "")
    : (process.env["OPENAI_API_KEY"] ?? "");
  const baseUrl =
    process.env["OPENAI_BASE_URL"] ||
    (isOllamaCloud ? "https://ollama.com/v1" : undefined);
  const model =
    process.env["NANO_PI_MODEL"] ??
    (isOllamaCloud ? "deepseek-v4.1-flash:1017" : "gpt-4o-mini");

  if (!apiKey) {
    const keyName = isOllamaCloud ? "OLLAMA_API_KEY" : "OPENAI_API_KEY";
    console.error(
      `${RED}Missing ${keyName}.${RESET} Set ${keyName} in .env before running pnpm dev.`
    );
    process.exit(1);
  }

  const provider = new OpenAIProvider({
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
  });

  const agent = new NanoPiAgent({
    provider,
    model,
    tools: builtinTools,
    systemPrompt:
      "You are nano-pi, a concise and pragmatic coding assistant. You have access to read, write, edit, and bash tools in the current workspace. Inspect files before editing, keep changes minimal, and report results accurately.",
  });

  const rl = readline.createInterface({ input, output });
  let isRunningTurn = false;
  let abortRequested = false;

  const onSigInt = (): void => {
    if (isRunningTurn) {
      if (!abortRequested) {
        abortRequested = true;
        output.write(`\n${YELLOW}[Aborting current turn...]${RESET}\n`);
        agent.abort();
      }
    } else {
      output.write("\nBye!\n");
      rl.close();
      process.exit(0);
    }
  };
  rl.on("SIGINT", onSigInt);
  process.on("SIGINT", onSigInt);

  output.write(
    `${CYAN}nano-pi CLI${RESET} (model: ${model}${baseUrl ? `, baseUrl: ${baseUrl}` : ""}, tools: ${builtinTools.map((t) => t.name).join(", ")})\n`
  );
  output.write(`${DIM}Type your prompt, /history to inspect turns, /tools to list tools, /exit to quit, Ctrl+C to abort.${RESET}\n\n`);

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question(`${CYAN}you> ${RESET}`);
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed === "/exit" || trimmed === "/quit") {
        break;
      }
      if (trimmed === "/history") {
        output.write(`${DIM}Messages in memory: ${agent.getMessages().length}${RESET}\n`);
        continue;
      }
      if (trimmed === "/tools") {
        for (const tool of builtinTools) {
          output.write(`${YELLOW}${tool.name}${RESET}: ${DIM}${tool.description}${RESET}\n`);
        }
        continue;
      }

      isRunningTurn = true;
      abortRequested = false;
      let printedThinkingHeader = false;
      let printedTextHeader = false;

      // Keep TTY in raw mode during a turn so Ctrl+C (\x03) is captured in-process
      // instead of sending OS SIGINT to parent pnpm/tsx wrappers and killing the REPL.
      const onRawData = (chunk: Buffer | string): void => {
        const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (str.includes("\x03")) {
          onSigInt();
        }
      };
      if (input.isTTY) {
        rl.pause();
        input.setRawMode(true);
        input.resume();
        input.on("data", onRawData);
      }

      try {
        for await (const event of agent.run(trimmed)) {
          switch (event.type) {
            case "turn_start":
              printedThinkingHeader = false;
              printedTextHeader = false;
              break;
            case "llm_event": {
              const ev = event.event;
              if (ev.type === "thinking_delta") {
                if (!printedThinkingHeader) {
                  output.write(`${DIM}[thinking] `);
                  printedThinkingHeader = true;
                }
                output.write(ev.delta);
              } else if (ev.type === "text_delta") {
                if (printedThinkingHeader && !printedTextHeader) {
                  output.write(`${RESET}\n`);
                }
                if (!printedTextHeader) {
                  printedTextHeader = true;
                }
                output.write(ev.delta);
              } else if (ev.type === "error") {
                output.write(`\n${RED}[LLM Error] ${ev.error.message}${RESET}\n`);
              }
              break;
            }
            case "tool_start":
              output.write(
                `\n${YELLOW}[tool:${event.name}]${RESET} ${DIM}${JSON.stringify(event.input)}${RESET}\n`
              );
              break;
            case "tool_progress":
              output.write(`${DIM}${event.chunk}${RESET}`);
              break;
            case "tool_end":
              output.write(
                `${DIM}[tool:${event.name} done in ${event.durationMs}ms${event.result.isError ? " (error)" : ""}]${RESET}\n`
              );
              break;
            case "steered":
              output.write(`\n${YELLOW}[steered] skipped ${event.skippedToolIds.length} tool(s)${RESET}\n`);
              break;
            case "turn_end":
              if (printedThinkingHeader && !printedTextHeader) {
                output.write(RESET);
              }
              output.write("\n");
              if (event.reason === "aborted") {
                output.write(`${YELLOW}[Turn aborted]${RESET}\n`);
              } else if (event.reason === "max_turns") {
                output.write(`${YELLOW}[Stopped: reached maxTurns]${RESET}\n`);
              }
              break;
          }
        }
      } finally {
        if (input.isTTY) {
          input.off("data", onRawData);
          input.setRawMode(false);
          rl.resume();
        }
        isRunningTurn = false;
        abortRequested = false;
      }
    }
  } finally {
    rl.off("SIGINT", onSigInt);
    process.off("SIGINT", onSigInt);
    rl.close();
  }
}

void main();
