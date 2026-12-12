import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LLMProvider, LLMStreamEvent, LLMStreamParams, Message } from "@tau/ai";
import {
  AttachmentStore,
  detectImageMimeType,
  isValidAttachmentId,
  JsonlSessionStore,
  SessionCompactor,
  TauAgent,
} from "@tau/core";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const TINY_GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const TINY_WEBP = Buffer.from("RIFF\x04\x00\x00\x00WEBP", "latin1");

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("AttachmentStore & JsonlSessionStore multimodal persistence", () => {
  it("detects PNG/JPEG/GIF/WebP magic bytes and rejects unknown formats", () => {
    expect(detectImageMimeType(TINY_PNG)).toBe("image/png");
    expect(detectImageMimeType(TINY_JPEG)).toBe("image/jpeg");
    expect(detectImageMimeType(TINY_GIF)).toBe("image/gif");
    expect(detectImageMimeType(TINY_WEBP)).toBe("image/webp");
    expect(detectImageMimeType(Buffer.from("not an image"))).toBeNull();
  });

  it("deduplicates by sha256, enforces size limits, and rejects invalid attachment IDs", () => {
    const dir = makeTempDir("tau-attach-");
    const store = new AttachmentStore(join(dir, "attachments"), { maxBytes: 128 });

    const first = store.saveImage(TINY_PNG, "shot.png");
    const second = store.saveBase64Image(`data:image/png;base64,${TINY_PNG.toString("base64")}`);
    expect(first.attachmentId).toBe(second.attachmentId);
    expect(first.mimeType).toBe("image/png");
    expect(first.data).toBe(TINY_PNG.toString("base64"));
    expect(isValidAttachmentId(first.attachmentId!)).toBe(true);
    expect(isValidAttachmentId("../evil.png")).toBe(false);
    expect(store.read("../evil.png")).toBeNull();
    expect(store.read(first.attachmentId!)?.equals(TINY_PNG)).toBe(true);

    expect(() => store.saveImage(Buffer.alloc(200, 0x89))).toThrow(/exceeds size limit/);
    expect(() => store.saveImage(Buffer.from("plain text"))).toThrow(/Unsupported image format/);
    expect(() => store.saveBase64Image("not!valid!base64")).toThrow(/Invalid base64/);
  });

  it("strips base64 on JSONL write and rehydrates it on buildContext", async () => {
    const dir = makeTempDir("tau-jsonl-img-");
    const attachments = new AttachmentStore(join(dir, "attachments"));
    const sessionPath = join(dir, "session.jsonl");
    const store = new JsonlSessionStore(sessionPath, { attachments });

    const img = attachments.saveImage(TINY_PNG, "ui.png");
    await store.append({
      id: "e1",
      parentId: null,
      timestamp: 1000,
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "Check screenshot" }, img],
        timestamp: 1000,
      },
    });

    const rawJsonl = readFileSync(sessionPath, "utf8");
    expect(rawJsonl).toContain(img.attachmentId!);
    expect(rawJsonl).not.toContain(TINY_PNG.toString("base64"));

    const rebuilt = await store.buildContext("e1");
    expect(rebuilt).toHaveLength(1);
    const imgBlock = rebuilt[0]?.content.find((b) => b.type === "image");
    expect(imgBlock?.type).toBe("image");
    if (imgBlock?.type === "image") {
      expect(imgBlock.data).toBe(TINY_PNG.toString("base64"));
      expect(imgBlock.attachmentId).toBe(img.attachmentId);
    }
  });
});

describe("TauAgent runtime model switching & vision guard", () => {
  it("switches model between turns, persists model_change, rejects mid-run switch, and forwards reasoningEffort", async () => {
    const dir = makeTempDir("tau-switch-");
    const sessionStore = new JsonlSessionStore(join(dir, "session.jsonl"));
    const recordedCalls: Array<{ model: string; reasoningEffort?: string }> = [];

    let releaseFirstTurn: (() => void) | null = null;
    const providerA: LLMProvider = {
      name: "provider-a",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        recordedCalls.push({
          model: params.model,
          ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
        });
        await new Promise<void>((r) => {
          releaseFirstTurn = r;
        });
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: params.model,
            timestamp: Date.now(),
            content: [{ type: "text", text: "from-a" }],
          },
        };
      },
    };

    const providerB: LLMProvider = {
      name: "provider-b",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        recordedCalls.push({
          model: params.model,
          ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
        });
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: params.model,
            timestamp: Date.now(),
            content: [{ type: "text", text: "from-b" }],
          },
        };
      },
    };

    const agent = new TauAgent({
      provider: providerA,
      model: "model-a",
      providerLabel: "ollama-cloud",
      profile: "main",
      sessionStore,
      systemPrompt: "test",
    });

    // Mid-run switch must be rejected
    const runPromise = (async () => {
      for await (const _ev of agent.run("first")) {
        // drain
      }
    })();
    while (!releaseFirstTurn) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await expect(
      agent.switchModel({
        provider: providerB,
        model: "model-b",
        providerLabel: "deepseek",
        profile: "reasoner",
        reasoningEffort: "high",
      })
    ).rejects.toThrow(/in progress/);

    (releaseFirstTurn as () => void)();
    await runPromise;

    // Between-turn switch succeeds and appends model_change
    await agent.switchModel({
      provider: providerB,
      model: "model-b",
      providerLabel: "deepseek",
      profile: "reasoner",
      reasoningEffort: "high",
      supportsImages: false,
    });

    const recorded = await agent.getRecordedModelChange();
    expect(recorded?.profile).toBe("reasoner");
    expect(recorded?.model).toBe("model-b");
    expect(recorded?.reasoningEffort).toBe("high");

    // Next turn uses providerB + reasoningEffort: "high"
    for await (const _ev of agent.run("second")) {
      // drain
    }
    expect(recordedCalls).toEqual([
      { model: "model-a" },
      { model: "model-b", reasoningEffort: "high" },
    ]);

    // Vision guard rejects image when supportsImages === false without calling provider
    const callCountBefore = recordedCalls.length;
    const visionEvents = [];
    for await (const ev of agent.run([
      { type: "text", text: "describe this" },
      { type: "image", mimeType: "image/png", data: TINY_PNG.toString("base64") },
    ])) {
      visionEvents.push(ev);
    }
    expect(recordedCalls.length).toBe(callCountBefore);
    expect(visionEvents.some((e) => e.type === "llm_event" && e.event.type === "error")).toBe(true);
    expect(visionEvents.at(-1)).toEqual({
      type: "turn_end",
      reason: "error",
      errorCode: "INVALID_STATE",
    });
  });

  it("SessionCompactor replaces images with text placeholders and forwards reasoningEffort", async () => {
    let capturedPrompt = "";
    let capturedEffort: string | undefined;
    const compactorProvider: LLMProvider = {
      name: "fast-compactor",
      async *stream(params: LLMStreamParams): AsyncGenerator<LLMStreamEvent, void, void> {
        capturedEffort = params.reasoningEffort;
        const first = params.messages[0]?.content[0];
        if (first?.type === "text") capturedPrompt = first.text;
        yield { type: "text_delta", delta: "Dense summary." };
        yield {
          type: "message_done",
          message: {
            role: "assistant",
            model: params.model,
            timestamp: Date.now(),
            content: [{ type: "text", text: "Dense summary." }],
          },
        };
      },
    };

    const compactor = new SessionCompactor({
      provider: compactorProvider,
      model: "fast-model",
      reasoningEffort: "low",
    });

    const messages: Message[] = [
      {
        role: "user",
        timestamp: 1,
        content: [
          { type: "text", text: "See error:" },
          {
            type: "image",
            mimeType: "image/png",
            data: TINY_PNG.toString("base64"),
            sourcePath: "error.png",
          },
        ],
      },
    ];

    const entry = await compactor.compact({
      messages,
      parentId: "root",
      signal: new AbortController().signal,
    });
    expect(entry.summary).toBe("Dense summary.");
    expect(capturedEffort).toBe("low");
    expect(capturedPrompt).toContain("[image: error.png]");
    expect(capturedPrompt).not.toContain(TINY_PNG.toString("base64"));
  });
});
