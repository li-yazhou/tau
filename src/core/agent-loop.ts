import { randomUUID } from "node:crypto";
import type { LLMProvider } from "../ai/provider.js";
import type { ContentBlock, Message } from "../ai/types.js";
import type { ExtensionRegistry } from "../extensions/registry.js";
import { SessionGrantStore } from "../security/grants.js";
import { DefaultSecurityPolicy } from "../security/policy.js";
import {
  normalizeApprovalOutcome,
  type ApprovalHandler,
  type SecurityGuardConfig,
  type SecurityPolicy,
  type SessionGrantReaderWriter,
} from "../security/types.js";
import type { SessionCompactor } from "../session/compactor.js";
import type { SessionStore } from "../session/store.js";
import type { SessionEntry } from "../session/types.js";
import { AgentControlQueue } from "./queue.js";
import {
  executeToolSafely,
  toJSONSchemaToolDef,
  type AgentTool,
  type ToolResult,
} from "./tool.js";
import type { AgentEvent, AgentRuntime } from "./types.js";

export interface AgentLoopConfig {
  provider: LLMProvider;
  model: string;
  systemPrompt: string;
  tools?: AgentTool[];
  cwd?: string;
  maxTurns?: number;
  initialMessages?: Message[];
  sessionStore?: SessionStore;
  compactor?: SessionCompactor;
  extensions?: ExtensionRegistry;
  /** Kernel-level Fail-Closed security guard (defaults to DefaultSecurityPolicy) */
  security?: SecurityGuardConfig;
}

/**
 * Core multi-turn Agent Loop implementing AgentRuntime.
 * - Strictly decoupled from concrete LLM vendors, storage backends, and UI surfaces.
 * - Supports optional tree-structured SessionStore, SessionCompactor, and ExtensionRegistry.
 * - Maintains LLM protocol invariants by synthesizing tool_result blocks on abort/steer.
 */
export class TauAgent implements AgentRuntime {
  private readonly provider: LLMProvider;
  private readonly model: string;
  private systemPrompt: string;
  private readonly baseTools: AgentTool[];
  private readonly cwd: string;
  private readonly maxTurns: number;
  private readonly messages: Message[];
  private readonly controlQueue = new AgentControlQueue();
  private readonly sessionStore?: SessionStore;
  private readonly compactor?: SessionCompactor;
  private readonly extensions?: ExtensionRegistry;
  private readonly securityPolicy: SecurityPolicy;
  private readonly approvalHandler?: ApprovalHandler;
  private readonly sessionGrants: SessionGrantReaderWriter;
  private leafId: string | null = null;
  private activeAbortController: AbortController | null = null;

  constructor(config: AgentLoopConfig) {
    this.provider = config.provider;
    this.model = config.model;
    this.systemPrompt = config.systemPrompt;
    this.cwd = config.cwd ?? process.cwd();
    this.maxTurns = config.maxTurns ?? 20;
    this.messages = config.initialMessages ? [...config.initialMessages] : [];
    this.baseTools = config.tools ? [...config.tools] : [];
    if (config.sessionStore) {
      this.sessionStore = config.sessionStore;
    }
    if (config.compactor) {
      this.compactor = config.compactor;
    }
    if (config.extensions) {
      this.extensions = config.extensions;
    }
    this.securityPolicy = config.security?.policy ?? new DefaultSecurityPolicy();
    this.sessionGrants = config.security?.grants ?? new SessionGrantStore();
    if (config.security?.onApproval) {
      this.approvalHandler = config.security.onApproval;
    }
  }

  getSessionGrants(): SessionGrantReaderWriter {
    return this.sessionGrants;
  }

  getSystemPrompt(): string {
    return this.systemPrompt;
  }

  setSystemPrompt(prompt: string): void {
    this.systemPrompt = prompt;
  }

  getActiveToolNames(): string[] {
    return [...this.getActiveToolMap().keys()];
  }

  getMessages(): readonly Message[] {
    return this.messages;
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  async loadSession(leafId?: string): Promise<void> {
    if (!this.sessionStore) {
      return;
    }
    const entries = await this.sessionStore.getAll();
    if (entries.length === 0) {
      return;
    }

    let targetLeafId = leafId ?? null;
    if (targetLeafId === null) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry && (entry.type === "message" || entry.type === "compaction")) {
          targetLeafId = entry.id;
          break;
        }
      }
    }

    if (targetLeafId !== null) {
      await this.checkout(targetLeafId);
    }
  }

  async checkout(entryId: string): Promise<void> {
    if (!this.sessionStore) {
      throw new Error("Cannot checkout: no SessionStore configured");
    }
    await this.sessionStore.checkout(entryId);
    const rebuilt = await this.sessionStore.buildContext(entryId);
    this.leafId = entryId;
    this.messages.length = 0;
    this.messages.push(...rebuilt);
  }

  async compactNow(
    signal?: AbortSignal
  ): Promise<Extract<SessionEntry, { type: "compaction" }> | null> {
    if (!this.compactor || this.messages.length === 0) {
      return null;
    }
    const effectiveSignal = signal ?? new AbortController().signal;
    const entry = await this.compactor.compact({
      messages: this.messages,
      parentId: this.leafId,
      signal: effectiveSignal,
    });

    if (this.sessionStore) {
      await this.sessionStore.append(entry);
      const rebuilt = await this.sessionStore.buildContext(entry.id);
      this.leafId = entry.id;
      this.messages.length = 0;
      this.messages.push(...rebuilt);
    } else {
      this.leafId = entry.id;
      this.messages.length = 0;
      this.messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `[Conversation summary up to entry ${entry.compactedUpToId}]\n${entry.summary}`,
          },
        ],
        timestamp: entry.timestamp,
      });
    }

    return entry;
  }

  steer(text: string): void {
    this.controlQueue.enqueueSteer(text);
  }

  followUp(text: string): void {
    this.controlQueue.enqueueFollowUp(text);
  }

  abort(): void {
    this.activeAbortController?.abort();
  }

  private getActiveToolMap(): Map<string, AgentTool> {
    const map = new Map<string, AgentTool>();
    for (const tool of this.baseTools) {
      map.set(tool.name, tool);
    }
    if (this.extensions) {
      for (const tool of this.extensions.getRegisteredTools()) {
        map.set(tool.name, tool);
      }
    }
    return map;
  }

  private async appendMessage(message: Message): Promise<void> {
    this.messages.push(message);
    if (this.sessionStore) {
      const entry: SessionEntry = {
        id: randomUUID(),
        parentId: this.leafId,
        timestamp: message.timestamp,
        type: "message",
        message,
      };
      await this.sessionStore.append(entry);
      this.leafId = entry.id;
    }
  }

  async *run(
    prompt: string,
    externalSignal?: AbortSignal
  ): AsyncGenerator<AgentEvent, void, void> {
    const controller = new AbortController();
    this.activeAbortController = controller;

    const onExternalAbort = (): void => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const signal = controller.signal;

    await this.appendMessage({
      role: "user",
      content: [{ type: "text", text: prompt }],
      timestamp: Date.now(),
    });

    try {
      for (let turn = 0; turn < this.maxTurns; turn++) {
        if (signal.aborted) {
          yield { type: "turn_end", reason: "aborted" };
          return;
        }

        if (this.compactor?.shouldCompact(this.messages)) {
          await this.compactNow(signal);
        }

        const toolMap = this.getActiveToolMap();
        const toolDefs = [...toolMap.values()].map(toJSONSchemaToolDef);

        const turnId = randomUUID();
        yield { type: "turn_start", turnId };

        let callSystemPrompt = this.systemPrompt;
        let callMessages = this.messages;
        if (this.extensions) {
          const hooked = await this.extensions.runBeforeLlmCall({
            systemPrompt: callSystemPrompt,
            messages: [...callMessages],
          });
          callSystemPrompt = hooked.systemPrompt;
          callMessages = hooked.messages;
        }

        let assistantMessage: Extract<Message, { role: "assistant" }> | undefined;
        let streamError: Error | undefined;

        for await (const llmEvent of this.provider.stream({
          model: this.model,
          systemPrompt: callSystemPrompt,
          messages: callMessages,
          tools: toolDefs,
          signal,
        })) {
          yield { type: "llm_event", event: llmEvent };
          if (llmEvent.type === "message_done") {
            assistantMessage = llmEvent.message;
          } else if (llmEvent.type === "error") {
            streamError = llmEvent.error;
          }
        }

        if (signal.aborted) {
          yield { type: "turn_end", reason: "aborted" };
          return;
        }

        if (streamError || !assistantMessage) {
          yield { type: "turn_end", reason: "error" };
          return;
        }

        await this.appendMessage(assistantMessage);

        const toolUses = assistantMessage.content.filter(
          (block): block is Extract<ContentBlock, { type: "tool_use" }> =>
            block.type === "tool_use"
        );

        if (toolUses.length === 0) {
          const nextFollowUp = this.controlQueue.dequeueFollowUp();
          if (nextFollowUp !== undefined) {
            await this.appendMessage({
              role: "user",
              content: [{ type: "text", text: nextFollowUp }],
              timestamp: Date.now(),
            });
            continue;
          }
          yield { type: "turn_end", reason: "completed" };
          return;
        }

        const toolResultBlocks: ContentBlock[] = [];
        let steeredMessage: string | undefined;

        for (let i = 0; i < toolUses.length; i++) {
          const toolUse = toolUses[i];
          if (!toolUse) continue;

          if (signal.aborted) {
            for (let j = i; j < toolUses.length; j++) {
              const skipped = toolUses[j];
              if (!skipped) continue;
              toolResultBlocks.push({
                type: "tool_result",
                toolUseId: skipped.id,
                content: "Skipped due to user abort",
                isError: true,
              });
            }
            await this.appendMessage({
              role: "user",
              content: toolResultBlocks,
              timestamp: Date.now(),
            });
            yield { type: "turn_end", reason: "aborted" };
            return;
          }

          const drainedSteer = this.controlQueue.drainSteer();
          if (drainedSteer !== undefined) {
            steeredMessage = drainedSteer;
            const skippedToolIds: string[] = [];
            for (let j = i; j < toolUses.length; j++) {
              const skipped = toolUses[j];
              if (!skipped) continue;
              skippedToolIds.push(skipped.id);
              toolResultBlocks.push({
                type: "tool_result",
                toolUseId: skipped.id,
                content: "Skipped due to user steering",
                isError: true,
              });
            }
            yield { type: "steered", skippedToolIds, message: steeredMessage };
            break;
          }

          yield {
            type: "tool_start",
            toolUseId: toolUse.id,
            name: toolUse.name,
            input: toolUse.input,
          };

          const startMs = Date.now();
          let result: ToolResult;

          const tool = toolMap.get(toolUse.name);
          const policyDecision = this.securityPolicy.evaluate({
            toolName: toolUse.name,
            input: toolUse.input,
            cwd: this.cwd,
            ...(tool?.readOnly !== undefined ? { toolReadOnly: tool.readOnly } : {}),
          });

          if (policyDecision.action === "deny") {
            result = {
              content: `[SECURITY BLOCKED] ${policyDecision.reason}`,
              isError: true,
            };
          } else {
            let approved = true;
            let denialMessage = "";

            if (policyDecision.action === "ask") {
              const grantKey = policyDecision.request.grantKey;
              if (grantKey && this.sessionGrants.has(grantKey)) {
                approved = true;
              } else if (!this.approvalHandler) {
                approved = false;
                denialMessage = `[SECURITY BLOCKED] ${policyDecision.request.reason} (Fail-Closed: no approval handler configured).`;
              } else {
                try {
                  const rawDecision = await this.approvalHandler(policyDecision.request, signal);
                  const outcome = normalizeApprovalOutcome(rawDecision);
                  if (signal.aborted || outcome === "deny") {
                    approved = false;
                    denialMessage = `[APPROVAL DENIED] ${policyDecision.request.summary}: user denied approval.`;
                  } else if (outcome === "allow_session" && grantKey) {
                    this.sessionGrants.grant(grantKey);
                  }
                } catch (err) {
                  approved = false;
                  denialMessage = `[SECURITY BLOCKED] Approval handler failed (Fail-Closed): ${
                    err instanceof Error ? err.message : String(err)
                  }`;
                }
              }
            }

            if (!approved) {
              result = {
                content: denialMessage,
                isError: true,
              };
            } else {
              const extDecision = this.extensions
                ? await this.extensions.runBeforeToolCall({
                    toolName: toolUse.name,
                    input: toolUse.input,
                  })
                : { action: "allow" as const };

              if (extDecision.action === "block") {
                result = {
                  content: extDecision.reason,
                  isError: true,
                };
              } else if (!tool) {
                result = {
                  content: `Unknown tool: "${toolUse.name}"`,
                  isError: true,
                };
              } else {
                result = yield* runToolWithProgress(tool, toolUse.id, toolUse.input, {
                  cwd: this.cwd,
                  signal,
                });
              }
            }
          }

          if (this.extensions) {
            result = await this.extensions.runAfterToolResult({
              toolName: toolUse.name,
              result,
            });
          }

          const durationMs = Date.now() - startMs;
          yield {
            type: "tool_end",
            toolUseId: toolUse.id,
            name: toolUse.name,
            result,
            durationMs,
          };

          toolResultBlocks.push({
            type: "tool_result",
            toolUseId: toolUse.id,
            content: result.content,
            isError: result.isError ?? false,
          });
        }

        if (steeredMessage !== undefined) {
          toolResultBlocks.push({ type: "text", text: steeredMessage });
        }

        await this.appendMessage({
          role: "user",
          content: toolResultBlocks,
          timestamp: Date.now(),
        });
      }

      yield { type: "turn_end", reason: "max_turns" };
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }
}

/**
 * Bridges callback-based tool progress (onProgress) into real-time AgentEvent yields.
 */
async function* runToolWithProgress(
  tool: AgentTool,
  toolUseId: string,
  input: Record<string, unknown>,
  baseCtx: { cwd: string; signal: AbortSignal }
): AsyncGenerator<AgentEvent, ToolResult, void> {
  const chunks: string[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  let finalResult: ToolResult = { content: "", isError: false };

  const wake = (): void => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  const execution = executeToolSafely(tool, input, {
    cwd: baseCtx.cwd,
    signal: baseCtx.signal,
    onProgress: (chunk) => {
      chunks.push(chunk);
      wake();
    },
  }).then((res) => {
    finalResult = res;
    done = true;
    wake();
  });

  while (!done || chunks.length > 0) {
    if (chunks.length > 0) {
      const chunk = chunks.shift();
      if (chunk !== undefined) {
        yield { type: "tool_progress", toolUseId, chunk };
      }
      continue;
    }
    if (!done) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }

  await execution;
  return finalResult;
}
