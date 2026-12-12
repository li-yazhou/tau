import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { validatePublicHttpUrlWithDns, type DnsLookupFn } from "@tau/core";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB hard stream cap to prevent OOM
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (compatible; TauAgent/0.3; +https://github.com/li-yazhou/tau)";

export interface LocalWebFetchOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxResponseBytes?: number;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly lookup?: DnsLookupFn;
}

export interface LocalWebFetchResult {
  readonly url: string;
  readonly title?: string;
  readonly content: string;
  readonly contentType: string;
  readonly bodyTruncated: boolean;
}

/**
 * Thrown when an initial URL, DNS lookup, or redirect target violates SSRF protection.
 * Callers MUST NOT fall back to an external fetch provider when this error is raised.
 */
export class WebFetchSsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebFetchSsrfError";
  }
}

export class LocalWebFetchHttpError extends Error {
  readonly status: number;
  readonly statusText: string;

  constructor(status: number, statusText: string, url: string) {
    super(`HTTP ${status} ${statusText} fetching ${url}`);
    this.name = "LocalWebFetchHttpError";
    this.status = status;
    this.statusText = statusText;
  }
}

function combineSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function normalizeMarkdownWhitespace(md: string): string {
  return md
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function createTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
  });
  td.remove(["script", "style", "noscript", "iframe", "svg", "template"]);
  return td;
}

interface QueryableDom {
  querySelectorAll(selector: string): Iterable<{ remove(): void }>;
}

function stripNoiseNodes(document: QueryableDom): void {
  const selectors = "script, style, noscript, iframe, svg, template";
  for (const el of Array.from(document.querySelectorAll(selectors))) {
    el.remove();
  }
}

/**
 * Extracts main article content from raw HTML using `linkedom` + `@mozilla/readability`
 * and converts it into clean Markdown via `turndown`.
 */
export function extractHtmlToMarkdown(
  html: string,
  _url?: string
): { readonly title?: string; readonly markdown: string } {
  const trimmed = html.trim();
  if (!trimmed) {
    return { markdown: "" };
  }

  const { document } = parseHTML(trimmed);
  const docTitle = document.title?.trim() || undefined;

  let articleTitle: string | undefined;
  let contentHtml = "";

  try {
    // Readability mutates the DOM in place; clone document body first for safe fallback
    const fallbackBodyHtml = document.body?.innerHTML ?? trimmed;
    const reader = new Readability(document);
    const parsed = reader.parse();
    if (parsed && parsed.content && parsed.content.trim().length > 0) {
      articleTitle = parsed.title?.trim() || docTitle;
      contentHtml = parsed.content;
    } else {
      articleTitle = docTitle;
      // Parse fresh DOM to strip script/style before fallback conversion
      const cleanDom = parseHTML(`<body>${fallbackBodyHtml}</body>`);
      stripNoiseNodes(cleanDom.document);
      contentHtml = cleanDom.document.body?.innerHTML ?? "";
    }
  } catch {
    articleTitle = docTitle;
    const cleanDom = parseHTML(trimmed);
    stripNoiseNodes(cleanDom.document);
    contentHtml = cleanDom.document.body?.innerHTML ?? trimmed;
  }

  const td = createTurndown();
  const markdown = normalizeMarkdownWhitespace(td.turndown(contentHtml));

  return {
    ...(articleTitle ? { title: articleTitle } : {}),
    markdown,
  };
}

async function readResponseTextCapped(
  res: Response,
  maxBytes: number
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (!res.body) {
    const raw = await res.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.length <= maxBytes) {
      return { text: raw, truncated: false };
    }
    return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (totalBytes + value.byteLength > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return {
    text: merged.toString("utf8"),
    truncated,
  };
}

function isBinaryContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("image/") ||
    lower.startsWith("audio/") ||
    lower.startsWith("video/") ||
    lower.includes("application/pdf") ||
    lower.includes("application/octet-stream") ||
    lower.includes("application/zip") ||
    lower.includes("application/gzip")
  );
}

function isHtmlContent(contentType: string, body: string): boolean {
  const lower = contentType.toLowerCase();
  if (lower.includes("text/html") || lower.includes("application/xhtml+xml")) {
    return true;
  }
  if (!lower) {
    const head = body.trimStart().slice(0, 64).toLowerCase();
    return head.startsWith("<!doctype html") || head.startsWith("<html");
  }
  return false;
}

/**
 * Fetches a public web page directly from the local machine with defense-in-depth SSRF guards:
 * - Validates every hop (initial URL + every 3xx `Location`) with `validatePublicHttpUrlWithDns`
 *   to block loopback, private networks, metadata IPs, and DNS rebinding.
 * - Caps redirects (default 5) and streamed response bytes (default 5 MB).
 * - Cleans HTML pages into Markdown via `linkedom` + `@mozilla/readability` + `turndown`.
 */
export async function fetchWebPageLocally(
  rawUrl: string,
  options: LocalWebFetchOptions
): Promise<LocalWebFetchResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  let currentUrl = rawUrl;
  let redirects = 0;

  while (true) {
    let validatedUrl: URL;
    try {
      const checked = await validatePublicHttpUrlWithDns(currentUrl, {
        ...(options.lookup ? { lookup: options.lookup } : {}),
      });
      validatedUrl = checked.url;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Treat SSRF/invalid/private-IP blocks as non-fallbackable security errors;
      // transient DNS resolution failures remain regular errors.
      if (/SSRF|Blocked|Unsupported URL protocol|Invalid URL|embedded credentials|empty/i.test(msg)) {
        throw new WebFetchSsrfError(msg);
      }
      throw err;
    }

    const res = await fetchImpl(validatedUrl.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
        Accept: "text/html, text/markdown, text/plain, application/json;q=0.9, */*;q=0.1",
      },
      signal: combineSignal(options.signal, timeoutMs),
    });

    if (isRedirectStatus(res.status)) {
      const location = res.headers.get("location");
      // Drain/cancel redirect body if any
      try {
        await res.body?.cancel();
      } catch {
        // Ignore
      }
      if (!location) {
        throw new LocalWebFetchHttpError(res.status, res.statusText || "Redirect without Location", validatedUrl.toString());
      }
      if (redirects >= maxRedirects) {
        throw new Error(`Too many redirects (exceeded ${maxRedirects}) while fetching ${rawUrl}`);
      }
      currentUrl = new URL(location, validatedUrl).toString();
      redirects += 1;
      continue;
    }

    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore
      }
      throw new LocalWebFetchHttpError(res.status, res.statusText || "Error", validatedUrl.toString());
    }

    const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (isBinaryContentType(contentType)) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore
      }
      throw new Error(`Unsupported binary content type "${contentType}" from ${validatedUrl.toString()}`);
    }

    const { text, truncated: bodyTruncated } = await readResponseTextCapped(res, maxResponseBytes);

    if (isHtmlContent(contentType, text)) {
      const { title, markdown } = extractHtmlToMarkdown(text, validatedUrl.toString());
      return {
        url: validatedUrl.toString(),
        ...(title ? { title } : {}),
        content: markdown,
        contentType: contentType || "text/html",
        bodyTruncated,
      };
    }

    if (contentType.toLowerCase().includes("application/json")) {
      let formattedJson = text.trim();
      try {
        formattedJson = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // Keep raw text when JSON is truncated or malformed
      }
      return {
        url: validatedUrl.toString(),
        content: `\`\`\`json\n${formattedJson}\n\`\`\``,
        contentType,
        bodyTruncated,
      };
    }

    return {
      url: validatedUrl.toString(),
      content: text.trim(),
      contentType: contentType || "text/plain",
      bodyTruncated,
    };
  }
}
