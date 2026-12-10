import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Message } from "@tau/ai";
import {
  JsonlSessionStore,
  SessionTracer,
  type ApprovalHandler,
  type TauAgent,
} from "@tau/core";
import {
  ApprovalCoordinator,
  type ApprovalCoordinatorOptions,
} from "./approval-coordinator.js";

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_SESSION_ID = "default";

export interface SessionSummary {
  readonly id: string;
  readonly title?: string;
  readonly updatedAt?: number;
  readonly leafId: string | null;
  readonly messageCount: number;
  readonly pendingApprovals: number;
  readonly running: boolean;
  readonly loaded: boolean;
}

const MAX_TITLE_CHARS = 36;
const PEEK_SESSION_BYTES = 4096;

function normalizeTitleSnippet(raw: string): string | undefined {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.startsWith("[Conversation summary up to entry")) {
    return undefined;
  }
  return cleaned.length > MAX_TITLE_CHARS
    ? `${cleaned.slice(0, MAX_TITLE_CHARS)}…`
    : cleaned;
}

export function extractSessionTitle(messages: readonly Message[]): string | undefined {
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const text = msg.content
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join(" ");
    const title = normalizeTitleSnippet(text);
    if (title) return title;
  }
  return undefined;
}

function peekUnloadedSessionMeta(filePath: string): { title?: string; updatedAt?: number } {
  let updatedAt: number | undefined;
  try {
    updatedAt = statSync(filePath).mtimeMs;
  } catch {
    return {};
  }

  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(PEEK_SESSION_BYTES);
    const bytesRead = readSync(fd, buf, 0, PEEK_SESSION_BYTES, 0);
    if (bytesRead <= 0) {
      return { updatedAt };
    }
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as {
          type?: string;
          message?: Message;
        };
        if (parsed.type === "message" && parsed.message?.role === "user") {
          const title = extractSessionTitle([parsed.message]);
          if (title) {
            return { title, updatedAt };
          }
        }
      } catch {
        // Ignore truncated last line within the 4KB peek window
      }
    }
  } catch {
    // Ignore unreadable file
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
  return { updatedAt };
}

export interface ManagedSession {
  readonly id: string;
  readonly createdAt: number;
  readonly sessionPath: string;
  readonly sessionStore: JsonlSessionStore;
  readonly approvals: ApprovalCoordinator;
  readonly tracer: SessionTracer;
  readonly model: string;
  readonly provider: string;
  readonly agent: TauAgent;
  activeRunController: AbortController | null;
}

export interface SessionFactoryParams {
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly sessionStore: JsonlSessionStore;
  readonly approvals: ApprovalCoordinator;
  readonly onApproval: ApprovalHandler;
}

export interface SessionManagerOptions {
  /** Directory storing per-session JSONL files (default: `<cwd>/.tau/sessions`) */
  readonly sessionsDir?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly provider?: string;
  /** Optional JSONL trace output path for per-turn observability (e.g. `.tau/traces.jsonl`) */
  readonly traceFilePath?: string;
  readonly approvalOptions?: ApprovalCoordinatorOptions;
  readonly createAgent: (params: SessionFactoryParams) => TauAgent | Promise<TauAgent>;
}

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

/**
 * Manages isolated multi-session TauAgent instances backed by `.tau/sessions/<id>.jsonl`,
 * each with its own JsonlSessionStore, ApprovalCoordinator, and SessionGrantStore.
 */
export class SessionManager {
  private readonly cwd: string;
  private readonly sessionsDir: string;
  private readonly model: string;
  private readonly provider: string;
  private readonly traceFilePath?: string;
  private readonly approvalOptions: ApprovalCoordinatorOptions;
  private readonly createAgent: SessionManagerOptions["createAgent"];
  private readonly sessions = new Map<string, ManagedSession>();

  constructor(options: SessionManagerOptions) {
    const cwd = resolve(options.cwd ?? process.cwd());
    this.cwd = cwd;
    this.sessionsDir = options.sessionsDir
      ? resolve(cwd, options.sessionsDir)
      : join(cwd, ".tau", "sessions");
    this.model = options.model ?? "unknown";
    this.provider = options.provider ?? "unknown";
    if (options.traceFilePath) {
      this.traceFilePath = resolve(cwd, options.traceFilePath);
    }
    this.approvalOptions = options.approvalOptions ?? {};
    this.createAgent = options.createAgent;
  }

  getCwd(): string {
    return this.cwd;
  }

  getRuntimeMeta(): { readonly cwd: string; readonly model: string; readonly provider: string } {
    return { cwd: this.cwd, model: this.model, provider: this.provider };
  }

  getSessionsDir(): string {
    return this.sessionsDir;
  }

  async createSession(requestedId?: string): Promise<ManagedSession> {
    const sessionId =
      requestedId && requestedId.trim().length > 0
        ? requestedId.trim()
        : `sess_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    if (!isValidSessionId(sessionId)) {
      throw new Error(
        `Invalid sessionId "${sessionId}": must match ${SESSION_ID_PATTERN.source}`
      );
    }

    const existing = this.sessions.get(sessionId);
    if (existing) {
      throw new Error(`Session "${sessionId}" already exists`);
    }

    return this.hydrateSession(sessionId);
  }

  getSession(sessionId: string): ManagedSession | undefined {
    return this.sessions.get(sessionId);
  }

  async getOrLoadSession(sessionId: string): Promise<ManagedSession | undefined> {
    if (!isValidSessionId(sessionId)) {
      return undefined;
    }
    const loaded = this.sessions.get(sessionId);
    if (loaded) {
      return loaded;
    }

    const candidatePath = join(this.sessionsDir, `${sessionId}.jsonl`);
    if (!existsSync(candidatePath)) {
      return undefined;
    }

    return this.hydrateSession(sessionId);
  }

  async getOrCreateDefaultSession(): Promise<ManagedSession> {
    const existing = await this.getOrLoadSession(DEFAULT_SESSION_ID);
    if (existing) {
      return existing;
    }
    return this.createSession(DEFAULT_SESSION_ID);
  }

  listSessions(): SessionSummary[] {
    const byId = new Map<string, SessionSummary>();

    for (const [id, session] of this.sessions.entries()) {
      const messages = session.agent.getMessages();
      const title = extractSessionTitle(messages);
      const lastTimestamp = messages.at(-1)?.timestamp;
      const updatedAt = lastTimestamp ?? session.createdAt;
      byId.set(id, {
        id,
        ...(title ? { title } : {}),
        updatedAt,
        leafId: session.agent.getLeafId(),
        messageCount: messages.length,
        pendingApprovals: session.approvals.pendingCount,
        running: session.activeRunController !== null,
        loaded: true,
      });
    }

    if (existsSync(this.sessionsDir)) {
      try {
        for (const entry of readdirSync(this.sessionsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
          const id = entry.name.slice(0, -".jsonl".length);
          if (!isValidSessionId(id) || byId.has(id)) continue;
          const meta = peekUnloadedSessionMeta(join(this.sessionsDir, entry.name));
          byId.set(id, {
            id,
            ...(meta.title ? { title: meta.title } : {}),
            ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
            leafId: null,
            messageCount: 0,
            pendingApprovals: 0,
            running: false,
            loaded: false,
          });
        }
      } catch {
        // Ignore unreadable sessionsDir
      }
    }

    return [...byId.values()].sort((a, b) => {
      const timeDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  disposeAll(): void {
    for (const session of this.sessions.values()) {
      session.activeRunController?.abort();
      session.agent.abort();
      session.approvals.cancelAll();
    }
  }

  private async hydrateSession(sessionId: string): Promise<ManagedSession> {
    const sessionPath = join(this.sessionsDir, `${sessionId}.jsonl`);
    const sessionStore = new JsonlSessionStore(sessionPath);
    const approvals = new ApprovalCoordinator(this.approvalOptions);
    const onApproval = approvals.createApprovalHandler();

    const agent = await this.createAgent({
      sessionId,
      sessionPath,
      sessionStore,
      approvals,
      onApproval,
    });
    await agent.loadSession();

    const tracer = new SessionTracer({
      sessionId,
      model: this.model,
      ...(this.traceFilePath ? { traceFilePath: this.traceFilePath } : {}),
    });

    const managed: ManagedSession = {
      id: sessionId,
      createdAt: Date.now(),
      sessionPath,
      sessionStore,
      approvals,
      tracer,
      model: this.model,
      provider: this.provider,
      agent,
      activeRunController: null,
    };
    this.sessions.set(sessionId, managed);
    return managed;
  }
}
