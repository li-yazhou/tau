export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type ReasoningEffort = "low" | "medium" | "high";
export type ExecutionMode = "code" | "plan";

export type TodoStatus = "pending" | "in_progress" | "done";

export interface TodoItem {
  readonly id: string;
  readonly content: string;
  readonly status: TodoStatus;
}

export interface PendingAskSnapshot {
  readonly askId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly question: string;
  readonly options?: readonly string[];
  readonly allowFreeText: boolean;
}

export interface BackupSummary {
  readonly id: string;
  readonly targetPath: string;
  readonly relativeBackupPath: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
}

export interface RestoreBackupResponse {
  readonly restoredId: string;
  readonly targetPath: string;
  readonly restoredFrom: string;
  readonly safetyBackupId?: string;
}

export interface ImageBlock {
  readonly type: "image";
  readonly mimeType: ImageMimeType;
  readonly data: string;
  readonly attachmentId?: string;
  readonly sourcePath?: string;
}

export interface ImageUploadPayload {
  readonly data: string;
  readonly name?: string;
}

export interface ModelProfileInfo {
  readonly name: string;
  readonly adapter?: "openai" | "pi-ai";
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly vision?: boolean;
  readonly contextWindow?: number;
  readonly description?: string;
  readonly ready: boolean;
  readonly isDefault: boolean;
  readonly roles: readonly ("explore" | "compact")[];
}

export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | ImageBlock
  | { readonly type: "thinking"; readonly thinking: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly type: "tool_result";
      readonly toolUseId: string;
      readonly content: string;
      readonly isError?: boolean;
    };

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
}

export interface Message {
  readonly role: "user" | "assistant";
  readonly content: readonly ContentBlock[];
  readonly timestamp: number;
  readonly model?: string;
  readonly usage?: TokenUsage;
}

export type SessionEntry =
  | {
      readonly id: string;
      readonly parentId: string | null;
      readonly timestamp: number;
      readonly type: "message";
      readonly message: Message;
    }
  | {
      readonly id: string;
      readonly parentId: string | null;
      readonly timestamp: number;
      readonly type: "compaction";
      readonly summary: string;
      readonly compactedUpToId: string;
    }
  | {
      readonly id: string;
      readonly parentId: string | null;
      readonly timestamp: number;
      readonly type: "branch_label";
      readonly label: string;
    }
  | {
      readonly id: string;
      readonly parentId: string | null;
      readonly timestamp: number;
      readonly type: "model_change";
      readonly model: string;
      readonly provider: string;
      readonly profile?: string;
      readonly reasoningEffort?: ReasoningEffort;
    };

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

export interface PendingApprovalSnapshot {
  readonly approvalId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly toolName: string;
  readonly riskLevel: "write" | "exec";
  readonly summary: string;
  readonly reason: string;
  readonly details: string;
  readonly grantKey?: string;
  readonly command?: string;
  readonly targetPath?: string;
  readonly diff?: string;
}

export interface ToolBreakdownStats {
  readonly count: number;
  readonly errors: number;
  readonly totalMs: number;
}

export interface SessionStats {
  readonly runCount: number;
  readonly turnCount: number;
  readonly totalMs: number;
  readonly avgTtftMs: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheHitRate: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  readonly toolBreakdown: Readonly<Record<string, ToolBreakdownStats>>;
}

export type ContextBudgetSectionKey =
  | "systemPrompt"
  | "projectInstructions"
  | "projectMemory"
  | "skillsIndex"
  | "toolDefinitions"
  | "conversationText"
  | "toolResults";

export interface ContextBudgetSection {
  readonly key: ContextBudgetSectionKey;
  readonly label: string;
  readonly tokens: number;
  readonly percentOfWindow: number;
  readonly percentOfTotal: number;
}

export interface CacheTrendPoint {
  readonly turnIndex: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheHitRate: number;
}

export interface ContextBudgetReport {
  readonly sessionId?: string;
  readonly contextWindow: number;
  readonly totalEstimatedTokens: number;
  readonly usageRatio: number;
  readonly rawMessagesTokens: number;
  readonly prunerSavedTokens: number;
  readonly prunedToolResults: number;
  readonly messageCount: number;
  readonly toolCount: number;
  readonly sections: readonly ContextBudgetSection[];
  readonly recentCacheTrend: readonly CacheTrendPoint[];
  readonly overallCacheHitRate: number | null;
}

export interface LiveToolActivity {
  readonly toolUseId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly status: "running" | "done" | "error";
  readonly startedAt: number;
  readonly durationMs?: number;
  readonly progress: string;
  readonly resultContent?: string;
}

export interface LiveActivitySnapshot {
  readonly turnId: string;
  readonly startedAt: number;
  readonly streamingText: string;
  readonly streamingThinking: string;
  readonly tools: readonly LiveToolActivity[];
}

export interface SessionSnapshot {
  readonly sessionId: string;
  readonly running: boolean;
  readonly mode: ExecutionMode;
  readonly leafId: string | null;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportsImages?: boolean;
  readonly profiles?: readonly ModelProfileInfo[];
  readonly cwd: string;
  readonly messages: readonly Message[];
  readonly tree: readonly SessionEntry[];
  readonly pendingApprovals: readonly PendingApprovalSnapshot[];
  readonly pendingQuestions: readonly PendingAskSnapshot[];
  readonly todos: readonly TodoItem[];
  readonly grants: readonly string[];
  readonly stats: SessionStats;
  readonly liveActivity: LiveActivitySnapshot | null;
}

export interface SessionUpdatePayload {
  readonly running: boolean;
  readonly mode: ExecutionMode;
  readonly leafId: string | null;
  readonly model: string;
  readonly provider: string;
  readonly profile?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportsImages?: boolean;
  readonly messages: readonly Message[];
  readonly tree: readonly SessionEntry[];
  readonly grants: readonly string[];
  readonly todos: readonly TodoItem[];
  readonly stats: SessionStats;
}

export type LLMStreamEvent =
  | { readonly type: "text_delta"; readonly delta: string }
  | { readonly type: "thinking_delta"; readonly delta: string }
  | {
      readonly type: "tool_call_complete";
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | { readonly type: "message_done"; readonly message: Message }
  | { readonly type: "error"; readonly error: { readonly message?: string } };

export type AgentEvent =
  | { readonly type: "turn_start"; readonly turnId: string }
  | { readonly type: "llm_event"; readonly event: LLMStreamEvent }
  | {
      readonly type: "tool_start";
      readonly toolUseId: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | { readonly type: "tool_progress"; readonly toolUseId: string; readonly chunk: string }
  | {
      readonly type: "tool_end";
      readonly toolUseId: string;
      readonly name: string;
      readonly result: {
        readonly content: string;
        readonly isError?: boolean;
        readonly errorCode?: string;
        readonly details?: Record<string, unknown>;
      };
      readonly durationMs: number;
    }
  | {
      readonly type: "approval_required";
      readonly approvalId: string;
      readonly toolName: string;
      readonly riskLevel: "write" | "exec";
      readonly summary: string;
      readonly reason: string;
      readonly details: string;
      readonly grantKey?: string;
      readonly command?: string;
      readonly targetPath?: string;
      readonly diff?: string;
      readonly expiresAt?: number;
    }
  | {
      readonly type: "approval_resolved";
      readonly approvalId: string;
      readonly approved: boolean;
      readonly outcome: "allow_once" | "allow_session" | "deny";
    }
  | {
      readonly type: "ask_user_required";
      readonly askId: string;
      readonly question: string;
      readonly options?: readonly string[];
      readonly allowFreeText: boolean;
      readonly expiresAt?: number;
    }
  | {
      readonly type: "ask_user_resolved";
      readonly askId: string;
      readonly answer?: string;
      readonly cancelled: boolean;
    }
  | { readonly type: "steered"; readonly skippedToolIds: readonly string[]; readonly message: string }
  | {
      readonly type: "turn_end";
      readonly reason: "completed" | "aborted" | "max_turns" | "error" | "doom_loop";
      readonly errorCode?: string;
    };

export type SessionSseEnvelope =
  | { readonly type: "snapshot"; readonly data: SessionSnapshot }
  | { readonly type: "agent_event"; readonly event: AgentEvent }
  | { readonly type: "session_updated"; readonly data: SessionUpdatePayload }
  | { readonly type: "error"; readonly message: string; readonly code?: string };

export interface HealthResponse {
  readonly status: string;
  readonly version?: string;
  readonly mode: string;
  readonly sessionCount: number;
  readonly leafId: string | null;
  readonly model?: string;
  readonly provider?: string;
  readonly cwd?: string;
}

export type ApprovalOutcome = "allow_once" | "allow_session" | "deny";
