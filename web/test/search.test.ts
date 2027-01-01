import { afterEach, expect, test, vi } from "vitest";
import { activeSearchProviderNames, getSettings, keysConfigured } from "@/lib/server/config";
import {
  CompositeSearchClient,
  createSearchClient,
  extractHtmlReadable,
  fetchPageText,
  JinaSearchClient,
  ParallelSearchClient,
  SerperSearchClient,
} from "@/lib/server/clients/search";
import { RateLimitedError } from "@/lib/server/clients/http";

const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
});

test("extractHtmlReadable strips scripts/nav Chrome and decodes entities", () => {
  const html = `<!doctype html>
  <html>
    <head><title>ISRO &amp; Moon Mission</title></head>
    <body>
      <nav>Home | About | Login</nav>
      <script>window.__secret = "skip";</script>
      <article>
        <h1>Chandrayaan-3 Touchdown</h1>
        <p>India&apos;s Chandrayaan-3 lander Vikram touched down near the lunar south pole in August 2023.</p>
        <p>This historic mission made India the fourth nation to achieve a soft landing on the Moon, and telemetry confirmed nominal rover deployment across the crater rim.</p>
      </article>
      <footer>Copyright 2026</footer>
    </body>
  </html>`;

  const [title, text] = extractHtmlReadable(html);
  expect(title).toBe("ISRO & Moon Mission");
  expect(text).toContain("India's Chandrayaan-3 lander Vikram touched down near the lunar south pole in August 2023.");
  expect(text).not.toContain("__secret");
  expect(text).not.toContain("Copyright 2026");
});

test("extractHtmlReadable rejects Cloudflare / JS wall pages", () => {
  const wall = `<html><head><title>Just a moment...</title></head><body><p>Please enable JavaScript and cookies to continue. Cloudflare security check is verifying your browser before proceeding to the destination site.</p></body></html>`;
  const [, text] = extractHtmlReadable(wall);
  expect(text).toBe("");
});

test("fetchPageText prefers free direct HTML fetch before calling Jina Reader", async () => {
  const calls: string[] = [];
  const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    return new Response(
      `<html><head><title>Sample Article</title></head><body><article><p>India's GDP grew 8.2 percent in FY24 according to official statistics released by the Ministry of Statistics and Programme Implementation in New Delhi, outpacing earlier market estimates across manufacturing and services.</p></article></body></html>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  });

  const out = await fetchPageText("https://example.org/gdp", "jina-key", fakeFetch as unknown as typeof fetch);
  expect(out?.[0]).toBe("Sample Article");
  expect(out?.[1]).toContain("GDP grew 8.2 percent in FY24");
  expect(calls).toEqual(["https://example.org/gdp"]);
});

test("fetchPageText falls back to r.jina.ai when direct fetch is blocked", async () => {
  const calls: string[] = [];
  const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://blocked.example.com/news") {
      return new Response("Forbidden", { status: 403, headers: { "content-type": "text/html" } });
    }
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer my-jina-key");
    return new Response(
      JSON.stringify({
        data: {
          title: "Recovered via Jina",
          content:
            "Full clean markdown body from Jina Reader containing exact verbatim quotes for verification by the deterministic proof gate across sentences.",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  const out = await fetchPageText(
    "https://blocked.example.com/news",
    "my-jina-key",
    fakeFetch as unknown as typeof fetch,
  );
  expect(calls).toEqual(["https://blocked.example.com/news", "https://r.jina.ai/https://blocked.example.com/news"]);
  expect(out?.[0]).toBe("Recovered via Jina");
  expect(out?.[1]).toContain("deterministic proof gate");
});

test("fetchPageText blocks private/localhost URLs via SSRF check", async () => {
  const fakeFetch = vi.fn();
  const out = await fetchPageText("http://127.0.0.1:8000/secret", "", fakeFetch as unknown as typeof fetch);
  expect(out).toBeNull();
  expect(fakeFetch).not.toHaveBeenCalled();
});

test("SerperSearchClient enriches SERP links with full-page raw_content", async () => {
  const stubFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://google.serper.dev/search") {
      expect((init?.headers as Record<string, string>)["X-API-KEY"]).toBe("serper-secret");
      return new Response(
        JSON.stringify({
          organic: [
            {
              title: "Mars Facts - NASA",
              link: "https://science.nasa.gov/mars",
              snippet: "Mars has two small moons named Phobos and Deimos.",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      `<html><head><title>Mars Facts - NASA</title></head><body><article><p>Mars has two small moons: Phobos and Deimos. They were discovered in 1877 by astronomer Asaph Hall at the US Naval Observatory and remain key targets for planetary exploration.</p></article></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  });
  vi.stubGlobal("fetch", stubFetch);

  const client = new SerperSearchClient("serper-secret", "", stubFetch as unknown as typeof fetch);
  const results = await client.search("Mars moons", 4);
  expect(results).toHaveLength(1);
  expect(results[0].url).toBe("https://science.nasa.gov/mars");
  expect(results[0].raw_content).toContain("Phobos and Deimos");
});

test("ParallelSearchClient parses results and enriches raw_content", async () => {
  const stubFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.parallel.ai/v1/search") {
      expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("parallel-secret");
      return new Response(
        JSON.stringify({
          results: [
            {
              url: "https://example.org/mars",
              title: "Mars Overview",
              excerpts: ["Mars orbits the Sun with two moons."],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      `<html><head><title>Mars Overview</title></head><body><article><p>Mars has two small moons, Phobos and Deimos, which orbit close to the Martian equator and provide clues about early solar system asteroid capture dynamics.</p></article></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  });
  vi.stubGlobal("fetch", stubFetch);

  const client = new ParallelSearchClient("parallel-secret", "", stubFetch as unknown as typeof fetch);
  const results = await client.search("Mars moons", 3);
  expect(results[0].content).toBe("Mars orbits the Sun with two moons.");
  expect(results[0].raw_content).toContain("Phobos and Deimos");
});

test("CompositeSearchClient fails over cleanly when primary hits rate limit", async () => {
  const composite = new CompositeSearchClient([
    {
      name: "Parallel",
      client: {
        search: async () => {
          throw new RateLimitedError("Parallel rate-limited (HTTP 429)");
        },
        extract: async () => ["", ""],
      },
    },
    {
      name: "Serper",
      client: {
        search: async () => [
          {
            url: "https://example.edu/article",
            title: "Fallback Result",
            content: "Snippet",
            raw_content: "Full page content from fallback search provider.",
          },
        ],
        extract: async () => ["", ""],
      },
    },
  ]);

  const rows = await composite.search("test claim");
  expect(rows).toHaveLength(1);
  expect(rows[0].title).toBe("Fallback Result");
});

test("config prioritizes active search providers without requiring Tavily", () => {
  Object.assign(process.env, {
    OPENROUTER_API_KEY: "or-key",
    NVIDIA_API_KEY: "",
    TAVILY_API_KEY: "",
    PARALLEL_API_KEY: "p-key",
    SERPER_API_KEY: "s-key",
    JINA_API_KEY: "",
    SEARCH_PROVIDERS: "serper,parallel",
  });

  const s = getSettings();
  expect(keysConfigured(s)).toBe(true);
  expect(activeSearchProviderNames(s)).toEqual(["Serper", "Parallel"]);
  expect(createSearchClient(s)).toBeInstanceOf(CompositeSearchClient);
  expect(new JinaSearchClient("j-key")).toBeDefined();
});
