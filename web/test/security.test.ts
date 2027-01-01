import { afterEach, expect, test, vi } from "vitest";
import * as sessions from "@/app/api/sessions/route";
import * as transcript from "@/app/api/sessions/[id]/transcript/route";
import * as link from "@/app/api/sessions/[id]/link/route";
import * as finish from "@/app/api/sessions/[id]/live/finish/route";
import * as liveSegment from "@/app/api/sessions/[id]/live/segment/route";
import { hasValidAudioSignature } from "@/lib/server/api";
import { fetchPageText } from "@/lib/server/clients/search";
import { assertSafePublicUrl, isPrivateIpAddress } from "@/lib/server/links";
import { toSources } from "@/lib/server/retrieve";
import nextConfig from "../next.config";
import { Client, fileForm } from "./routes";

const savedEnv = { ...process.env };
let client: Client | null = null;

afterEach(() => {
  client?.close();
  client = null;
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
});

test("IDOR: unowned callers cannot list or mutate another user's session, while public view works", async () => {
  client = new Client();
  const sid = await client.newSession("Private Talk");

  // Attacker without owner cookie cannot enumerate sessions
  const listRes = await sessions.GET(new Request("http://test.local/api/sessions"), undefined);
  expect(await listRes.json()).toEqual([]);

  // Owner cookie lists own session
  const ownListRes = await client.listSessions();
  expect(((await ownListRes.json()) as { id: string }[]).some((s) => s.id === sid)).toBe(true);

  // Attacker with no cookie or forged cookie gets 403 on all mutating session endpoints
  const attackerHeaders = { "content-type": "application/json", cookie: `verbatim_sessions=${sid}.forgedmac` };
  const ctx = { params: Promise.resolve({ id: sid }) };

  expect(
    (await transcript.POST(new Request(`http://test.local/api/sessions/${sid}/transcript`, { method: "POST", headers: attackerHeaders, body: JSON.stringify({ text: "Mars has two moons." }) }), ctx)).status,
  ).toBe(403);
  expect(
    (await link.POST(new Request(`http://test.local/api/sessions/${sid}/link`, { method: "POST", headers: attackerHeaders, body: JSON.stringify({ url: "https://example.com" }) }), ctx)).status,
  ).toBe(403);
  expect(
    (await liveSegment.POST(new Request(`http://test.local/api/sessions/${sid}/live/segment`, { method: "POST", headers: attackerHeaders, body: JSON.stringify({ text: "Mars has two moons." }) }), ctx)).status,
  ).toBe(403);
  expect(
    (await finish.POST(new Request(`http://test.local/api/sessions/${sid}/live/finish`, { method: "POST", headers: attackerHeaders }), ctx)).status,
  ).toBe(403);

  // View-only share endpoint stays intentionally readable by unguessable session id
  const viewRes = await client.getSession(sid);
  expect(viewRes.status).toBe(200);
});

test("CSRF: cross-site Origin POST is rejected with 403 while same-origin passes", async () => {
  client = new Client();

  const crossSite = await sessions.POST(
    new Request("https://verbatim.example/api/sessions", {
      method: "POST",
      headers: {
        host: "verbatim.example",
        origin: "https://attacker.evil",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "CSRF Test" }),
    }),
    undefined,
  );
  expect(crossSite.status).toBe(403);

  const sameOrigin = await sessions.POST(
    new Request("https://verbatim.example/api/sessions", {
      method: "POST",
      headers: {
        host: "verbatim.example",
        origin: "https://verbatim.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Same Origin OK" }),
    }),
    undefined,
  );
  expect(sameOrigin.status).toBe(201);
});

test("SSRF: private/metadata IP ranges and redirects to internal IPs are blocked", async () => {
  for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.4.2", "192.168.1.10", "169.254.169.254", "100.64.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    expect(isPrivateIpAddress(ip)).toBe(true);
  }
  expect(isPrivateIpAddress("8.8.8.8")).toBe(false);
  await expect(assertSafePublicUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/public web pages/i);

  const visited: string[] = [];
  const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
    const u = String(input);
    visited.push(u);
    if (u === "https://redirector.example.org/start") {
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    }
    return new Response("secret metadata", { status: 200 });
  });

  const out = await fetchPageText("https://redirector.example.org/start", "", fakeFetch as unknown as typeof fetch);
  expect(out).toBeNull();
  expect(visited).toEqual(["https://redirector.example.org/start"]);
});

test("XSS: non-http(s) source URLs are filtered out by toSources", () => {
  const sources = toSources([
    { url: "javascript:alert(1)", title: "Evil", content: "bad", raw_content: "Long enough text for extraction".repeat(3) },
    { url: "https://science.nasa.gov/mars", title: "NASA", content: "Mars has two moons", raw_content: null },
  ]);
  expect(Object.keys(sources)).toEqual(["S1"]);
  expect(sources.S1.url).toBe("https://science.nasa.gov/mars");
});

test("Uploads: audio magic-byte validation accepts real headers and rejects disguised payloads", async () => {
  expect(hasValidAudioSignature(new Uint8Array([0x49, 0x44, 0x33, 0x03]))).toBe(true); // MP3 ID3
  expect(hasValidAudioSignature(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true); // WebM
  expect(hasValidAudioSignature(new Uint8Array([0x52, 0x49, 0x46, 0x46]))).toBe(true); // WAV
  expect(hasValidAudioSignature(new Uint8Array([0x4f, 0x67, 0x67, 0x53]))).toBe(true); // OGG
  expect(hasValidAudioSignature(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]))).toBe(false); // MZ PE exe

  client = new Client();
  const sid = await client.newSession("Upload Test");
  const badRes = await client.audio(sid, fileForm("fake.mp3", "<html><script>alert(1)</script></html>"));
  expect(badRes.status).toBe(415);
});

test("JSON body size guard rejects payloads above 256 KB with 413", async () => {
  client = new Client();
  const big = "a".repeat(270 * 1024);
  const res = await sessions.POST(
    new Request("http://test.local/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: big }),
    }),
    undefined,
  );
  expect(res.status).toBe(413);
});

test("Next.js config enforces CSP, HSTS, COOP, and disables source maps / X-Powered-By", async () => {
  expect(nextConfig.poweredByHeader).toBe(false);
  expect(nextConfig.productionBrowserSourceMaps).toBe(false);
  const rules = await nextConfig.headers!();
  const headerNames = new Set(rules[0].headers.map((h) => h.key));
  expect(headerNames.has("Content-Security-Policy")).toBe(true);
  expect(headerNames.has("Strict-Transport-Security")).toBe(true);
  expect(headerNames.has("Cross-Origin-Opener-Policy")).toBe(true);
  expect(headerNames.has("X-Frame-Options")).toBe(true);
  expect(headerNames.has("X-Content-Type-Options")).toBe(true);
});
