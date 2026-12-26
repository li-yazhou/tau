import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeToolSafely } from "@tau/core";
import {
  bashTool,
  compileGlobRegExp,
  createBashTool,
  editTool,
  readTool,
  writeTool,
  type CommandExecutor,
} from "@tau/agent";

describe("builtin coding tools", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "tau-tools-"));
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

  it("handles CRLF edits, replaceAll, no-op guard, leading bash whitespace, binary read guard, and brace globs", async () => {
    const signal = new AbortController().signal;

    // 1) CRLF edit preserves CRLF line endings when LLM passes LF snippet from readTool
    const crlfPath = join(workDir, "win.txt");
    await writeFile(crlfPath, "alpha\r\nbeta\r\ngamma\r\n", "utf8");
    const crlfEdit = await executeToolSafely(
      editTool,
      { path: "win.txt", oldText: "alpha\nbeta", newText: "ALPHA\nBETA" },
      { cwd: workDir, signal }
    );
    expect(crlfEdit.isError).toBeFalsy();
    expect(await readFile(crlfPath, "utf8")).toBe("ALPHA\r\nBETA\r\ngamma\r\n");

    // 2) No-op edit rejected without touching backups, multi-match reports line numbers & supports replaceAll
    const noopRes = await executeToolSafely(
      editTool,
      { path: "win.txt", oldText: "ALPHA", newText: "ALPHA" },
      { cwd: workDir, signal }
    );
    expect(noopRes.isError).toBe(true);
    expect(noopRes.content).toContain("identical");

    await writeFile(join(workDir, "multi.txt"), "x=1\ny=2\nx=1\n", "utf8");
    const multiErr = await executeToolSafely(
      editTool,
      { path: "multi.txt", oldText: "x=1", newText: "x=9" },
      { cwd: workDir, signal }
    );
    expect(multiErr.isError).toBe(true);
    expect(multiErr.content).toContain("lines: 1, 3");

    const replaceAllRes = await executeToolSafely(
      editTool,
      { path: "multi.txt", oldText: "x=1", newText: "x=9", replaceAll: true },
      { cwd: workDir, signal }
    );
    expect(replaceAllRes.isError).toBeFalsy();
    expect(await readFile(join(workDir, "multi.txt"), "utf8")).toBe("x=9\ny=2\nx=9\n");

    // 3) bashTool preserves leading spaces (critical for `git status --short`)
    const wsRes = await executeToolSafely(
      bashTool,
      { command: "printf ' M modified.ts\\n'" },
      { cwd: workDir, signal }
    );
    expect(wsRes.isError).toBe(false);
    expect(wsRes.content).toBe(" M modified.ts");

    // 4) readTool rejects binary files with NUL bytes
    await writeFile(join(workDir, "blob.bin"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    const binRes = await executeToolSafely(
      readTool,
      { path: "blob.bin" },
      { cwd: workDir, signal }
    );
    expect(binRes.isError).toBe(true);
    expect(binRes.content).toContain("binary");

    // 5) compileGlobRegExp handles brace wildcards like `{*.ts,*.tsx}` without SyntaxError
    const compiled = compileGlobRegExp("{*.ts,*.tsx}");
    expect(compiled.regex.test("app.ts")).toBe(true);
    expect(compiled.regex.test("App.tsx")).toBe(true);
    expect(compiled.regex.test("app.js")).toBe(false);
  });

  it("tunes container bash default timeout/description and supports 500-line default read pagination", async () => {
    const signal = new AbortController().signal;
    const seenTimeouts: number[] = [];
    const spyExecutor: CommandExecutor = {
      name: "spy",
      async exec(opts) {
        seenTimeouts.push(opts.timeoutMs);
        return {
          output: "ok",
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          truncated: false,
        };
      },
    };

    const hostBash = createBashTool({ executor: spyExecutor });
    const containerBash = createBashTool({ executor: spyExecutor, containerMode: true });

    expect(hostBash.description).toContain("Prefer single read-only commands");
    expect(containerBash.description).not.toContain("Prefer single read-only commands");
    expect(containerBash.description).toContain("chain related inspection, build, or test commands");

    await executeToolSafely(hostBash, { command: "echo host" }, { cwd: workDir, signal });
    await executeToolSafely(containerBash, { command: "echo container" }, { cwd: workDir, signal });
    expect(seenTimeouts).toEqual([30_000, 120_000]);

    // Default read limit (500) reads a 400-line file in a single call without pagination splits
    const lines400 = Array.from({ length: 400 }, (_, i) => `row-${i + 1}`).join("\n");
    await writeFile(join(workDir, "medium.txt"), lines400, "utf8");
    const readRes = await executeToolSafely(
      readTool,
      { path: "medium.txt" },
      { cwd: workDir, signal }
    );
    expect(readRes.isError).toBeFalsy();
    expect(readRes.content).toContain("lines 1-400 of 400");
    expect(readRes.content).toContain("400 | row-400");
  });
});
