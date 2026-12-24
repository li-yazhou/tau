import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { Hono, type Context } from "hono";
import type { ImageBlock, UserInputBlock } from "@tau/ai";
import {
  composeSystemPromptWithSections,
  getTauErrorCode,
  isValidAttachmentId,
  listBackups,
  loadProjectContext,
  mimeTypeFromAttachmentId,
  restoreBackup,
  SessionTracer,
  stripImageDataFromMessages,
  TAU_VERSION,
  TauAgent,
  warmupBashAstParser,
  type AgentEvent,
  type AgentPrompt,
  type ApprovalOutcome,
  type AttachmentStore,
  type ExecutionMode,
  type JsonlSessionStore,
} from "@tau/core";
import {
  createAskUserTool,
  createTodoWriteTool,
  createToolResultExternalizer,
  discoverSkills,
  extractSessionTitle,
  MAX_IMAGES_PER_PROMPT,
  resolveRuntimeConfig,
  SessionManager,
  type ApprovalCoordinator,
  type AskUserCoordinator,
  type ManagedSession,
  type ModelRegistry,
  type SessionSummary,
  type TodoStore,
} from "@tau/agent";
import { resolveTauRepoRoot, resolveWebDistDir } from "../runtime-paths.js";
import {
  createStandardToolSet,
  createSurfaceCompactor,
  createSurfaceExtensionsAndMcp,
} from "../surface-runtime.js";
import {
  SessionEventBus,
  type SessionSnapshot,
  type SessionSseEnvelope,
  type SessionUpdatePayload,
} from "./event-bus.js";
import {
  formatSseComment,
  formatSseFrame,
  invokeAppWithMinimalNodeStream,
  MIME_TYPES,
  parseApprovalDecision,
  readJsonBodySafe,
  resolveStaticAsset,
  WEBUI_NOT_BUILT_HTML,
} from "./server-http-utils.js";

const DEFAULT_WEB_DIST_DIR = resolveWebDistDir();
const SSE_KEEPALIVE_MS = 15_000;
const WEBUI_APPROVAL_TIMEOUT_MS = 300_000;

export type TauServerOptions = (
  | {
      readonly sessionManager: SessionManager;
      readonly agent?: never;
      readonly sessionStore?: never;
      readonly approvals?: never;
      readonly askUser?: never;
      readonly todos?: never;
    }
  | {
      readonly agent: TauAgent;
      readonly sessionStore?: JsonlSessionStore;
      readonly approvals?: ApprovalCoordinator;
      readonly askUser?: AskUserCoordinator;
      readonly todos?: TodoStore;
      readonly sessionManager?: never;
    }
) & {
  /** Optional override for static WebUI dist directory (defaults to `packages/web/dist`) */
  readonly webDistDir?: string;
  /** Optional runtime metadata override for single-agent mode */
  readonly model?: string;
  readonly provider?: string;
  readonly cwd?: string;
  /** Optional SSE keep-alive interval in ms (default: 15000) */
  readonly keepAliveMs?: number;
  /** Optional ModelRegistry override (defaults to `sessionManager.getModels()`) */
  readonly models?: ModelRegistry;
  /** Optional AttachmentStore override (defaults to `sessionManager.getAttachments()`) */
  readonly attachments?: AttachmentStore;
};

interface SessionHandle {
  readonly id: string;
  readonly agent: TauAgent;
  readonly sessionStore?: JsonlSessionStore;
  readonly approvals?: ApprovalCoordinator;
  readonly askUser?: AskUserCoordinator;
  readonly todos?: TodoStore;
  readonly tracer: SessionTracer;
  model: string;
  provider: string;
  activeRunController: AbortController | null;
}

function summarizeHandle(handle: SessionHandle): SessionSummary {
  const messages = handle.agent.getMessages();
  const title = extractSessionTitle(messages);
  const updatedAt = messages.at(-1)?.timestamp ?? Date.now();
  return {
    id: handle.id,
    ...(title ? { title } : {}),
    updatedAt,
    leafId: handle.agent.getLeafId(),
    messageCount: messages.length,
    pendingApprovals: handle.approvals?.pendingCount ?? 0,
    running: handle.activeRunController !== null,
    loaded: true,
  };
}

/**
 * Creates the Hono application for Tau's Headless HTTP/SSE Control Plane.
 * Supports multi-session (`sessionManager`) and single-agent (`agent`) modes,
 * Snapshot-First persistent SSE (`/sessions/:id/events`), async + sync `/run`,
 * `/followup`, `/steer`, `/stats`, and static hosting of `packages/web/dist`.
 */
export function createTauApp(options: TauServerOptions): Hono {
  void warmupBashAstParser().catch(() => {});
  const sessionManager = "sessionManager" in options ? options.sessionManager : undefined;
  const models = options.models ?? sessionManager?.getModels();
  const attachments = options.attachments ?? sessionManager?.getAttachments();
  const webDistDir = options.webDistDir ?? DEFAULT_WEB_DIST_DIR;
  const keepAliveMs = options.keepAliveMs ?? SSE_KEEPALIVE_MS;
  const runtimeMeta = sessionManager
    ? sessionManager.getRuntimeMeta()
    : {
        cwd: options.cwd ?? process.cwd(),
        model: options.model ?? "unknown",
        provider: options.provider ?? "unknown",
      };

  const singleHandle: SessionHandle | undefined =
    "agent" in options && options.agent
      ? {
          id: "default",
          agent: options.agent,
          ...(options.sessionStore ? { sessionStore: options.sessionStore } : {}),
          ...(options.approvals ? { approvals: options.approvals } : {}),
          ...(options.askUser ? { askUser: options.askUser } : {}),
          ...(options.todos ? { todos: options.todos } : {}),
          tracer: new SessionTracer({ sessionId: "default", model: runtimeMeta.model }),
          model: runtimeMeta.model,
          provider: runtimeMeta.provider,
          activeRunController: null,
        }
      : undefined;

  const eventBus = new SessionEventBus();

  const resolveDefaultSession = async (): Promise<SessionHandle> => {
    if (sessionManager) {
      return sessionManager.getOrCreateDefaultSession();
    }
    return singleHandle!;
  };

  const resolveSessionById = async (rawId: string): Promise<SessionHandle | undefined> => {
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return undefined;
    }
    if (sessionManager) {
      return sessionManager.getOrLoadSession(id);
    }
    if (singleHandle && id === singleHandle.id) {
      return singleHandle;
    }
    return undefined;
  };

  const buildSessionUpdate = async (session: SessionHandle): Promise<SessionUpdatePayload> => {
    const tree = session.sessionStore ? await session.sessionStore.getAll() : [];
    const modelState = session.agent.getModelState();
    const model = modelState.model || session.model;
    const provider =
      session.provider && session.provider !== "unknown" ? session.provider : modelState.provider;
    return {
      running: session.activeRunController !== null,
      mode: session.agent.getMode(),
      leafId: session.agent.getLeafId(),
      model,
      provider,
      ...(modelState.profile !== undefined ? { profile: modelState.profile } : {}),
      ...(modelState.reasoningEffort !== undefined
        ? { reasoningEffort: modelState.reasoningEffort }
        : {}),
      ...(modelState.supportsImages !== undefined
        ? { supportsImages: modelState.supportsImages }
        : {}),
      messages: stripImageDataFromMessages(session.agent.getMessages()),
      tree,
      grants: [...session.agent.listSessionGrants()],
      todos: [...(session.todos?.getItems() ?? [])],
      stats: session.tracer.getStats(),
    };
  };

  const buildSessionSnapshot = async (session: SessionHandle): Promise<SessionSnapshot> => {
    const update = await buildSessionUpdate(session);
    return {
      sessionId: session.id,
      running: update.running,
      mode: update.mode,
      leafId: update.leafId,
      model: update.model,
      provider: update.provider,
      ...(update.profile !== undefined ? { profile: update.profile } : {}),
      ...(update.reasoningEffort !== undefined ? { reasoningEffort: update.reasoningEffort } : {}),
      ...(update.supportsImages !== undefined ? { supportsImages: update.supportsImages } : {}),
      ...(models ? { profiles: models.listProfiles() } : {}),
      cwd: runtimeMeta.cwd,
      messages: update.messages,
      tree: update.tree,
      pendingApprovals: session.approvals?.listPending() ?? [],
      pendingQuestions: session.askUser?.listPending() ?? [],
      todos: update.todos,
      grants: update.grants,
      stats: update.stats,
      liveActivity: eventBus.getLiveActivity(session.id),
    };
  };

  const broadcastSessionUpdated = async (session: SessionHandle): Promise<void> => {
    if (eventBus.subscriberCount(session.id) === 0) return;
    const data = await buildSessionUpdate(session);
    eventBus.publish(session.id, { type: "session_updated", data });
  };

  const startSessionRun = (
    session: SessionHandle,
    prompt: AgentPrompt,
    onDirectEvent?: (event: AgentEvent) => void
  ): { controller: AbortController; completion: Promise<void> } => {
    const controller = new AbortController();
    session.activeRunController = controller;

    const unsubscribeApprovals = session.approvals?.subscribe((approvalEvent) => {
      onDirectEvent?.(approvalEvent);
      eventBus.publish(session.id, { type: "agent_event", event: approvalEvent });
      if (approvalEvent.type === "approval_resolved" && approvalEvent.outcome === "allow_session") {
        // Defer one microtask so TauAgent records the grant before broadcasting snapshot update
        queueMicrotask(() => {
          void broadcastSessionUpdated(session);
        });
      }
    });

    const unsubscribeAskUser = session.askUser?.subscribe((askEvent) => {
      onDirectEvent?.(askEvent);
      eventBus.publish(session.id, { type: "agent_event", event: askEvent });
    });

    const unsubscribeTodos = session.todos?.subscribe(() => {
      void broadcastSessionUpdated(session);
    });

    const completion = (async () => {
      try {
        for await (const event of session.agent.run(prompt, controller.signal)) {
          session.tracer.observe(event);
          eventBus.trackAgentEvent(session.id, event);
          onDirectEvent?.(event);
          eventBus.publish(session.id, { type: "agent_event", event });

          if (event.type === "llm_event" && event.event.type === "error") {
            const errObj = event.event.error;
            const message =
              errObj instanceof Error ? errObj.message : String(errObj);
            const code = getTauErrorCode(errObj);
            eventBus.publish(session.id, {
              type: "error",
              message,
              ...(code ? { code } : {}),
            });
          }

          if (event.type === "turn_start") {
            await broadcastSessionUpdated(session);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = getTauErrorCode(err);
        eventBus.publish(session.id, {
          type: "error",
          message,
          ...(code ? { code } : {}),
        });
      } finally {
        unsubscribeApprovals?.();
        unsubscribeAskUser?.();
        unsubscribeTodos?.();
        eventBus.clearLiveActivity(session.id);
        if (session.activeRunController === controller) {
          session.activeRunController = null;
        }
        await broadcastSessionUpdated(session);
      }
    })();

    return { controller, completion };
  };

  const handleSessionAction = async (
    c: Context,
    session: SessionHandle,
    action: string
  ): Promise<Response> => {
    const method = c.req.method;

    if (method === "GET" && action === "events") {
      // Subscribe before awaiting the async snapshot disk read so live events emitted
      // during snapshot construction are buffered and delivered without gaps.
      const buffered: SessionSseEnvelope[] = [];
      let snapshotSent = false;
      let enqueueLive: ((envelope: SessionSseEnvelope) => void) | null = null;
      let earlyUnsub: (() => void) | null = eventBus.subscribe(session.id, (envelope) => {
        if (snapshotSent && enqueueLive) {
          enqueueLive(envelope);
        } else {
          buffered.push(envelope);
        }
      });

      let snapshot: SessionSnapshot;
      try {
        snapshot = await buildSessionSnapshot(session);
      } catch (err) {
        earlyUnsub?.();
        earlyUnsub = null;
        throw err;
      }

      let keepAliveTimer: NodeJS.Timeout | null = null;

      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          const safeEnqueue = (chunk: Uint8Array): void => {
            try {
              streamController.enqueue(chunk);
            } catch {
              cleanup();
            }
          };

          const cleanup = (): void => {
            if (keepAliveTimer) {
              clearInterval(keepAliveTimer);
              keepAliveTimer = null;
            }
            if (earlyUnsub) {
              earlyUnsub();
              earlyUnsub = null;
            }
            enqueueLive = null;
          };

          const initial: SessionSseEnvelope = { type: "snapshot", data: snapshot };
          safeEnqueue(formatSseFrame("snapshot", initial));

          enqueueLive = (envelope: SessionSseEnvelope): void => {
            safeEnqueue(formatSseFrame(envelope.type, envelope));
          };
          snapshotSent = true;
          for (const queued of buffered) {
            enqueueLive(queued);
          }
          buffered.length = 0;

          if (keepAliveMs > 0) {
            keepAliveTimer = setInterval(() => {
              safeEnqueue(formatSseComment("keep-alive"));
            }, keepAliveMs);
            keepAliveTimer.unref?.();
          }

          c.req.raw.signal?.addEventListener(
            "abort",
            () => {
              cleanup();
              try {
                streamController.close();
              } catch {
                // Already closed
              }
            },
            { once: true }
          );
        },
        cancel() {
          if (keepAliveTimer) {
            clearInterval(keepAliveTimer);
            keepAliveTimer = null;
          }
          if (earlyUnsub) {
            earlyUnsub();
            earlyUnsub = null;
          }
          enqueueLive = null;
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    if (method === "GET" && action === "messages") {
      return c.json({
        sessionId: session.id,
        leafId: session.agent.getLeafId(),
        messages: stripImageDataFromMessages(session.agent.getMessages()),
        pendingApprovals: session.approvals?.listPending() ?? [],
      });
    }

    if (method === "GET" && action === "tree") {
      const entries = session.sessionStore ? await session.sessionStore.getAll() : [];
      return c.json({
        sessionId: session.id,
        leafId: session.agent.getLeafId(),
        entries,
      });
    }

    if (method === "GET" && action === "stats") {
      const modelState = session.agent.getModelState();
      return c.json({
        sessionId: session.id,
        model: modelState.model || session.model,
        provider:
          session.provider && session.provider !== "unknown" ? session.provider : modelState.provider,
        ...(modelState.profile !== undefined ? { profile: modelState.profile } : {}),
        stats: session.tracer.getStats(),
        turns: session.tracer.getTurns(),
      });
    }

    if (method === "GET" && action === "context") {
      const modelState = session.agent.getModelState();
      const budget = session.agent.inspectContextBudget(session.tracer);
      return c.json({
        sessionId: session.id,
        model: modelState.model || session.model,
        provider:
          session.provider && session.provider !== "unknown" ? session.provider : modelState.provider,
        ...(modelState.profile !== undefined ? { profile: modelState.profile } : {}),
        ...budget,
      });
    }

    if (method === "GET" && action === "mode") {
      return c.json({
        sessionId: session.id,
        mode: session.agent.getMode(),
      });
    }

    if (method === "POST" && action === "mode") {
      if (session.activeRunController !== null || session.agent.isRunning()) {
        return c.json(
          { error: `Session "${session.id}" has an active run; switch mode between turns` },
          409
        );
      }
      const body = await readJsonBodySafe(c);
      const rawMode = typeof body["mode"] === "string" ? body["mode"].trim().toLowerCase() : "";
      if (rawMode !== "code" && rawMode !== "plan") {
        return c.json({ error: 'Field "mode" must be "code" or "plan"' }, 400);
      }
      const nextMode: ExecutionMode = rawMode;
      session.agent.setMode(nextMode);
      await broadcastSessionUpdated(session);
      return c.json({
        sessionId: session.id,
        mode: nextMode,
      });
    }

    if (method === "POST" && action === "model") {
      if (!models) {
        return c.json({ error: "Model switching is not enabled on this server instance" }, 400);
      }
      if (session.activeRunController !== null || session.agent.isRunning()) {
        return c.json(
          { error: `Session "${session.id}" has an active run; switch models between turns` },
          409
        );
      }
      const body = await readJsonBodySafe(c);
      const profileName = typeof body["profile"] === "string" ? body["profile"].trim() : "";
      if (!profileName) {
        return c.json({ error: "Field 'profile' is required" }, 400);
      }
      try {
        if (sessionManager) {
          await sessionManager.switchSessionModel(session as ManagedSession, profileName);
        } else {
          const resolved = models.resolve(profileName);
          await session.agent.switchModel(resolved);
          session.model = resolved.model;
          session.provider = resolved.providerLabel;
          session.tracer.setModel(resolved.model);
        }
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
      await broadcastSessionUpdated(session);
      const modelState = session.agent.getModelState();
      return c.json({
        sessionId: session.id,
        ...modelState,
      });
    }

    if (method === "GET" && action === "grants") {
      return c.json({
        sessionId: session.id,
        grants: [...session.agent.listSessionGrants()],
      });
    }

    if (method === "DELETE" && action === "grants") {
      session.agent.clearSessionGrants();
      await broadcastSessionUpdated(session);
      return c.json({
        sessionId: session.id,
        grants: [],
      });
    }

    if (method === "POST" && action === "checkout") {
      const body = await readJsonBodySafe(c);
      const entryId = typeof body["entryId"] === "string" ? body["entryId"].trim() : "";
      if (!entryId) {
        return c.json({ error: "Field 'entryId' is required" }, 400);
      }
      await session.agent.checkout(entryId);
      await broadcastSessionUpdated(session);
      return c.json({
        sessionId: session.id,
        leafId: session.agent.getLeafId(),
        messageCount: session.agent.getMessages().length,
      });
    }

    if (method === "POST" && action === "compact") {
      const entry = await session.agent.compactNow();
      await broadcastSessionUpdated(session);
      return c.json({
        sessionId: session.id,
        compacted: entry !== null,
        entry,
        leafId: session.agent.getLeafId(),
        messageCount: session.agent.getMessages().length,
      });
    }

    if (method === "POST" && action === "steer") {
      const body = await readJsonBodySafe(c);
      const text = typeof body["text"] === "string" ? body["text"] : "";
      if (!text.trim()) {
        return c.json({ error: "Field 'text' is required" }, 400);
      }
      session.agent.steer(text);
      return c.json({ status: "queued", sessionId: session.id });
    }

    if (method === "POST" && action === "followup") {
      const body = await readJsonBodySafe(c);
      const text = typeof body["text"] === "string" ? body["text"] : "";
      if (!text.trim()) {
        return c.json({ error: "Field 'text' is required" }, 400);
      }
      session.agent.followUp(text);
      return c.json({ status: "queued", sessionId: session.id });
    }

    if (method === "GET" && action === "commands") {
      const extCommands = session.agent.getExtensions()?.getRegisteredCommands() ?? [];
      return c.json({
        sessionId: session.id,
        commands: extCommands.map((cmd) => ({
          name: cmd.name,
          description: cmd.description,
          ...(cmd.usage ? { usage: cmd.usage } : {}),
          source: "extension" as const,
        })),
      });
    }

    if (method === "POST" && action === "commands") {
      const body = await readJsonBodySafe(c);
      const rawName = typeof body["name"] === "string" ? body["name"].trim() : "";
      const args = typeof body["args"] === "string" ? body["args"] : "";
      if (!rawName) {
        return c.json({ error: "Field 'name' is required" }, 400);
      }
      const registry = session.agent.getExtensions();
      const command = registry?.getCommand(rawName);
      if (!registry || !command) {
        return c.json({ error: `Unknown extension command "${rawName}"` }, 404);
      }

      const cmdResult = await registry.executeCommand(
        command.name,
        args,
        session.agent.getCommandContext()
      );
      if (cmdResult.error) {
        return c.json(
          {
            sessionId: session.id,
            command: command.name,
            error: cmdResult.error,
          },
          400
        );
      }

      if (cmdResult.prompt && cmdResult.prompt.trim().length > 0) {
        if (session.activeRunController !== null || session.agent.isRunning()) {
          return c.json(
            {
              error: `Session "${session.id}" already has an active run; use /steer, /followup or /abort`,
            },
            409
          );
        }
        startSessionRun(session, cmdResult.prompt);
        return c.json(
          {
            sessionId: session.id,
            command: command.name,
            ...(cmdResult.output ? { output: cmdResult.output } : {}),
            prompt: cmdResult.prompt,
            dispatched: true,
          },
          202
        );
      }

      return c.json({
        sessionId: session.id,
        command: command.name,
        output: cmdResult.output ?? "",
        dispatched: false,
      });
    }

    if (method === "GET" && action === "todos") {
      return c.json({
        sessionId: session.id,
        todos: [...(session.todos?.getItems() ?? [])],
      });
    }

    if (method === "POST" && action === "ask") {
      if (!session.askUser) {
        return c.json({ error: "Interactive ask_user is not enabled on this session" }, 400);
      }
      const body = await readJsonBodySafe(c);
      const askId = typeof body["askId"] === "string" ? body["askId"].trim() : "";
      if (!askId) {
        return c.json({ error: "Field 'askId' is required" }, 400);
      }
      const cancelled = body["cancelled"] === true;
      const answer = typeof body["answer"] === "string" ? body["answer"] : "";
      const resolved = cancelled
        ? session.askUser.cancel(askId)
        : answer.trim().length > 0
          ? session.askUser.resolve(askId, answer)
          : session.askUser.cancel(askId);
      if (!resolved) {
        return c.json({ error: `Pending question "${askId}" not found or already resolved` }, 404);
      }
      return c.json({
        sessionId: session.id,
        askId,
        cancelled: cancelled || answer.trim().length === 0,
      });
    }

    if (method === "POST" && action === "abort") {
      session.activeRunController?.abort();
      session.agent.abort();
      session.approvals?.cancelAll();
      session.askUser?.cancelAll();
      return c.json({ status: "aborting", sessionId: session.id });
    }

    if (method === "POST" && action === "approve") {
      const body = await readJsonBodySafe(c);
      const approvalId = typeof body["approvalId"] === "string" ? body["approvalId"].trim() : "";
      if (!approvalId) {
        return c.json({ error: "Field 'approvalId' is required" }, 400);
      }
      const parsed = parseApprovalDecision(body);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, 400);
      }
      if (!session.approvals) {
        return c.json(
          { error: "Async approval coordinator is not enabled for this session" },
          400
        );
      }
      const resolved = session.approvals.resolve(approvalId, parsed.decision);
      if (!resolved) {
        return c.json({ error: `No pending approval found for id "${approvalId}"` }, 404);
      }
      return c.json({
        status: "resolved",
        sessionId: session.id,
        approvalId,
        outcome: parsed.decision,
        approved: parsed.decision !== "deny",
      });
    }

    if (method === "POST" && action === "run") {
      const body = await readJsonBodySafe(c);
      const prompt = typeof body["prompt"] === "string" ? body["prompt"] : "";
      const rawImages = body["images"];
      const imageBlocks: ImageBlock[] = [];

      if (rawImages !== undefined) {
        if (!Array.isArray(rawImages)) {
          return c.json({ error: "Field 'images' must be an array" }, 400);
        }
        if (rawImages.length > MAX_IMAGES_PER_PROMPT) {
          return c.json(
            { error: `Too many images (${rawImages.length}); at most ${MAX_IMAGES_PER_PROMPT} per prompt` },
            400
          );
        }
        if (rawImages.length > 0) {
          if (!attachments) {
            return c.json({ error: "Image attachments are not enabled on this server instance" }, 400);
          }
          const modelState = session.agent.getModelState();
          if (modelState.supportsImages === false) {
            return c.json(
              {
                error: `Model "${modelState.model}" is configured without vision support (vision: false); switch to a vision-capable profile or remove the image.`,
              },
              400
            );
          }
          for (const item of rawImages) {
            if (!item || typeof item !== "object" || typeof (item as { data?: unknown }).data !== "string") {
              return c.json({ error: "Each image entry must contain a base64 'data' string" }, 400);
            }
            const name =
              typeof (item as { name?: unknown }).name === "string"
                ? (item as { name: string }).name.trim().slice(0, 120)
                : undefined;
            try {
              imageBlocks.push(
                attachments.saveBase64Image((item as { data: string }).data, name || undefined)
              );
            } catch (err) {
              return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
            }
          }
        }
      }

      if (!prompt.trim() && imageBlocks.length === 0) {
        return c.json({ error: "Field 'prompt' or at least one image is required" }, 400);
      }
      if (session.activeRunController !== null) {
        return c.json(
          {
            error: `Session "${session.id}" already has an active run; use /steer, /followup or /abort`,
          },
          409
        );
      }

      const agentPrompt: AgentPrompt =
        imageBlocks.length === 0
          ? prompt
          : ([
              ...(prompt.trim() ? [{ type: "text" as const, text: prompt }] : []),
              ...imageBlocks,
            ] satisfies UserInputBlock[]);

      if (body["async"] === true) {
        startSessionRun(session, agentPrompt);
        return c.json({ sessionId: session.id, running: true }, 202);
      }

      // Synchronous SSE mode (backward compatible with existing clients & tests)
      let activeController: AbortController | null = null;
      let streamClosed = false;

      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          const { controller, completion } = startSessionRun(session, agentPrompt, (event) => {
            if (streamClosed) return;
            try {
              streamController.enqueue(formatSseFrame(event.type, event));
            } catch {
              streamClosed = true;
              controller.abort();
            }
          });
          activeController = controller;

          c.req.raw.signal?.addEventListener(
            "abort",
            () => {
              if (!streamClosed) {
                streamClosed = true;
                controller.abort();
              }
            },
            { once: true }
          );

          void completion.finally(() => {
            if (!streamClosed) {
              streamClosed = true;
              try {
                streamController.close();
              } catch {
                // Already closed
              }
            }
          });
        },
        cancel() {
          streamClosed = true;
          activeController?.abort();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    return c.json({ error: "Not found" }, 404);
  };

  const app = new Hono();

  app.onError((err, c) => {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  });

  app.get("/health", (c) => {
    if (sessionManager) {
      const sessions = sessionManager.listSessions();
      const defaultSess = sessionManager.getSession("default");
      return c.json({
        status: "ok",
        version: TAU_VERSION,
        mode: "multi-session",
        sessionCount: sessions.length,
        leafId: defaultSess?.agent.getLeafId() ?? null,
        model: runtimeMeta.model,
        provider: runtimeMeta.provider,
        cwd: runtimeMeta.cwd,
      });
    }
    return c.json({
      status: "ok",
      version: TAU_VERSION,
      mode: "single-session",
      sessionCount: 1,
      leafId: singleHandle?.agent.getLeafId() ?? null,
      model: runtimeMeta.model,
      provider: runtimeMeta.provider,
      cwd: runtimeMeta.cwd,
    });
  });

  app.get("/models", (c) => {
    if (!models) {
      return c.json({
        defaultProfile: null,
        routing: {},
        profiles: [],
      });
    }
    const cfg = models.getConfig();
    return c.json({
      defaultProfile: cfg.defaultProfile,
      routing: cfg.routing,
      profiles: models.listProfiles(),
    });
  });

  app.get("/backups", async (c) => {
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 20;
    const backups = await listBackups(runtimeMeta.cwd, limit);
    return c.json({ backups });
  });

  app.post("/backups/undo", async (c) => {
    const body = await readJsonBodySafe(c);
    const id = typeof body["id"] === "string" && body["id"].trim().length > 0
      ? body["id"].trim()
      : undefined;
    try {
      const result = await restoreBackup(runtimeMeta.cwd, id);
      return c.json({
        restoredId: result.restoredId,
        targetPath: result.targetPath,
        restoredFrom: result.restoredFrom,
        ...(result.safetyBackup ? { safetyBackupId: result.safetyBackup.id } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes("No backups found") || msg.includes("not found") ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.get("/attachments/:id", (c) => {
    if (!attachments) {
      return c.json({ error: "Attachments store is not enabled" }, 404);
    }
    const id = c.req.param("id");
    if (!isValidAttachmentId(id)) {
      return c.json({ error: "Invalid attachment id" }, 400);
    }
    const mimeType = mimeTypeFromAttachmentId(id);
    const data = attachments.read(id);
    if (!mimeType || !data) {
      return c.json({ error: "Attachment not found" }, 404);
    }
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.get("/sessions", (c) => {
    const sessions = sessionManager
      ? sessionManager.listSessions()
      : singleHandle
        ? [summarizeHandle(singleHandle)]
        : [];
    return c.json({ sessions });
  });

  app.post("/sessions", async (c) => {
    if (!sessionManager) {
      return c.json({ error: "Multi-session mode is not enabled on this server instance" }, 400);
    }
    const body = await readJsonBodySafe(c);
    const requestedId = typeof body["id"] === "string" ? body["id"] : undefined;
    try {
      const created: ManagedSession = await sessionManager.createSession(requestedId);
      return c.json({ session: summarizeHandle(created) }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  const SESSION_ACTIONS = new Set([
    "events",
    "messages",
    "tree",
    "stats",
    "context",
    "commands",
    "grants",
    "todos",
    "ask",
    "mode",
    "model",
    "checkout",
    "compact",
    "run",
    "approve",
    "steer",
    "followup",
    "abort",
  ]);

  app.delete("/sessions/:id/grants/:key", async (c) => {
    const rawId = c.req.param("id");
    const session = await resolveSessionById(rawId);
    if (!session) {
      return c.json({ error: `Session "${rawId}" not found` }, 404);
    }
    let grantKey: string;
    try {
      grantKey = decodeURIComponent(c.req.param("key"));
    } catch {
      return c.json({ error: "Invalid grant key encoding" }, 400);
    }
    const revoked = session.agent.revokeSessionGrant(grantKey);
    if (revoked) {
      await broadcastSessionUpdated(session);
    }
    return c.json({
      sessionId: session.id,
      key: grantKey,
      revoked,
      grants: [...session.agent.listSessionGrants()],
    });
  });

  app.all("/sessions/:id/:action", async (c) => {
    const rawId = c.req.param("id");
    const action = c.req.param("action");
    if (!SESSION_ACTIONS.has(action)) {
      return c.json({ error: "Not found" }, 404);
    }
    const session = await resolveSessionById(rawId);
    if (!session) {
      return c.json({ error: `Session "${rawId}" not found` }, 404);
    }
    return handleSessionAction(c, session, action);
  });

  // Legacy default-session shortcuts
  for (const action of SESSION_ACTIONS) {
    app.all(`/${action}`, async (c) => {
      const defaultSession = await resolveDefaultSession();
      return handleSessionAction(c, defaultSession, action);
    });
  }

  // Root JSON discovery or static WebUI SPA hosting
  app.get("/*", (c) => {
    const pathname = new URL(c.req.url).pathname;
    const accept = c.req.header("accept") ?? "";

    if (pathname === "/" && accept.includes("application/json") && !accept.includes("text/html")) {
      return c.json({
        name: "Tau Headless Control Plane",
        version: TAU_VERSION,
        mode: sessionManager ? "multi-session" : "single-session",
        endpoints: [
          "GET  /health",
          "GET  /models",
          "GET  /attachments/:id",
          "GET  /sessions",
          "POST /sessions                  { id?: string }",
          "GET  /sessions/:id/events       (Snapshot-First SSE)",
          "GET  /sessions/:id/messages",
          "GET  /sessions/:id/tree",
          "GET  /sessions/:id/stats",
          "GET  /sessions/:id/context",
          "POST /sessions/:id/model        { profile: string }",
          "POST /sessions/:id/checkout     { entryId: string }",
          "POST /sessions/:id/compact",
          "POST /sessions/:id/run          { prompt?: string, images?: [...], async?: boolean }",
          "POST /sessions/:id/approve      { approvalId, approved|outcome }",
          "POST /sessions/:id/steer        { text: string }",
          "POST /sessions/:id/followup     { text: string }",
          "POST /sessions/:id/abort",
        ],
      });
    }

    const assetPath = resolveStaticAsset(webDistDir, pathname);
    if (assetPath) {
      const ext = extname(assetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      const data = readFileSync(assetPath);
      const cacheControl = pathname.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache";
      return new Response(data, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Cache-Control": cacheControl,
        },
      });
    }

    if (pathname === "/" || !extname(pathname)) {
      return c.html(WEBUI_NOT_BUILT_HTML, 200);
    }

    return c.json({ error: "Not found" }, 404);
  });

  app.notFound((c) => c.json({ error: "Not found" }, 404));

  return app;
}

export function createTauRequestHandler(
  options: TauServerOptions
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const app = createTauApp(options);
  const nodeListener = getRequestListener(app.fetch);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (Array.isArray(req.rawHeaders)) {
      await nodeListener(req, res);
      return;
    }
    await invokeAppWithMinimalNodeStream(app, req, res);
  };
}

export function createTauServer(options: TauServerOptions): Server {
  const app = createTauApp(options);
  const nodeListener = getRequestListener(app.fetch);
  return createServer((req, res) => {
    void nodeListener(req, res);
  });
}

export interface StartTauHttpServerOptions {
  readonly cwd?: string;
  readonly port?: number;
  readonly host?: string;
  readonly webDistDir?: string;
}

export async function startTauHttpServer(
  options: StartTauHttpServerOptions = {}
): Promise<Server> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const repoRoot = resolveTauRepoRoot();
  const webDistDir = options.webDistDir ?? resolveWebDistDir();
  const host = options.host ?? "127.0.0.1";

  let runtime: ReturnType<typeof resolveRuntimeConfig>;
  try {
    runtime = resolveRuntimeConfig({
      cwd,
      ...(repoRoot ? { fallbackEnvDirs: [repoRoot] } : {}),
      onRetry: ({ attempt, maxRetries, delayMs, error, profile }) => {
        console.warn(
          `[tau:server] LLM retry (${profile}) ${attempt}/${maxRetries} in ${delayMs}ms: ${error.message}`
        );
      },
      onWarning: (msg) => {
        console.warn(`[tau:server] ${msg}`);
      },
    });
  } catch (err) {
    console.error(`[tau:server] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const port = options.port ?? Number(process.env["TAU_PORT"] ?? "3030");
  const { extensions, mcpManager, dispose: disposeExtMcp } = await createSurfaceExtensionsAndMcp({
    cwd,
    onHookError: (event, err) =>
      console.error(
        `[extension error in ${event}] ${err instanceof Error ? err.message : String(err)}`
      ),
    onExtensionWarning: (message, filePath) =>
      console.warn(
        filePath
          ? `[extension warning: ${filePath}] ${message}`
          : `[extension warning] ${message}`
      ),
    onExtensionError: (filePath, err) =>
      console.error(
        `[extension load failed: ${filePath}] ${err instanceof Error ? err.message : String(err)}`
      ),
    onMcpWarning: (msg) => console.warn(msg),
    onMcpError: (serverName, err) =>
      console.error(
        `[mcp connect failed: ${serverName}] ${err instanceof Error ? err.message : String(err)}`
      ),
  });

  const projectContext = loadProjectContext(cwd);
  const skillRegistry = discoverSkills(cwd);
  const { tools: serverTools, executor } = createStandardToolSet({
    cwd,
    exploreModel: runtime.exploreModel,
    skillRegistry,
    onWarning: (msg) => console.warn(msg),
  });
  const basePrompt =
    "You are Tau headless control plane agent. You have access to read, glob, grep, write, edit, bash, and delegate_explore tools. Safety policy: Fail-Closed async approval is active; physical file deletion is permanently forbidden.";
  const composed = composeSystemPromptWithSections({
    basePrompt,
    projectContext,
    skillsIndex: skillRegistry.buildPromptIndex(),
  });

  const sessionManager = new SessionManager({
    cwd,
    model: runtime.defaultModel.model,
    provider: runtime.defaultModel.providerLabel,
    models: runtime.models,
    attachments: runtime.attachments,
    traceFilePath: ".tau/traces.jsonl",
    approvalOptions: { timeoutMs: WEBUI_APPROVAL_TIMEOUT_MS },
    askUserOptions: { timeoutMs: WEBUI_APPROVAL_TIMEOUT_MS },
    createAgent: ({ sessionStore, onApproval, onAskUser, todos }) =>
      new TauAgent({
        ...runtime.defaultModel,
        cwd,
        tools: [
          ...serverTools,
          createTodoWriteTool({ store: todos }),
          createAskUserTool({ onAsk: onAskUser }),
        ],
        sessionStore,
        compactor: createSurfaceCompactor(runtime.compactModel, {
          contextWindow: runtime.defaultModel.contextWindow,
        }),
        pruner: {
          externalizer: createToolResultExternalizer(cwd),
        },
        extensions,
        security: { onApproval },
        systemPrompt: composed.prompt,
        systemPromptSections: composed.sections,
      }),
  });

  await sessionManager.getOrCreateDefaultSession();

  const server = createTauServer({ sessionManager, webDistDir });
  const shutdown = (): void => {
    sessionManager.disposeAll();
    void disposeExtMcp().finally(() => {
      server.close(() => process.exit(0));
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  server.listen(port, host, () => {
    const hasWebDist = existsSync(join(webDistDir, "index.html"));
    const profileCount = runtime.models.listProfiles().length;
    console.log(
      `Tau control plane listening on http://${host}:${port} (v${TAU_VERSION}, model: ${runtime.defaultModel.model} [${runtime.defaultModel.profile}], profiles: ${profileCount}, webui: ${hasWebDist ? "ready" : "run pnpm web:build"}, bash: ${executor.name}, mcp: ${mcpManager?.list().length ?? 0})`
    );
  });
  return server;
}

// Standalone entry point when executed directly via `pnpm serve`
const selfPath = fileURLToPath(import.meta.url);
const selfBase = basename(selfPath);
const isDirectExecution =
  (selfBase === "server.ts" || selfBase === "server.js") &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === selfPath;

if (isDirectExecution) {
  void startTauHttpServer();
}
