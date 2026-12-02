import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LLMProvider } from "../src/ai/provider.js";
import type { Message } from "../src/ai/types.js";
import { NanoPiAgent } from "../src/core/agent-loop.js";
import { SessionCompactor } from "../src/session/compactor.js";
import { JsonlSessionStore } from "../src/session/jsonl-store.js";

function makeTextMessage(role: "user" | "assistant", text: string): Message {
  if (role === "user") {
    return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
  }
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    model: "test",
    timestamp: Date.now(),
  };
}

describe("JsonlSessionStore & SessionCompactor", () => {
  let workDir: string;
  let sessionFile: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "nano-pi-session-"));
    sessionFile = join(workDir, "session.jsonl");
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("supports tree branching, non-destructive checkout, and truncated trailing line recovery", async () => {
    const store = new JsonlSessionStore(sessionFile);

    await store.append({
      id: "e1",
      parentId: null,
      timestamp: 1,
      type: "message",
      message: makeTextMessage("user", "root question"),
    });
    await store.append({
      id: "e2",
      parentId: "e1",
      timestamp: 2,
      type: "message",
      message: makeTextMessage("assistant", "answer A"),
    });

    // Branch from e1 instead of e2
    await store.checkout("e1");
    await store.append({
      id: "e3",
      parentId: "e1",
      timestamp: 3,
      type: "message",
      message: makeTextMessage("assistant", "answer B"),
    });

    // Simulate crash leaving a half-written JSON line at EOF
    await appendFile(sessionFile, '{"id":"corrupt","type":"mess', "utf8");

    const branchA = await store.buildContext("e2");
    const branchB = await store.buildContext("e3");

    expect(branchA.map((m) => (m.content[0]?.type === "text" ? m.content[0].text : ""))).toEqual([
      "root question",
      "answer A",
    ]);
    expect(branchB.map((m) => (m.content[0]?.type === "text" ? m.content[0].text : ""))).toEqual([
      "root question",
      "answer B",
    ]);
  });

  it("stops traversal at compaction boundary while preserving full append-only history", async () => {
    const store = new JsonlSessionStore(sessionFile);

    const mockProvider: LLMProvider = {
      name: "mock",
      async *stream(params) {
        if (params.systemPrompt.includes("technical summarizer")) {
          yield { type: "text_delta", delta: "Condensed checkpoint summary." };
          yield {
            type: "message_done",
            message: makeTextMessage("assistant", "Condensed checkpoint summary.") as Extract<
              Message,
              { role: "assistant" }
            >,
          };
          return;
        }
        yield { type: "text_delta", delta: "Reply ok" };
        yield {
          type: "message_done",
          message: makeTextMessage("assistant", "Reply ok") as Extract<
            Message,
            { role: "assistant" }
          >,
        };
      },
    };

    const compactor = new SessionCompactor({
      provider: mockProvider,
      model: "test",
      maxEstimatedTokens: 1000,
    });

    const agent = new NanoPiAgent({
      provider: mockProvider,
      model: "test",
      systemPrompt: "static system prompt",
      sessionStore: store,
      compactor,
    });

    for await (const _ev of agent.run("Turn 1")) {
      // consume
    }
    for await (const _ev of agent.run("Turn 2")) {
      // consume
    }

    expect(agent.getMessages()).toHaveLength(4);

    const compactionEntry = await agent.compactNow();
    expect(compactionEntry?.type).toBe("compaction");
    expect(agent.getMessages()).toHaveLength(1);
    expect(agent.getMessages()[0]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Condensed checkpoint summary."),
    });

    // All 4 original message entries + 1 compaction entry remain intact on disk
    const allEntries = await store.getAll();
    expect(allEntries).toHaveLength(5);
  });
});
