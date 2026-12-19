import { existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import type { Context, Hono } from "hono";
import type { ApprovalOutcome } from "@tau/core";

export const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export const WEBUI_NOT_BUILT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Tau Control Plane</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 48px 20px; }
    .box { max-width: 560px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px 28px; box-shadow: 0 1px 3px rgba(15,23,42,.06); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #475569; line-height: 1.6; margin: 8px 0; }
    code { background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 5px; padding: 2px 6px; font-size: 13px; color: #0f172a; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Tau Control Plane (τ = 2π)</h1>
    <p>控制面 API 已就绪，但轻量 WebUI 尚未构建（未找到 <code>packages/web/dist/index.html</code>）。</p>
    <p>构建静态产物：<code>pnpm web:build</code>，然后刷新本页。</p>
    <p>或启动前端热更新调试：<code>pnpm web:dev</code>（自动代理至本控制面）。</p>
  </div>
</body>
</html>`;

export function parseApprovalDecision(
  body: Record<string, unknown>
): { ok: true; decision: ApprovalOutcome } | { ok: false; error: string } {
  const rawOutcome = body["outcome"];
  if (rawOutcome === "allow_once" || rawOutcome === "allow_session" || rawOutcome === "deny") {
    return { ok: true, decision: rawOutcome };
  }
  const rawApproved = body["approved"];
  if (typeof rawApproved === "boolean") {
    return { ok: true, decision: rawApproved ? "allow_once" : "deny" };
  }
  return {
    ok: false,
    error: "Field 'approved' (boolean) or 'outcome' ('allow_once'|'allow_session'|'deny') is required",
  };
}

export async function readJsonBodySafe(c: Context): Promise<Record<string, unknown>> {
  const raw = (await c.req.text()).trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

export function formatSseFrame(eventName: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function formatSseComment(comment: string): Uint8Array {
  return new TextEncoder().encode(`: ${comment}\n\n`);
}

export function resolveStaticAsset(webDistDir: string, pathname: string): string | null {
  const rootDir = resolve(webDistDir);
  const indexHtml = join(rootDir, "index.html");
  if (!existsSync(indexHtml)) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  const trimmed = decoded.replace(/^\/+/, "");
  if (trimmed.length > 0) {
    const candidate = resolve(rootDir, trimmed);
    if (
      (candidate === rootDir || candidate.startsWith(`${rootDir}/`)) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    ) {
      return candidate;
    }
    if (extname(trimmed)) {
      return null;
    }
  }

  return indexHtml;
}

async function readStreamBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

/**
 * Lightweight Fetch-to-Node adapter used when `createTauRequestHandler` is invoked
 * with minimal in-process PassThrough mocks (e.g., sandboxed unit tests without `rawHeaders`).
 */
export async function invokeAppWithMinimalNodeStream(
  app: Hono,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://127.0.0.1").toString();
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }

  const abortController = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  res.on("close", onClose);

  try {
    const init: RequestInit = {
      method,
      headers,
      signal: abortController.signal,
    };
    if (method !== "GET" && method !== "HEAD") {
      const bodyBuf = await readStreamBody(req);
      if (bodyBuf.length > 0) {
        init.body = new Uint8Array(bodyBuf);
      }
    }

    const response = await app.fetch(new Request(url, init));
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    res.writeHead(response.status, responseHeaders);
    res.flushHeaders?.();

    if (!response.body) {
      res.end();
      return;
    }

    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || res.writableEnded) break;
        if (value) {
          res.write(Buffer.from(value));
        }
      }
    } finally {
      reader.releaseLock();
      if (!res.writableEnded) {
        res.end();
      }
    }
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    res.off("close", onClose);
  }
}
