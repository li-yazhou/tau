import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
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
  readonly leafId: string | null;
  readonly messageCount: number;
  readonly pendingApprovals: number;
  readonly running: boolean;
  readonly loaded: boolean;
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
      byId.set(id, {
        id,
        leafId: session.agent.getLeafId(),
        messageCount: session.agent.getMessages().length,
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
          byId.set(id, {
            id,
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

    return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
