import { describe, expect, it, vi } from "vitest";
import type { ContentBlock, LLMProvider, Message } from "@tau/ai";
import { executeToolSafely, TauAgent } from "@tau/core";
import {
  AskUserCoordinator,
  createAskUserTool,
  createTodoWriteTool,
  formatTodoChecklist,
  TodoStore,
} from "@tau/agent";

describe("Collaborative tools (todo_write & ask_user)", () => {
  it("updates TodoStore cleanly, deduplicates ids, notifies listeners, and formats checklist", async () => {
    const store = new TodoStore();
    const observed: number[] = [];
    const unsubscribe = store.subscribe((items) => observed.push(items.length));

    const tool = createTodoWriteTool({ store });
    expect(tool.readOnly).toBe(true);

    const res = await executeToolSafely(
      tool,
      {
        todos: [
          { id: "t1", content: "Inspect policy", status: "done" },
          { id: "t2", content: "Implement AST check", status: "in_progress" },
          { id: "t2", content: "Duplicate id ignored", status: "pending" },
          { id: "t3", content: "Run tests", status: "pending" },
        ],
      },
      { cwd: process.cwd(), signal: new AbortController().signal }
    );

    expect(res.isError).toBeFalsy();
    expect(store.getItems()).toEqual([
      { id: "t1", content: "Inspect policy", status: "done" },
      { id: "t2", content: "Implement AST check", status: "in_progress" },
      { id: "t3", content: "Run tests", status: "pending" },
    ]);
    expect(observed).toEqual([3]);
    expect(res.content).toContain("Todo progress: 1/3 done");
    expect(res.content).toContain("[x] t1: Inspect policy");
    expect(res.content).toContain("[>] t2: Implement AST check");
    expect(res.content).toContain("[ ] t3: Run tests");

    unsubscribe();
    store.clear();
    expect(formatTodoChecklist(store.getItems())).toBe("(todo list is empty)");
  });

  it("handles ask_user Fail-Safe fallback when no interactive handler is configured", async () => {
    const tool = createAskUserTool();
    expect(tool.readOnly).toBe(true);

    const res = await executeToolSafely(
      tool,
      { question: "Should we use Postgres or SQLite?", options: ["Postgres", "SQLite"] },
      { cwd: process.cwd(), signal: new AbortController().signal }
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("[ASK_USER UNAVAILABLE]");
  });

  it("suspends and resumes ask_user via AskUserCoordinator, supports cancel/timeout/abort without leaks", async () => {
    const coordinator = new AskUserCoordinator({ timeoutMs: 2_000 });
    const events: string[] = [];
    const unsub = coordinator.subscribe((ev) => events.push(ev.type));

    const tool = createAskUserTool({ onAsk: coordinator.createHandler() });
    const signal = new AbortController().signal;

    // 1. Resolve with user answer
    const pendingPromise = executeToolSafely(
      tool,
      {
        question: "Pick theme",
        options: ["Light", "Dark"],
        allowFreeText: true,
      },
      { cwd: process.cwd(), signal }
    );

    expect(coordinator.pendingCount).toBe(1);
    const [pending] = coordinator.listPending();
    expect(pending?.question).toBe("Pick theme");
    expect(pending?.options).toEqual(["Light", "Dark"]);
    expect(coordinator.resolve(pending!.askId, "Light")).toBe(true);

    const answered = await pendingPromise;
    expect(answered.isError).toBeFalsy();
    expect(answered.content).toBe("User answer: Light");
    expect(coordinator.pendingCount).toBe(0);
    expect(events).toEqual(["ask_user_required", "ask_user_resolved"]);

    // 2. Cancel returns error result
    const cancelPromise = executeToolSafely(
      tool,
      { question: "Proceed?" },
      { cwd: process.cwd(), signal }
    );
    const [pending2] = coordinator.listPending();
    expect(coordinator.cancel(pending2!.askId)).toBe(true);
    const cancelled = await cancelPromise;
    expect(cancelled.isError).toBe(true);
    expect(cancelled.content).toContain("[USER CANCELLED]");
    expect(coordinator.pendingCount).toBe(0);

    // 3. Abort cleans up pending entry immediately
    const abortCtrl = new AbortController();
    const abortPromise = executeToolSafely(
      tool,
      { question: "Will abort" },
      { cwd: process.cwd(), signal: abortCtrl.signal }
    );
    expect(coordinator.pendingCount).toBe(1);
    abortCtrl.abort();
    const aborted = await abortPromise;
    expect(aborted.isError).toBe(true);
    expect(coordinator.pendingCount).toBe(0);

    unsub();
  });

  it("allows todo_write and ask_user inside Plan Mode without triggering approval", async () => {
    const todoStore = new TodoStore();
    const onApproval = vi.fn(async () => false);
    const onAsk = vi.fn(async () => ({ answer: "Option A", cancelled: false }));

    let turn = 0;
    let capturedResults: Extract<ContentBlock, { type: "tool_result" }>[] = [];
    const provider: LLMProvider = {
      name: "mock-plan-collab",
      async *stream(params) {
        turn++;
        if (turn === 1) {
          const msg: Extract<Message, { role: "assistant" }> = {
            role: "assistant",
            model: "test",
            timestamp: 1,
            content: [
              {
                type: "tool_use",
                id: "todo1",
                name: "todo_write",
                input: { todos: [{ id: "step1", content: "Clarify scope", status: "in_progress" }] },
              },
              {
                type: "tool_use",
                id: "ask1",
                name: "ask_user",
                input: { question: "Which option?", options: ["Option A", "Option B"] },
              },
            ],
          };
          yield { type: "message_done", message: msg };
          return;
        }
        const last = params.messages[params.messages.length - 1];
        capturedResults = (last?.content ?? []).filter(
          (b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result"
        );
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: "test",
            timestamp: 2,
            content: [{ type: "text", text: "Got it." }],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider,
      model: "test",
      systemPrompt: "sys",
      mode: "plan",
      tools: [
        createTodoWriteTool({ store: todoStore }),
        createAskUserTool({ onAsk }),
      ],
      security: { onApproval },
    });

    for await (const _ev of agent.run("plan carefully")) {
      // consume
    }

    expect(onApproval).not.toHaveBeenCalled();
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(todoStore.getItems()).toHaveLength(1);
    expect(capturedResults).toHaveLength(2);
    expect(capturedResults[0]).toMatchObject({ toolUseId: "todo1", isError: false });
    expect(capturedResults[1]).toMatchObject({ toolUseId: "ask1", isError: false });
    expect(capturedResults[1]?.content).toBe("User answer: Option A");
  });
});
