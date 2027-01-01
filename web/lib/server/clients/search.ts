/**
 * Low-cost multi-provider web search + full-page text extraction for the Verbatim Gate.
 *
 * Strategy:
 * - Search providers run in configured priority (`Parallel` -> `Serper` -> `Jina` -> `Tavily`) with failover.
 * - Search snippets alone are too short for exact-quote verification, so candidate URLs are enriched in parallel
 *   using a free direct HTTP HTML-to-text fetch first, falling back to Jina Reader (`r.jina.ai`) only when
 *   direct HTML extraction fails or hits a JS/bot wall.
 */
import type { Settings } from "../config";
import { assertSafePublicUrl, LinkError } from "../links";
import { ValueError } from "../models";
import { cpSlice } from "../text";
import { type SearchClient, type SearchResult } from "./base";
import { ExternalAPIError, RateLimitedError, requestWithRetry } from "./http";
import { TavilyClient } from "./tavily";

const DIRECT_FETCH_TIMEOUT_MS = 2_500;
const JINA_FETCH_TIMEOUT_MS = 4_500;
const MAX_HTML_BYTES = 1_500_000;
const MIN_READABLE_CHARS = 120;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BLOCK_WALL_RE =
  /\b(enable javascript|javascript is required|attention required|just a moment|cloudflare|checking your browser|access denied|captcha)\b/i;

const ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (_, tok: string) => {
    if (tok.startsWith("#x") || tok.startsWith("#X")) {
      const cp = Number.parseInt(tok.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : " ";
    }
    if (tok.startsWith("#")) {
      const cp = Number.parseInt(tok.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : " ";
    }
    return ENTITY_MAP[tok.toLowerCase()] ?? " ";
  });
}

/** Extract readable [title, text] from raw HTML without external DOM dependencies. */
export function extractHtmlReadable(html: string): [string, string] {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  // Prefer <article> or <main> body when present to skip boilerplate chrome, falling back to full document.
  const mainMatch = /<(?:article|main)\b[^>]*>([\s\S]*?)<\/(?:article|main)>/i.exec(html);
  let cleaned = mainMatch ? mainMatch[1] : html;
  cleaned = cleaned
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|div|section|article|br|li|tr|h[1-6]|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const text = decodeEntities(cleaned)
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (text.length < MIN_READABLE_CHARS || (text.length < 700 && BLOCK_WALL_RE.test(text))) {
    return [title, ""];
  }
  return [title, text];
}

/** Fetch readable page [title, text] using free direct HTML first, then Jina Reader fallback. */
export async function fetchPageText(
  url: string,
  jinaApiKey = "",
  fetchImpl: typeof fetch = fetch,
): Promise<[string, string] | null> {
  let currentUrl: string;
  try {
    currentUrl = await assertSafePublicUrl(url);
  } catch {
    return null;
  }

  // 1. Free direct HTTP HTML/text fetch ($0, manual redirect hops validated against SSRF)
  try {
    let resp: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      resp = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: AbortSignal.timeout(DIRECT_FETCH_TIMEOUT_MS),
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get("location");
        if (!loc) {
          resp = null;
          break;
        }
        currentUrl = await assertSafePublicUrl(new URL(loc, currentUrl).toString());
        continue;
      }
      break;
    }
    if (resp && resp.ok) {
      const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("text/plain")) {
        const plain = (await resp.text()).slice(0, MAX_HTML_BYTES).trim();
        if (plain.length >= MIN_READABLE_CHARS) return ["", plain];
      } else if (!ct || ct.includes("text/html") || ct.includes("application/xhtml")) {
        const raw = (await resp.text()).slice(0, MAX_HTML_BYTES);
        const [title, text] = extractHtmlReadable(raw);
        if (text) return [title, text];
      }
    }
  } catch (exc) {
    // SSRF-blocked redirects/targets must abort immediately instead of retrying via Jina Reader
    if (exc instanceof LinkError) return null;
    // Fall through to Jina Reader
  }

  // 2. Jina Reader fallback (renders JS / parses clean Markdown)
  try {
    const safeForJina = await assertSafePublicUrl(currentUrl);
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (jinaApiKey) {
      headers.Authorization = `Bearer ${jinaApiKey}`;
    }
    const resp = await fetchImpl(`https://r.jina.ai/${safeForJina}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(JINA_FETCH_TIMEOUT_MS),
    });
    if (resp.ok) {
      const payload = (await resp.json()) as { data?: { title?: unknown; content?: unknown } };
      const title = typeof payload.data?.title === "string" ? payload.data.title.trim() : "";
      const content = typeof payload.data?.content === "string" ? payload.data.content.trim() : "";
      if (content.length >= 80 && !BLOCK_WALL_RE.test(content.slice(0, 300))) {
        return [title, content];
      }
    }
  } catch {
    // Handled by caller
  }

  return null;
}

async function enrichResultsWithPageText(
  results: SearchResult[],
  jinaApiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchResult[]> {
  return Promise.all(
    results.map(async (r) => {
      if (r.raw_content && r.raw_content.trim().length >= MIN_READABLE_CHARS) {
        return r;
      }
      const extracted = await fetchPageText(r.url, jinaApiKey, fetchImpl);
      if (!extracted) return r;
      const [pageTitle, pageText] = extracted;
      return {
        ...r,
        title: r.title || pageTitle,
        raw_content: pageText,
      };
    }),
  );
}

/** Parallel Search API (`$5/mo` recurring free credit -> `$1/1K`) + parallel page text enrichment. */
export class ParallelSearchClient implements SearchClient {
  constructor(
    private apiKey: string,
    private jinaApiKey = "",
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: string, maxResults = 5): Promise<SearchResult[]> {
    const cleanQuery = cpSlice(query, 400);
    const resp = await requestWithRetry(
      "https://api.parallel.ai/v1/search",
      {
        method: "POST",
        headers: {
          "x-api-key": this.apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          objective: cleanQuery,
          search_queries: [cleanQuery],
        }),
      },
      { service: "Parallel", timeoutMs: 20_000, fastFail429: true },
    );
    const data = (await resp.json()) as {
      results?: { url?: unknown; title?: unknown; excerpts?: unknown }[];
    };
    const raw: SearchResult[] = (data.results ?? [])
      .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
      .slice(0, maxResults)
      .map((r) => {
        const excerpts = Array.isArray(r.excerpts)
          ? r.excerpts.filter((x): x is string => typeof x === "string")
          : [];
        const excerptText = excerpts.join("\n\n").trim();
        return {
          url: String(r.url).trim(),
          title: typeof r.title === "string" ? r.title.trim() : "",
          content: excerptText.slice(0, 600),
          // Parallel returns rich multi-sentence excerpts (~1-2KB); skip redundant page fetches when present.
          raw_content: excerptText.length >= 350 ? excerptText : null,
        };
      });
    return enrichResultsWithPageText(raw, this.jinaApiKey, this.fetchImpl);
  }

  async extract(url: string): Promise<[string, string]> {
    const out = await fetchPageText(url, this.jinaApiKey, this.fetchImpl);
    if (!out || !out[1].trim()) {
      throw new ValueError("couldn't read any text from that page (it may be paywalled or need JavaScript)");
    }
    return out;
  }
}

/** Serper.dev Google SERP API (`2,500` free queries, `$0.30-$1.00/1K`) + parallel page text enrichment. */
export class SerperSearchClient implements SearchClient {
  constructor(
    private apiKey: string,
    private jinaApiKey = "",
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: string, maxResults = 5): Promise<SearchResult[]> {
    const cleanQuery = cpSlice(query, 400);
    const resp = await requestWithRetry(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": this.apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          q: cleanQuery,
          num: Math.min(Math.max(maxResults, 1), 10),
        }),
      },
      { service: "Serper", timeoutMs: 20_000, fastFail429: true },
    );
    const data = (await resp.json()) as {
      organic?: { link?: unknown; title?: unknown; snippet?: unknown }[];
    };
    const raw: SearchResult[] = (data.organic ?? [])
      .filter((r) => typeof r.link === "string" && r.link.trim().length > 0)
      .slice(0, maxResults)
      .map((r) => ({
        url: String(r.link).trim(),
        title: typeof r.title === "string" ? r.title.trim() : "",
        content: typeof r.snippet === "string" ? r.snippet.trim() : "",
        raw_content: null,
      }));
    return enrichResultsWithPageText(raw, this.jinaApiKey, this.fetchImpl);
  }

  async extract(url: string): Promise<[string, string]> {
    const out = await fetchPageText(url, this.jinaApiKey, this.fetchImpl);
    if (!out || !out[1].trim()) {
      throw new ValueError("couldn't read any text from that page (it may be paywalled or need JavaScript)");
    }
    return out;
  }
}

/** Jina Search API (`s.jina.ai`, `10M` free tokens, `~$0.50/1K` searches with full Markdown). */
export class JinaSearchClient implements SearchClient {
  constructor(
    private apiKey: string,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: string, maxResults = 5): Promise<SearchResult[]> {
    const cleanQuery = encodeURIComponent(cpSlice(query, 400));
    const resp = await requestWithRetry(
      `https://s.jina.ai/${cleanQuery}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
      },
      { service: "Jina", timeoutMs: 25_000, fastFail429: true },
    );
    const data = (await resp.json()) as {
      data?: { url?: unknown; title?: unknown; content?: unknown; description?: unknown }[];
    };
    return (data.data ?? [])
      .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
      .slice(0, maxResults)
      .map((r) => {
        const content = typeof r.content === "string" ? r.content.trim() : "";
        const desc = typeof r.description === "string" ? r.description.trim() : "";
        return {
          url: String(r.url).trim(),
          title: typeof r.title === "string" ? r.title.trim() : "",
          content: desc || content.slice(0, 500),
          raw_content: content || null,
        };
      });
  }

  async extract(url: string): Promise<[string, string]> {
    const out = await fetchPageText(url, this.apiKey, this.fetchImpl);
    if (!out || !out[1].trim()) {
      throw new ValueError("couldn't read any text from that page (it may be paywalled or need JavaScript)");
    }
    return out;
  }
}

export interface SearchProviderEntry {
  name: string;
  client: SearchClient;
}

/** Failover wrapper trying configured search clients in priority order (mirrors ChatClient LLM failover). */
export class CompositeSearchClient implements SearchClient {
  constructor(
    private providers: SearchProviderEntry[],
    private jinaApiKey = "",
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: string, maxResults = 5): Promise<SearchResult[]> {
    let lastErr: unknown;
    for (let i = 0; i < this.providers.length; i++) {
      const { name, client } = this.providers[i];
      try {
        const results = await client.search(query, maxResults);
        if (results.length > 0 || i === this.providers.length - 1) {
          return results;
        }
      } catch (exc) {
        if (exc instanceof RateLimitedError || exc instanceof ExternalAPIError) {
          console.warn(`${name} search unavailable (${exc.message}); failing over`);
          lastErr = exc;
          continue;
        }
        throw exc;
      }
    }
    if (lastErr) throw lastErr;
    return [];
  }

  async extract(url: string): Promise<[string, string]> {
    const direct = await fetchPageText(url, this.jinaApiKey, this.fetchImpl);
    if (direct && direct[1].trim()) return direct;

    for (const { client } of this.providers) {
      if (client instanceof TavilyClient) {
        return client.extract(url);
      }
    }
    throw new ValueError("couldn't read any text from that page (it may be paywalled or need JavaScript)");
  }
}

/** Build the ordered failover SearchClient from environment settings. */
export function createSearchClient(s: Settings, fetchImpl: typeof fetch = fetch): SearchClient {
  const registry: Record<string, () => SearchProviderEntry | null> = {
    parallel: () =>
      s.parallelApiKey
        ? { name: "Parallel", client: new ParallelSearchClient(s.parallelApiKey, s.jinaApiKey, fetchImpl) }
        : null,
    serper: () =>
      s.serperApiKey
        ? { name: "Serper", client: new SerperSearchClient(s.serperApiKey, s.jinaApiKey, fetchImpl) }
        : null,
    jina: () => (s.jinaApiKey ? { name: "Jina", client: new JinaSearchClient(s.jinaApiKey, fetchImpl) } : null),
    tavily: () => (s.tavilyApiKey ? { name: "Tavily", client: new TavilyClient(s.tavilyApiKey) } : null),
  };

  const entries: SearchProviderEntry[] = [];
  const seen = new Set<string>();
  for (const id of [...s.searchProviders, "parallel", "serper", "jina", "tavily"]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const built = registry[id]?.();
    if (built) entries.push(built);
  }

  if (entries.length === 0) {
    return new TavilyClient(s.tavilyApiKey);
  }
  return new CompositeSearchClient(entries, s.jinaApiKey, fetchImpl);
}
