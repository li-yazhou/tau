export type WebSearchProviderName = "deepseek" | "ollama";
export type WebSearchProviderMode = "auto" | WebSearchProviderName | "none";

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly publishedAt?: string;
}

export interface WebSearchResponse {
  readonly provider: WebSearchProviderName;
  readonly query: string;
  readonly results: readonly WebSearchResultItem[];
}

export interface WebFetchResponse {
  readonly provider: WebSearchProviderName;
  readonly url: string;
  readonly title?: string;
  readonly content: string;
}

export interface WebSearchOptions {
  readonly count?: number;
  readonly needContent?: boolean;
  readonly signal: AbortSignal;
}

export interface WebFetchOptions {
  readonly signal: AbortSignal;
}

export interface WebSearchProvider {
  readonly name: WebSearchProviderName;
  search(query: string, options: WebSearchOptions): Promise<WebSearchResponse>;
  fetch(url: string, options: WebFetchOptions): Promise<WebFetchResponse>;
}

export interface HttpSearchProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof globalThis.fetch;
}

export interface CreateWebSearchProviderOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly mode?: WebSearchProviderMode;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onWarning?: (message: string) => void;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const DEFAULT_OLLAMA_BASE_URL = "https://ollama.com";

function clampCount(count: number | undefined): number {
  const n = count ?? 5;
  return Math.max(1, Math.min(10, Math.floor(n)));
}

function combineSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function readString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

async function postJson(params: {
  url: string;
  apiKey: string;
  body: Record<string, unknown>;
  signal: AbortSignal;
  timeoutMs: number;
  fetchImpl: typeof globalThis.fetch;
  providerLabel: string;
}): Promise<Record<string, unknown>> {
  const res = await params.fetchImpl(params.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(params.body),
    signal: combineSignal(params.signal, params.timeoutMs),
  });

  const rawText = await res.text();
  if (!res.ok) {
    const preview = rawText.trim().slice(0, 300);
    throw new Error(
      `${params.providerLabel} request failed (${res.status} ${res.statusText})${preview ? `: ${preview}` : ""}`
    );
  }

  if (!rawText.trim()) {
    throw new Error(
      `${params.providerLabel} returned an empty 200 response (quota or rate limit may be exceeded)`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `${params.providerLabel} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const record = asRecord(parsed);
  if (!record) {
    throw new Error(`${params.providerLabel} returned unexpected non-object JSON payload`);
  }
  return record;
}

function parseResultItems(
  payload: Record<string, unknown>,
  options?: { readonly preferContent?: boolean }
): WebSearchResultItem[] {
  const dataObj = asRecord(payload["data"]);
  const rawList =
    (Array.isArray(payload["results"]) ? payload["results"] : null) ??
    (Array.isArray(payload["items"]) ? payload["items"] : null) ??
    (Array.isArray(payload["data"]) ? payload["data"] : null) ??
    (dataObj && Array.isArray(dataObj["results"]) ? dataObj["results"] : null) ??
    [];

  const snippetKeys = options?.preferContent
    ? ["content", "summary", "snippet", "description", "text"]
    : ["summary", "snippet", "content", "description", "text"];

  const items: WebSearchResultItem[] = [];
  for (const entry of rawList) {
    const obj = asRecord(entry);
    if (!obj) continue;
    const url = readString(obj, ["url", "link", "href"]);
    const title = readString(obj, ["title", "name"]) || url || "(untitled)";
    const snippet = readString(obj, snippetKeys);
    const publishedAt = readString(obj, ["published_at", "publishedAt", "date", "published"]);
    if (!url && !snippet) continue;
    items.push({
      title,
      url,
      snippet,
      ...(publishedAt ? { publishedAt } : {}),
    });
  }
  return items;
}

/**
 * DeepSeek standalone Search & Fetch REST API provider:
 * - POST /v1/tools/search
 * - POST /v1/tools/fetch
 */
export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly name = "deepseek" as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: HttpSearchProviderOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_DEEPSEEK_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async search(query: string, options: WebSearchOptions): Promise<WebSearchResponse> {
    const payload = await postJson({
      url: `${this.baseUrl}/v1/tools/search`,
      apiKey: this.apiKey,
      body: {
        query,
        count: clampCount(options.count),
        ...(options.needContent !== undefined ? { need_content: options.needContent } : {}),
      },
      signal: options.signal,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      providerLabel: "DeepSeek web_search",
    });

    return {
      provider: this.name,
      query,
      results: parseResultItems(payload, { preferContent: options.needContent === true }),
    };
  }

  async fetch(url: string, options: WebFetchOptions): Promise<WebFetchResponse> {
    const payload = await postJson({
      url: `${this.baseUrl}/v1/tools/fetch`,
      apiKey: this.apiKey,
      body: { url },
      signal: options.signal,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      providerLabel: "DeepSeek web_fetch",
    });

    const dataObj = asRecord(payload["data"]) ?? payload;
    const title = readString(dataObj, ["title", "name"]);
    const content = readString(dataObj, ["markdown", "content", "text", "body"]);

    return {
      provider: this.name,
      url,
      ...(title ? { title } : {}),
      content,
    };
  }
}

/**
 * Ollama Cloud Web Search & Fetch REST API provider:
 * - POST /api/web_search
 * - POST /api/web_fetch
 */
export class OllamaSearchProvider implements WebSearchProvider {
  readonly name = "ollama" as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: HttpSearchProviderOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async search(query: string, options: WebSearchOptions): Promise<WebSearchResponse> {
    const payload = await postJson({
      url: `${this.baseUrl}/api/web_search`,
      apiKey: this.apiKey,
      body: {
        query,
        max_results: clampCount(options.count),
      },
      signal: options.signal,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      providerLabel: "Ollama web_search",
    });

    return {
      provider: this.name,
      query,
      results: parseResultItems(payload),
    };
  }

  async fetch(url: string, options: WebFetchOptions): Promise<WebFetchResponse> {
    const payload = await postJson({
      url: `${this.baseUrl}/api/web_fetch`,
      apiKey: this.apiKey,
      body: { url },
      signal: options.signal,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      providerLabel: "Ollama web_fetch",
    });

    const title = readString(payload, ["title", "name"]);
    const content = readString(payload, ["content", "markdown", "text"]);

    return {
      provider: this.name,
      url,
      ...(title ? { title } : {}),
      content,
    };
  }
}

function parseSearchMode(raw: string | undefined): WebSearchProviderMode {
  const normalized = (raw ?? "auto").trim().toLowerCase();
  if (
    normalized === "auto" ||
    normalized === "deepseek" ||
    normalized === "ollama" ||
    normalized === "none"
  ) {
    return normalized;
  }
  return "auto";
}

/**
 * Resolves a WebSearchProvider based on `TAU_SEARCH_PROVIDER` (`auto` | `deepseek` | `ollama` | `none`):
 * - `none`: disabled (returns null, zero tool token overhead)
 * - `deepseek`: requires `DEEPSEEK_API_KEY`
 * - `ollama`: requires `OLLAMA_API_KEY`
 * - `auto` (default): prefers DeepSeek if `DEEPSEEK_API_KEY` is set, otherwise falls back to Ollama if `OLLAMA_API_KEY` is set
 */
export function createWebSearchProvider(
  options: CreateWebSearchProviderOptions = {}
): WebSearchProvider | null {
  const env = options.env ?? process.env;
  const mode = options.mode ?? parseSearchMode(env["TAU_SEARCH_PROVIDER"]);
  if (mode === "none") {
    return null;
  }

  const deepseekKey = env["DEEPSEEK_API_KEY"]?.trim() ?? "";
  const ollamaKey = env["OLLAMA_API_KEY"]?.trim() ?? "";
  const deepseekBaseUrl = env["DEEPSEEK_BASE_URL"]?.trim() || undefined;
  const ollamaBaseUrl = env["OLLAMA_SEARCH_BASE_URL"]?.trim() || undefined;

  const common = {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  };

  if (mode === "deepseek") {
    if (!deepseekKey) {
      options.onWarning?.(
        "[tau:web] TAU_SEARCH_PROVIDER=deepseek is set, but DEEPSEEK_API_KEY is missing; web tools disabled."
      );
      return null;
    }
    return new DeepSeekSearchProvider({
      apiKey: deepseekKey,
      ...(deepseekBaseUrl ? { baseUrl: deepseekBaseUrl } : {}),
      ...common,
    });
  }

  if (mode === "ollama") {
    if (!ollamaKey) {
      options.onWarning?.(
        "[tau:web] TAU_SEARCH_PROVIDER=ollama is set, but OLLAMA_API_KEY is missing; web tools disabled."
      );
      return null;
    }
    return new OllamaSearchProvider({
      apiKey: ollamaKey,
      ...(ollamaBaseUrl ? { baseUrl: ollamaBaseUrl } : {}),
      ...common,
    });
  }

  // auto mode
  if (deepseekKey) {
    return new DeepSeekSearchProvider({
      apiKey: deepseekKey,
      ...(deepseekBaseUrl ? { baseUrl: deepseekBaseUrl } : {}),
      ...common,
    });
  }
  if (ollamaKey) {
    return new OllamaSearchProvider({
      apiKey: ollamaKey,
      ...(ollamaBaseUrl ? { baseUrl: ollamaBaseUrl } : {}),
      ...common,
    });
  }

  return null;
}
