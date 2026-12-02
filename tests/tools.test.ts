import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeToolSafely } from "../src/core/tool.js";
import { bashTool, editTool, readTool, writeTool } from "../src/tools/index.js";

describe("builtin coding tools", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "nano-pi-tools-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("writes, reads with pagination, and edits uniquely", async () => {
    const signal = new AbortController().signal;

    const writeRes = await executeToolSafely(
      writeTool,
      { path: "nested/hello.txt", content: "line1\nline2\nline3\nline4" },
      { cwd: workDir, signal }
    );
    expect(writeRes.isError).toBeFalsy();

    const readRes = await executeToolSafely(
      readTool,
      { path: "nested/hello.txt", offset: 2, limit: 2 },
      { cwd: workDir, signal }
    );
    expect(readRes.isError).toBeFalsy();
    expect(readRes.content).toContain("lines 2-3 of 4");
    expect(readRes.content).toContain("2 | line2");
    expect(readRes.content).toContain("3 | line3");

    const editRes = await executeToolSafely(
      editTool,
      { path: "nested/hello.txt", oldText: "line2", newText: "LINE_TWO_$&" },
      { cwd: workDir, signal }
    );
    expect(editRes.isError).toBeFalsy();

    const finalContent = await readFile(join(workDir, "nested/hello.txt"), "utf8");
    expect(finalContent).toBe("line1\nLINE_TWO_$&\nline3\nline4");
  });

  it("rejects ambiguous edit matches and workspace path traversal", async () => {
    const signal = new AbortController().signal;

    await executeToolSafely(
      writeTool,
      { path: "dup.txt", content: "foo\nbar\nfoo" },
      { cwd: workDir, signal }
    );

    const dupRes = await executeToolSafely(
      editTool,
      { path: "dup.txt", oldText: "foo", newText: "baz" },
      { cwd: workDir, signal }
    );
    expect(dupRes.isError).toBe(true);
    expect(dupRes.content).toContain("matched 2 times");

    const escapeRes = await executeToolSafely(
      readTool,
      { path: "../../etc/passwd" },
      { cwd: workDir, signal }
    );
    expect(escapeRes.isError).toBe(true);
    expect(escapeRes.content).toContain("escapes workspace root");
  });

  it("runs bash with live progress streaming and kills process group on abort", async () => {
    const progressChunks: string[] = [];
    const okRes = await executeToolSafely(
      bashTool,
      { command: "echo hello-bash && echo err-line >&2" },
      {
        cwd: workDir,
        signal: new AbortController().signal,
        onProgress: (chunk) => progressChunks.push(chunk),
      }
    );
    expect(okRes.isError).toBe(false);
    expect(okRes.content).toContain("hello-bash");
    expect(okRes.content).toContain("err-line");
    expect(progressChunks.join("")).toContain("hello-bash");

    // Verify AbortSignal terminates child + spawned subshell promptly
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 120);

    const startMs = Date.now();
    const abortRes = await executeToolSafely(
      bashTool,
      { command: "sleep 10 & wait", timeoutMs: 5000 },
      { cwd: workDir, signal: abortController.signal }
    );
    const elapsedMs = Date.now() - startMs;

    expect(abortRes.isError).toBe(true);
    expect(abortRes.content).toContain("Command aborted by user");
    expect(elapsedMs).toBeLessThan(2000);
  });
});
