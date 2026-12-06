import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenAIProvider } from "../ai/adapters/openai.js";
import { RetryingProvider } from "../ai/retry.js";
import { TauAgent } from "../core/agent-loop.js";
import type { AgentEvent } from "../core/types.js";
import { DynamicExtensionManager } from "../extensions/loader.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { McpManager } from "../mcp/index.js";
import type { ApprovalOutcome } from "../security/types.js";
import { SessionCompactor } from "../session/compactor.js";
import type { JsonlSessionStore } from "../session/jsonl-store.js";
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
import type { ApprovalCoordinator } from "./approval-coordinator.js";
import { SessionManager, type ManagedSession, type SessionSummary } from "./session-manager.js";

export type TauServerOptions =
  | {
      readonly sessionManager: SessionManager;
      readonly agent?: never;
      readonly sessionStore?: never;
      readonly approvals?: never;
    }
  | {
      readonly agent: TauAgent;
      readonly sessionStore?: JsonlSessionStore;
      readonly approvals?: ApprovalCoordinator;
      readonly sessionManager?: never;
    };

interface SessionHandle {
  readonly id: string;
  readonly agent: TauAgent;
  readonly sessionStore?: JsonlSessionStore;
  readonly approvals?: ApprovalCoordinator;
  activeRunController: AbortController | null;
}

const SESSION_ROUTE_RE =
  /^\/sessions\/([^/]+)\/(messages|tree|checkout|compact|run|approve|steer|abort)$/;

function writeSseEvent(res: ServerResponse, event: AgentEvent): void {
  if (res.writableEnded) return;
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function parseApprovalDecision(
  body: Record<string, unknown>
): { ok: true; decision: ApprovalOutcome } | { ok: false; error: string } {
  const rawOutcome = body["outcome"];
  if (rawOutcome === "allow_once" || rawOutcome === "allow_session" || rawOutcome === "deny") {
    return { ok: true, decision: rawOutcome };
  }
  const rawApproved = body["approved"];
  if (typeof rawApproved === "boolean") {
    return { ok: true, decision: rawApproved ? "allow_once" : "deny" };
  }
  return {
    ok: false,
    error: "Field 'approved' (boolean) or 'outcome' ('allow_once'|'allow_session'|'deny') is required",
  };
}

function summarizeHandle(handle: SessionHandle): SessionSummary {
  return {
    id: handle.id,
    leafId: handle.agent.getLeafId(),
    messageCount: handle.agent.getMessages().length,
    pendingApprovals: handle.approvals?.pendingCount ?? 0,
    running: handle.activeRunController !== null,
    loaded: true,
  };
}

/**
 * Headless HTTP/SSE control plane decoupling the Agent engine from Web/IDE/TUI surfaces.
 * Supports both multi-session (`sessionManager`) and legacy single-agent (`agent`) modes.
 *
 * Multi-session endpoints:
 * - GET  /health
 * - GET  /sessions
 * - POST /sessions                         { id?: string }
 * - GET  /sessions/:id/messages
 * - GET  /sessions/:id/tree
 * - POST /sessions/:id/checkout            { entryId: string }
 * - POST /sessions/:id/compact
 * - POST /sessions/:id/run                 { prompt: string } -> text/event-stream (AgentEvent)
 * - POST /sessions/:id/approve             { approvalId: string, approved?: boolean, outcome?: ApprovalOutcome }
 * - POST /sessions/:id/steer               { text: string }
 * - POST /sessions/:id/abort
 *
 * Legacy default-session shortcuts:
 * - GET  /messages | GET /tree | POST /checkout | POST /compact | POST /run | POST /approve | POST /steer | POST /abort
 */
export function createTauRequestHandler(
  options: TauServerOptions
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const sessionManager = "sessionManager" in options ? options.sessionManager : undefined;
  const singleHandle: SessionHandle | undefined =
    "agent" in options && options.agent
      ? {
          id: "default",
          agent: options.agent,
          ...(options.sessionStore ? { sessionStore: options.sessionStore } : {}),
          ...(options.approvals ? { approvals: options.approvals } : {}),
          activeRunController: null,
        }
      : undefined;

  const resolveDefaultSession = async (): Promise<SessionHandle> => {
    if (sessionManager) {
      return sessionManager.getOrCreateDefaultSession();
    }
    return singleHandle!;
  };

  const resolveSessionById = async (rawId: string): Promise<SessionHandle | undefined> => {
    const id = decodeURIComponent(rawId);
    if (sessionManager) {
      return sessionManager.getOrLoadSession(id);
    }
    if (singleHandle && id === singleHandle.id) {
      return singleHandle;
    }
    return undefined;
  };

  const handleSessionAction = async (
    req: IncomingMessage,
    res: ServerResponse,
    session: SessionHandle,
    action: string
  ): Promise<void> => {
    if (req.method === "GET" && action === "messages") {
      sendJson(res, 200, {
        sessionId: session.id,
        leafId: session.agent.getLeafId(),
        messages: session.agent.getMessages(),
        pendingApprovals: session.approvals?.listPending() ?? [],
      });
      return;
    }

    if (req.method === "GET" && action === "tree") {
      const entries = session.sessionStore ? await session.sessionStore.getAll() : [];
      sendJson(res, 200, {
        sessionId: session.id,
        leafId: session.agent.getLeafId(),
        entries,
      });
      return;
    }

    if (req.method === "POST" && action === "checkout") {
      const body = await readJsonBody(req);
      const entryId = typeof body["entryId"] === "string" ? body["entryId"].trim() : "";
      if (!entryId) {
        sendJson(res, 400, { error: "Field 'entryId' is required" });
        return;
      }
      await session.agent.checkout(entryId);
      sendJson(res, 200, {
        sessionId: session.id,
        leafId: session.agent.getLeafId(),
        messageCount: session.agent.getMessages().length,
      });
      return;
    }

    if (req.method === "POST" && action === "compact") {
      const entry = await session.agent.compactNow();
      sendJson(res, 200, {
        sessionId: session.id,
        compacted: entry !== null,
        entry,
        leafId: session.agent.getLeafId(),
        messageCount: session.agent.getMessages().length,
      });
      return;
    }

    if (req.method === "POST" && action === "steer") {
      const body = await readJsonBody(req);
      const text = typeof body["text"] === "string" ? body["text"] : "";
      if (!text.trim()) {
        sendJson(res, 400, { error: "Field 'text' is required" });
        return;
      }
      session.agent.steer(text);
      sendJson(res, 200, { status: "queued", sessionId: session.id });
      return;
    }

    if (req.method === "POST" && action === "abort") {
      session.activeRunController?.abort();
      session.agent.abort();
      session.approvals?.cancelAll();
      sendJson(res, 200, { status: "aborting", sessionId: session.id });
      return;
    }

    if (req.method === "POST" && action === "approve") {
      const body = await readJsonBody(req);
      const approvalId = typeof body["approvalId"] === "string" ? body["approvalId"].trim() : "";
      if (!approvalId) {
        sendJson(res, 400, { error: "Field 'approvalId' is required" });
        return;
      }
      const parsed = parseApprovalDecision(body);
      if (!parsed.ok) {
        sendJson(res, 400, { error: parsed.error });
        return;
      }
      if (!session.approvals) {
        sendJson(res, 400, { error: "Async approval coordinator is not enabled for this session" });
        return;
      }
      const resolved = session.approvals.resolve(approvalId, parsed.decision);
      if (!resolved) {
        sendJson(res, 404, { error: `No pending approval found for id "${approvalId}"` });
        return;
      }
      sendJson(res, 200, {
        status: "resolved",
        sessionId: session.id,
        approvalId,
        outcome: parsed.decision,
        approved: parsed.decision !== "deny",
      });
      return;
    }

    if (req.method === "POST" && action === "run") {
      const body = await readJsonBody(req);
      const prompt = typeof body["prompt"] === "string" ? body["prompt"] : "";
      if (!prompt.trim()) {
        sendJson(res, 400, { error: "Field 'prompt' is required" });
        return;
      }
      if (session.activeRunController !== null) {
        sendJson(res, 409, {
          error: `Session "${session.id}" already has an active run; use /steer or /abort`,
        });
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.flushHeaders?.();

      const controller = new AbortController();
      session.activeRunController = controller;

      const onClose = (): void => {
        if (!res.writableEnded) {
          controller.abort();
        }
      };
      res.on("close", onClose);

      const unsubscribeApprovals = session.approvals?.subscribe((approvalEvent) => {
        writeSseEvent(res, approvalEvent);
      });

      try {
        for await (const event of session.agent.run(prompt, controller.signal)) {
          if (res.writableEnded) break;
          writeSseEvent(res, event);
        }
      } finally {
        unsubscribeApprovals?.();
        res.off("close", onClose);
        if (session.activeRunController === controller) {
          session.activeRunController = null;
        }
        if (!res.writableEnded) {
          res.end();
        }
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    try {
      if (req.method === "GET" && url.pathname === "/") {
        const accept = req.headers.accept ?? "";
        if (accept.includes("application/json") && !accept.includes("text/html")) {
          sendJson(res, 200, {
            name: "Tau Headless Control Plane",
            mode: sessionManager ? "multi-session" : "single-session",
            endpoints: [
              "GET  /health",
              "GET  /sessions",
              "POST /sessions                  { id?: string }",
              "GET  /sessions/:id/messages",
              "GET  /sessions/:id/tree",
              "POST /sessions/:id/checkout     { entryId: string }",
              "POST /sessions/:id/compact",
              "POST /sessions/:id/run          { prompt: string } (SSE)",
              "POST /sessions/:id/approve      { approvalId, approved|outcome }",
              "POST /sessions/:id/steer        { text: string }",
              "POST /sessions/:id/abort",
            ],
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(INDEX_HTML);
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        if (sessionManager) {
          const sessions = sessionManager.listSessions();
          const defaultSess = sessionManager.getSession("default");
          sendJson(res, 200, {
            status: "ok",
            mode: "multi-session",
            sessionCount: sessions.length,
            leafId: defaultSess?.agent.getLeafId() ?? null,
          });
        } else {
          sendJson(res, 200, {
            status: "ok",
            mode: "single-session",
            sessionCount: 1,
            leafId: singleHandle?.agent.getLeafId() ?? null,
          });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/sessions") {
        const sessions = sessionManager
          ? sessionManager.listSessions()
          : singleHandle
            ? [summarizeHandle(singleHandle)]
            : [];
        sendJson(res, 200, { sessions });
        return;
      }

      if (req.method === "POST" && url.pathname === "/sessions") {
        if (!sessionManager) {
          sendJson(res, 400, {
            error: "Multi-session mode is not enabled on this server instance",
          });
          return;
        }
        const body = await readJsonBody(req);
        const requestedId = typeof body["id"] === "string" ? body["id"] : undefined;
        try {
          const created: ManagedSession = await sessionManager.createSession(requestedId);
          sendJson(res, 201, { session: summarizeHandle(created) });
        } catch (err) {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const sessionMatch = SESSION_ROUTE_RE.exec(url.pathname);
      if (sessionMatch && sessionMatch[1] && sessionMatch[2]) {
        const session = await resolveSessionById(sessionMatch[1]);
        if (!session) {
          sendJson(res, 404, { error: `Session "${sessionMatch[1]}" not found` });
          return;
        }
        await handleSessionAction(req, res, session, sessionMatch[2]);
        return;
      }

      // Legacy single-session shortcuts mapped to the default session
      const legacyAction = url.pathname.slice(1);
      if (
        legacyAction === "messages" ||
        legacyAction === "tree" ||
        legacyAction === "checkout" ||
        legacyAction === "compact" ||
        legacyAction === "run" ||
        legacyAction === "approve" ||
        legacyAction === "steer" ||
        legacyAction === "abort"
      ) {
        const defaultSession = await resolveDefaultSession();
        await handleSessionAction(req, res, defaultSession, legacyAction);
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
  };
}

export function createTauServer(options: TauServerOptions): Server {
  const handler = createTauRequestHandler(options);
  return createServer((req, res) => {
    void handler(req, res);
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
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64' fill='none'%3E%3Crect x='2' y='2' width='60' height='60' rx='14' fill='%2309090b' stroke='%2327272a' stroke-width='2'/%3E%3Cg transform='translate(8 8) scale(0.75)'%3E%3Cpath d='M9.5 13H24.4L21.4 22H9.5Z' fill='%23fafafa'/%3E%3Cpath d='M28.7 13H54.5V22H35.5V39.5A5.5 5.5 0 0 0 41 45H48.5V54H41A14.5 14.5 0 0 1 26.5 39.5V22H25.7Z' fill='%23fafafa'/%3E%3C/g%3E%3C/svg%3E" />
  <title>Tau Control Plane Console</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0f172a; color: #e2e8f0; margin: 0; padding: 18px; }
    .shell { max-width: 1180px; margin: 0 auto; display: grid; grid-template-columns: 280px 1fr; gap: 16px; }
    header { grid-column: 1 / -1; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    h1 { font-size: 18px; color: #38bdf8; margin: 0; }
    .meta { color: #94a3b8; font-size: 12px; }
    .card { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 12px; }
    .row { display: flex; gap: 8px; margin-bottom: 10px; align-items: center; }
    select, input { padding: 7px 10px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; font-family: inherit; font-size: 13px; }
    input { flex: 1; }
    button { padding: 7px 12px; border-radius: 6px; border: 0; background: #0284c7; color: #fff; cursor: pointer; font-family: inherit; font-size: 12px; }
    button.ok { background: #16a34a; }
    button.warn { background: #dc2626; }
    button.sec { background: #334155; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    pre#out { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 12px; min-height: 360px; max-height: 58vh; overflow: auto; white-space: pre-wrap; word-break: break-word; line-height: 1.5; margin: 0 0 10px 0; font-size: 13px; }
    .approval-bar { display: none; background: #1e1b4b; border: 1px solid #f59e0b; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
    .approval-bar.active { display: block; }
    .approval-title { color: #fbbf24; font-weight: 700; margin-bottom: 4px; font-size: 13px; }
    .approval-details { color: #cbd5e1; font-size: 12px; white-space: pre-wrap; margin: 6px 0 8px 0; max-height: 120px; overflow: auto; }
    .tree-list { list-style: none; padding: 0; margin: 8px 0 0 0; max-height: 62vh; overflow: auto; font-size: 12px; }
    .tree-item { padding: 6px; border-radius: 6px; border: 1px solid transparent; margin-bottom: 4px; cursor: pointer; display: flex; flex-direction: column; gap: 2px; }
    .tree-item:hover { background: #1e293b; }
    .tree-item.active { border-color: #38bdf8; background: #0c4a6e33; }
    .tree-id { color: #38bdf8; font-weight: 700; }
    .tree-preview { color: #94a3b8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @media (max-width: 820px) { .shell { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div style="display:flex;align-items:center;gap:10px;">
        <svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 64 64" fill="none" style="flex-shrink:0;">
          <rect x="2" y="2" width="60" height="60" rx="14" fill="#09090b" stroke="#334155" stroke-width="2"/>
          <g transform="translate(8 8) scale(0.75)">
            <path d="M 9.5 13 H 24.4 L 21.4 22 H 9.5 Z" fill="#fafafa"/>
            <path d="M 28.7 13 H 54.5 V 22 H 35.5 V 39.5 A 5.5 5.5 0 0 0 41 45 H 48.5 V 54 H 41 A 14.5 14.5 0 0 1 26.5 39.5 V 22 H 25.7 Z" fill="#fafafa"/>
          </g>
        </svg>
        <div>
          <h1>Tau Control Plane Console (τ = 2π)</h1>
          <div class="meta">Multi-session JSONL tree · Live SSE · Async HITL Approval · Steering</div>
        </div>
      </div>
      <div class="row" style="margin:0;">
        <select id="sessionSelect"></select>
        <button id="newSession" class="ok">+ New Session</button>
        <button id="compactBtn" class="sec">Compact</button>
        <button id="refreshBtn" class="sec">Refresh</button>
      </div>
    </header>

    <aside class="card">
      <div style="font-size:13px;color:#38bdf8;font-weight:700;">Session Tree</div>
      <div id="treeMeta" class="meta">leaf: none</div>
      <ul id="treeList" class="tree-list"></ul>
    </aside>

    <main>
      <div id="approvalBar" class="approval-bar">
        <div id="approvalTitle" class="approval-title"></div>
        <div id="approvalReason" class="meta"></div>
        <div id="approvalDetails" class="approval-details"></div>
        <div class="row" style="margin:0;">
          <button id="approveOnce" class="ok">Allow Once</button>
          <button id="approveSession" class="sec" style="display:none;">Allow Session</button>
          <button id="approveDeny" class="warn">Deny</button>
        </div>
      </div>

      <pre id="out"></pre>

      <div class="row">
        <input id="prompt" placeholder="输入 prompt，例如：用 glob 列出 src/ 下的文件" />
        <button id="send">Run (SSE)</button>
        <button id="abort" class="warn">Abort</button>
      </div>
      <div class="row">
        <input id="steerInput" placeholder="运行中纠偏指令（Steering）..." />
        <button id="steerBtn" class="sec">Steer</button>
      </div>
    </main>
  </div>

  <script>
    const out = document.getElementById("out");
    const promptEl = document.getElementById("prompt");
    const steerEl = document.getElementById("steerInput");
    const sessionSelect = document.getElementById("sessionSelect");
    const treeList = document.getElementById("treeList");
    const treeMeta = document.getElementById("treeMeta");
    const approvalBar = document.getElementById("approvalBar");
    const approvalTitle = document.getElementById("approvalTitle");
    const approvalReason = document.getElementById("approvalReason");
    const approvalDetails = document.getElementById("approvalDetails");
    const approveSessionBtn = document.getElementById("approveSession");

    let activeSessionId = "default";
    let pendingApproval = null;

    const log = (s) => { out.textContent += s; out.scrollTop = out.scrollHeight; };

    function renderApproval(ev) {
      pendingApproval = ev;
      if (!ev) {
        approvalBar.classList.remove("active");
        return;
      }
      approvalTitle.textContent = "[" + ev.riskLevel.toUpperCase() + " APPROVAL] " + ev.summary;
      approvalReason.textContent = ev.reason;
      approvalDetails.textContent = ev.details || "";
      if (ev.grantKey) {
        approveSessionBtn.style.display = "inline-block";
        approveSessionBtn.textContent = "Allow Session (" + ev.grantKey + ")";
      } else {
        approveSessionBtn.style.display = "none";
      }
      approvalBar.classList.add("active");
    }

    async function sendApproval(outcome) {
      if (!pendingApproval) return;
      const id = pendingApproval.approvalId;
      await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: id, outcome }),
      });
      renderApproval(null);
    }

    document.getElementById("approveOnce").onclick = () => sendApproval("allow_once");
    document.getElementById("approveSession").onclick = () => sendApproval("allow_session");
    document.getElementById("approveDeny").onclick = () => sendApproval("deny");

    async function hydrateSessionMessages(headerLine) {
      const r = await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/messages");
      if (!r.ok) return;
      const data = await r.json();
      out.textContent = headerLine ? headerLine + "\\n" : "";
      for (const msg of (data.messages || [])) {
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        if (msg.role === "user") {
          for (const b of blocks) {
            if (b.type === "text" && b.text) {
              log("\\n> " + b.text + "\\n");
            } else if (b.type === "tool_result") {
              const snippet = String(b.content || "").slice(0, 240);
              const suffix = String(b.content || "").length > 240 ? "..." : "";
              log("[tool_result" + (b.isError ? " error" : "") + "] " + snippet + suffix + "\\n");
            }
          }
        } else if (msg.role === "assistant") {
          for (const b of blocks) {
            if (b.type === "text" && b.text) {
              log(b.text + "\\n");
            } else if (b.type === "tool_use") {
              log("[tool:" + b.name + "] " + JSON.stringify(b.input || {}) + "\\n");
            }
          }
        }
      }
      const pending = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : [];
      renderApproval(pending.length > 0 ? pending[0] : null);
    }

    async function refreshSessions(selectId, opts) {
      const hydrate = Boolean(opts && opts.hydrate);
      const r = await fetch("/sessions");
      const data = await r.json();
      let list = data.sessions || [];
      if (list.length === 0) {
        await fetch("/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "default" }) });
        const r2 = await fetch("/sessions");
        list = (await r2.json()).sessions || [];
      }
      sessionSelect.innerHTML = "";
      for (const s of list) {
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = s.id + " (" + s.messageCount + " msgs)";
        sessionSelect.appendChild(opt);
      }
      if (selectId && list.some((s) => s.id === selectId)) {
        activeSessionId = selectId;
      } else if (!list.some((s) => s.id === activeSessionId) && list[0]) {
        activeSessionId = list[0].id;
      }
      sessionSelect.value = activeSessionId;
      await refreshTree();
      if (hydrate) {
        await hydrateSessionMessages("[session: " + activeSessionId + "]");
      }
    }

    async function refreshTree() {
      const r = await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/tree");
      if (!r.ok) return;
      const data = await r.json();
      treeMeta.textContent = "leaf: " + (data.leafId ? data.leafId.slice(0, 8) : "none") + " · " + (data.entries || []).length + " entries";
      treeList.innerHTML = "";
      for (const e of (data.entries || [])) {
        const li = document.createElement("li");
        li.className = "tree-item" + (e.id === data.leafId ? " active" : "");
        const preview = e.type === "message"
          ? e.message.role + ": " + (e.message.content || []).map((b) => b.type === "text" ? b.text : "[" + b.type + "]").join(" ").slice(0, 48)
          : e.type === "compaction" ? "[COMPACTION] " + (e.summary || "").slice(0, 42) : "[LABEL] " + (e.label || "");
        li.innerHTML = '<span class="tree-id">' + (e.id === data.leafId ? "* " : "") + e.id.slice(0, 8) + '</span><span class="tree-preview"></span>';
        li.querySelector(".tree-preview").textContent = preview;
        li.onclick = async () => {
          await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/checkout", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ entryId: e.id }),
          });
          await refreshSessions(activeSessionId, { hydrate: false });
          await hydrateSessionMessages("[checkout " + e.id.slice(0, 8) + " · session: " + activeSessionId + "]");
        };
        treeList.appendChild(li);
      }
    }

    sessionSelect.onchange = async () => {
      activeSessionId = sessionSelect.value;
      await refreshTree();
      await hydrateSessionMessages("[switched to session: " + activeSessionId + "]");
    };

    document.getElementById("newSession").onclick = async () => {
      const r = await fetch("/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const data = await r.json();
      if (data.session) {
        await refreshSessions(data.session.id, { hydrate: false });
        out.textContent = "[created session: " + data.session.id + "]\\n";
        renderApproval(null);
      }
    };

    document.getElementById("compactBtn").onclick = async () => {
      const r = await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/compact", { method: "POST" });
      const info = await r.text();
      await refreshSessions(activeSessionId, { hydrate: false });
      await hydrateSessionMessages("[compact] " + info);
    };

    document.getElementById("refreshBtn").onclick = () => refreshSessions(activeSessionId, { hydrate: true });

    document.getElementById("abort").onclick = async () => {
      const r = await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/abort", { method: "POST" });
      log("\\n[abort] " + await r.text() + "\\n");
      renderApproval(null);
    };

    document.getElementById("steerBtn").onclick = async () => {
      const text = steerEl.value.trim();
      if (!text) return;
      steerEl.value = "";
      const r = await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      log("\\n[steer] " + await r.text() + "\\n");
    };

    document.getElementById("send").onclick = async () => {
      const prompt = promptEl.value.trim();
      if (!prompt) return;
      promptEl.value = "";
      log("\\n> " + prompt + "\\n");
      const res = await fetch("/sessions/" + encodeURIComponent(activeSessionId) + "/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
      if (!res.ok) {
        log("[error " + res.status + "] " + await res.text() + "\\n");
        return;
      }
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
          else if (ev.type === "tool_progress") log(ev.chunk);
          else if (ev.type === "tool_end") log("[tool:" + ev.name + " done " + ev.durationMs + "ms" + (ev.result.isError ? " (error)" : "") + "]\\n");
          else if (ev.type === "approval_required") {
            log("\\n[approval required: " + ev.summary + "]\\n");
            renderApproval(ev);
          }
          else if (ev.type === "approval_resolved") {
            log("[approval resolved: " + ev.outcome + "]\\n");
            if (pendingApproval && pendingApproval.approvalId === ev.approvalId) renderApproval(null);
          }
          else if (ev.type === "turn_end") log("\\n[" + ev.reason + "]\\n");
        }
      }
      await refreshSessions(activeSessionId);
    };

    promptEl.addEventListener("keydown", (e) => { if (e.key === "Enter") document.getElementById("send").click(); });
    steerEl.addEventListener("keydown", (e) => { if (e.key === "Enter") document.getElementById("steerBtn").click(); });
    refreshSessions("default", { hydrate: true });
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
      "You are Tau headless control plane agent. You have access to read, glob, grep, write, edit, bash, and delegate_explore tools. Safety policy: Fail-Closed async approval is active; physical file deletion is permanently forbidden.";
    const systemPrompt = composeSystemPrompt({
      basePrompt,
      projectContext,
      skillsIndex: skillRegistry.buildPromptIndex(),
    });

    const sessionManager = new SessionManager({
      cwd,
      createAgent: ({ sessionStore, onApproval }) =>
        new TauAgent({
          provider,
          model,
          cwd,
          tools: serverTools,
          sessionStore,
          compactor: new SessionCompactor({ provider, model }),
          extensions,
          security: { onApproval },
          systemPrompt,
        }),
    });

    await sessionManager.getOrCreateDefaultSession();

    const server = createTauServer({ sessionManager });
    const shutdown = (): void => {
      sessionManager.disposeAll();
      void mcpManager.closeAll().finally(() => {
        extensionManager.unloadAll();
        server.close(() => process.exit(0));
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    server.listen(port, "127.0.0.1", () => {
      console.log(
        `Tau headless control plane listening on http://127.0.0.1:${port} (multi-session, async HITL, bash executor: ${executor.name}, mcp: ${mcpManager.list().length})`
      );
    });
  })();
}
