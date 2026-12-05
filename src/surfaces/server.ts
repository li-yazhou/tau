import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenAIProvider } from "../ai/adapters/openai.js";
import { RetryingProvider } from "../ai/retry.js";
import { TauAgent } from "../core/agent-loop.js";
import { DynamicExtensionManager } from "../extensions/loader.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { McpManager } from "../mcp/index.js";
import { JsonlSessionStore } from "../session/jsonl-store.js";
import { composeSystemPrompt, loadProjectContext } from "../session/memory.js";
import { discoverSkills } from "../skills/index.js";
import {
  createBashTool,
  createDefaultCommandExecutor,
  createLoadSkillTool,
  createSubagentTool,
  createWebSearchProvider,
  createWebTools,
  editTool,
  globTool,
  grepTool,
  readTool,
  writeTool,
} from "../tools/index.js";

export interface TauServerOptions {
  agent: TauAgent;
}

/**
 * Headless HTTP/SSE control plane decoupling the Agent engine from Web/IDE/TUI surfaces.
 * Endpoints:
 * - GET  /health
 * - GET  /messages
 * - POST /run    { prompt: string } -> text/event-stream of AgentEvent
 * - POST /steer  { text: string }
 * - POST /abort
 */
export function createTauServer(options: TauServerOptions): Server {
  const { agent } = options;

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    try {
      if (req.method === "GET" && url.pathname === "/") {
        const accept = req.headers.accept ?? "";
        if (accept.includes("application/json") && !accept.includes("text/html")) {
          sendJson(res, 200, {
            name: "tau headless server",
            endpoints: [
              "GET  /health",
              "GET  /messages",
              "POST /run    { prompt: string } (SSE)",
              "POST /steer  { text: string }",
              "POST /abort",
            ],
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(INDEX_HTML);
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { status: "ok", leafId: agent.getLeafId() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/messages") {
        sendJson(res, 200, {
          leafId: agent.getLeafId(),
          messages: agent.getMessages(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/steer") {
        const body = await readJsonBody(req);
        const text = typeof body["text"] === "string" ? body["text"] : "";
        if (!text.trim()) {
          sendJson(res, 400, { error: "Field 'text' is required" });
          return;
        }
        agent.steer(text);
        sendJson(res, 200, { status: "queued" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/abort") {
        agent.abort();
        sendJson(res, 200, { status: "aborting" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/run") {
        const body = await readJsonBody(req);
        const prompt = typeof body["prompt"] === "string" ? body["prompt"] : "";
        if (!prompt.trim()) {
          sendJson(res, 400, { error: "Field 'prompt' is required" });
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) {
            controller.abort();
          }
        });

        for await (const event of agent.run(prompt, controller.signal)) {
          if (res.writableEnded) break;
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }

        if (!res.writableEnded) {
          res.end();
        }
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>tau Headless SSE Console</title>
  <style>
    body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0f172a; color: #e2e8f0; max-width: 860px; margin: 24px auto; padding: 0 16px; }
    h1 { font-size: 18px; color: #38bdf8; margin-bottom: 8px; }
    .meta { color: #94a3b8; font-size: 12px; margin-bottom: 16px; }
    .row { display: flex; gap: 8px; margin-bottom: 12px; }
    input { flex: 1; padding: 8px 10px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; font-family: inherit; }
    button { padding: 8px 14px; border-radius: 6px; border: 0; background: #0284c7; color: #fff; cursor: pointer; font-family: inherit; }
    button.warn { background: #dc2626; }
    button.sec { background: #334155; }
    pre { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 14px; min-height: 320px; max-height: 60vh; overflow: auto; white-space: pre-wrap; word-break: break-word; line-height: 1.5; }
  </style>
</head>
<body>
  <h1>tau Headless SSE Console (τ = 2π)</h1>
  <div class="meta">Endpoints: GET /health · GET /messages · POST /run (SSE) · POST /steer · POST /abort</div>
  <div class="row">
    <input id="prompt" placeholder="输入 prompt，例如：读取 package.json 并总结依赖" />
    <button id="send">Run (SSE)</button>
    <button id="abort" class="warn">Abort</button>
    <button id="health" class="sec">Health</button>
  </div>
  <pre id="out"></pre>
  <script>
    const out = document.getElementById("out");
    const promptEl = document.getElementById("prompt");
    const log = (s) => { out.textContent += s; out.scrollTop = out.scrollHeight; };

    document.getElementById("health").onclick = async () => {
      const r = await fetch("/health");
      log("\\n[health] " + await r.text() + "\\n");
    };
    document.getElementById("abort").onclick = async () => {
      const r = await fetch("/abort", { method: "POST" });
      log("\\n[abort] " + await r.text() + "\\n");
    };
    document.getElementById("send").onclick = async () => {
      const prompt = promptEl.value.trim();
      if (!prompt) return;
      promptEl.value = "";
      log("\\n> " + prompt + "\\n");
      const res = await fetch("/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\\n\\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          const ev = JSON.parse(dataLine.slice(6));
          if (ev.type === "llm_event" && ev.event.type === "text_delta") log(ev.event.delta);
          else if (ev.type === "llm_event" && ev.event.type === "thinking_delta") log(ev.event.delta);
          else if (ev.type === "tool_start") log("\\n[tool:" + ev.name + "] " + JSON.stringify(ev.input) + "\\n");
          else if (ev.type === "tool_end") log("[tool:" + ev.name + " done " + ev.durationMs + "ms]\\n");
          else if (ev.type === "turn_end") log("\\n[" + ev.reason + "]\\n");
        }
      }
    };
    promptEl.addEventListener("keydown", (e) => { if (e.key === "Enter") document.getElementById("send").click(); });
  </script>
</body>
</html>`;

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

// Standalone entry point when executed directly via `pnpm serve`
const isDirectExecution =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const envPath = resolve(process.cwd(), ".env");
  if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore malformed .env
    }
  }

  const providerName = (
    process.env["TAU_PROVIDER"] ??
    process.env["NANO_PI_PROVIDER"] ??
    "openai"
  )
    .trim()
    .toLowerCase();
  const isOllamaCloud = providerName === "ollama-cloud" || providerName === "ollama";
  const apiKey = isOllamaCloud
    ? (process.env["OLLAMA_API_KEY"] ?? process.env["OPENAI_API_KEY"] ?? "")
    : (process.env["OPENAI_API_KEY"] ?? "");
  const baseUrl =
    process.env["OPENAI_BASE_URL"] || (isOllamaCloud ? "https://ollama.com/v1" : undefined);
  const model =
    process.env["TAU_MODEL"] ??
    process.env["NANO_PI_MODEL"] ??
    (isOllamaCloud ? "deepseek-v4.1-flash:1017" : "gpt-4o-mini");
  const port = Number(process.env["TAU_PORT"] ?? process.env["NANO_PI_PORT"] ?? "3030");

  const sessionStore = new JsonlSessionStore(
    resolve(
      process.cwd(),
      process.env["TAU_SESSION_FILE"] ??
        process.env["NANO_PI_SESSION_FILE"] ??
        ".tau/server-session.jsonl"
    )
  );
  const rawProvider = new OpenAIProvider({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
  const provider = new RetryingProvider(rawProvider, {
    onRetry: ({ attempt, maxRetries, delayMs, error }) => {
      console.warn(`[tau:server] LLM retry ${attempt}/${maxRetries} in ${delayMs}ms: ${error.message}`);
    },
  });
  const executor = createDefaultCommandExecutor({
    onFallbackWarning: (msg) => {
      console.warn(msg);
    },
  });
  const searchProvider = createWebSearchProvider({
    onWarning: (msg) => {
      console.warn(msg);
    },
  });
  void (async () => {
    const cwd = process.cwd();
    const extensions = new ExtensionRegistry({
      onHookError: (event, err) => {
        console.error(
          `[extension error in ${event}] ${err instanceof Error ? err.message : String(err)}`
        );
      },
    });
    const extensionManager = new DynamicExtensionManager(cwd, extensions, {
      onWarning: (filePath, message) => {
        console.warn(`[extension warning: ${filePath}] ${message}`);
      },
      onError: (filePath, err) => {
        console.error(
          `[extension load failed: ${filePath}] ${err instanceof Error ? err.message : String(err)}`
        );
      },
    });
    await extensionManager.loadAll();

    const mcpManager = new McpManager(extensions, {
      onWarning: (msg) => {
        console.warn(msg);
      },
      onError: (serverName, err) => {
        console.error(
          `[mcp connect failed: ${serverName}] ${err instanceof Error ? err.message : String(err)}`
        );
      },
    });
    await mcpManager.loadFromConfig(cwd);

    const projectContext = loadProjectContext(cwd);
    const skillRegistry = discoverSkills(cwd);
    const serverTools = [
      readTool,
      globTool,
      grepTool,
      writeTool,
      editTool,
      createBashTool({ executor }),
      createSubagentTool({
        provider,
        model,
        readonlyTools: [readTool, globTool, grepTool],
      }),
      ...(searchProvider ? createWebTools(searchProvider) : []),
      ...(skillRegistry.list().length > 0 ? [createLoadSkillTool(() => skillRegistry)] : []),
    ];
    const basePrompt =
      "You are tau headless server agent. Safety policy: Fail-Closed mode is active; physical file deletion is permanently forbidden.";
    const agent = new TauAgent({
      provider,
      model,
      cwd,
      tools: serverTools,
      sessionStore,
      extensions,
      systemPrompt: composeSystemPrompt({
        basePrompt,
        projectContext,
        skillsIndex: skillRegistry.buildPromptIndex(),
      }),
    });

    await agent.loadSession();
    const server = createTauServer({ agent });
    const shutdown = (): void => {
      void mcpManager.closeAll().finally(() => {
        extensionManager.unloadAll();
        server.close(() => process.exit(0));
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    server.listen(port, "127.0.0.1", () => {
      console.log(
        `tau headless server listening on http://127.0.0.1:${port} (safety: Fail-Closed, bash executor: ${executor.name}, mcp: ${mcpManager.list().length})`
      );
    });
  })();
}
