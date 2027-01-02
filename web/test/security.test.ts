import { afterEach, expect, test, vi } from "vitest";
import * as authSession from "@/app/api/auth/session/route";
import * as authMe from "@/app/api/auth/me/route";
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

test("Auth & IDOR: unauthenticated requests get 401, attackers get 403, while view-only report stays 200", async () => {
  client = new Client();
  const sid = await client.newSession("Private Talk");

  // Unauthenticated caller gets 401 on protected routes (no anonymous access)
  const anonList = await sessions.GET(new Request("http://test.local/api/sessions"), undefined);
  expect(anonList.status).toBe(401);
  const anonCreate = await sessions.POST(
    new Request("http://test.local/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Anon" }) }),
    undefined,
  );
  expect(anonCreate.status).toBe(401);

  // Authenticated owner lists own session
  const ownListRes = await client.listSessions();
  expect(((await ownListRes.json()) as { id: string }[]).some((s) => s.id === sid)).toBe(true);

  // Second authenticated user (attacker) cannot see or mutate owner's session
  const attackerHeaders = {
    "content-type": "application/json",
    authorization: "Bearer test-fb-attacker",
    cookie: `verbatim_sessions=${sid}.forgedmac`,
  };
  const attackerList = await sessions.GET(new Request("http://test.local/api/sessions", { headers: attackerHeaders }), undefined);
  expect(attackerList.status).toBe(200);
  expect(await attackerList.json()).toEqual([]);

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

  // View-only share endpoint stays readable without sign-in
  const { GET: sessionGet } = await import("@/app/api/sessions/[id]/route");
  const viewRes = await sessionGet(new Request(`http://test.local/api/sessions/${sid}`), ctx);
  expect(viewRes.status).toBe(200);
});

test("CSRF: cross-site Origin POST is rejected with 403 while same-origin passes", async () => {
  client = new Client();

  const crossSite = await sessions.POST(
    new Request("https://verbatim.example/api/sessions", {
      method: "POST",
      headers: client.authHeaders({
        host: "verbatim.example",
        origin: "https://attacker.evil",
        "content-type": "application/json",
      }),
      body: JSON.stringify({ title: "CSRF Test" }),
    }),
    undefined,
  );
  expect(crossSite.status).toBe(403);

  const sameOrigin = await sessions.POST(
    new Request("https://verbatim.example/api/sessions", {
      method: "POST",
      headers: client.authHeaders({
        host: "verbatim.example",
        origin: "https://verbatim.example",
        "content-type": "application/json",
      }),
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
      headers: client.authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ title: big }),
    }),
    undefined,
  );
  expect(res.status).toBe(413);
});

test("Firebase Auth session cookie + free tier live-minute quota enforcement", async () => {
  client = new Client();
  const authRes = await authSession.POST(
    new Request("http://test.local/api/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id_token: "test-fb-quota-user" }),
    }),
    undefined,
  );
  expect(authRes.status).toBe(200);
  const setCookie = authRes.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("verbatim_auth=");
  const authCookie = setCookie.match(/verbatim_auth=([^;]+)/)?.[0] ?? "";

  const meRes = await authMe.GET(
    new Request("http://test.local/api/auth/me", { headers: { cookie: authCookie } }),
    undefined,
  );
  expect(meRes.status).toBe(200);
  const meBody = (await meRes.json()) as { user: { uid: string }; usage: { live_mins_limit: number } };
  expect(meBody.user.uid).toBe("uid-quota-user");
  expect(meBody.usage.live_mins_limit).toBe(30);

  // Exhaust free 30-min (1800s) allowance and confirm live segment rejects with 429
  await client.deps.store.addUsage("uid-quota-user", 1800, 1);
  client.authToken = "test-fb-quota-user";
  const sid = await client.newSession("Quota Cap");
  const overRes = await client.liveSegment(sid, { text: "Mars has two moons.", offset_s: 0 });
  expect(overRes.status).toBe(429);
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

test("Admin RBAC: ADMIN_EMAILS promotes verified admin, blocks non-admins with 403, and allows Univo CORS PATCH", async () => {
  client = new Client();
  const adminOverview = await import("@/app/api/admin/overview/route");
  const adminUsers = await import("@/app/api/admin/users/route");
  const adminPatch = await import("@/app/api/admin/users/[uid]/route");

  // Unauthenticated blocked with 401
  const anonRes = await adminOverview.GET(new Request("http://test.local/api/admin/overview"), undefined);
  expect(anonRes.status).toBe(401);

  // Regular user gets 403
  const regularRes = await adminOverview.GET(
    new Request("http://test.local/api/admin/overview", {
      headers: { authorization: "Bearer test-fb-regular" },
    }),
    undefined,
  );
  expect(regularRes.status).toBe(403);

  // Configured ADMIN_EMAILS gets promoted on session creation and passes RBAC + Univo CORS
  process.env.ADMIN_EMAILS = "boss-admin@univo.test";
  process.env.UNIVO_APP_URL = "https://univosystems.vercel.app";

  const ssoRes = await authSession.POST(
    new Request("https://verbatim.example/api/auth/univo-session", {
      method: "POST",
      headers: {
        host: "verbatim.example",
        origin: "https://univosystems.vercel.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id_token: "test-fb-boss-admin" }),
    }),
    undefined,
  );
  expect(ssoRes.status).toBe(200);
  expect(ssoRes.headers.get("access-control-allow-origin")).toBe("https://univosystems.vercel.app");

  const ovRes = await adminOverview.GET(
    new Request("https://verbatim.example/api/admin/overview", {
      headers: {
        origin: "https://univosystems.vercel.app",
        authorization: "Bearer test-fb-boss-admin",
      },
    }),
    undefined,
  );
  expect(ovRes.status).toBe(200);

  const listRes = await adminUsers.GET(
    new Request("https://verbatim.example/api/admin/users", {
      headers: { authorization: "Bearer test-fb-boss-admin" },
    }),
    undefined,
  );
  expect(listRes.status).toBe(200);

  const patchRes = await adminPatch.PATCH(
    new Request("https://verbatim.example/api/admin/users/uid-regular", {
      method: "PATCH",
      headers: {
        host: "verbatim.example",
        origin: "https://univosystems.vercel.app",
        "content-type": "application/json",
        authorization: "Bearer test-fb-boss-admin",
      },
      body: JSON.stringify({ plan_tier: "pro", reset_usage: true }),
    }),
    { params: Promise.resolve({ uid: "uid-regular" }) },
  );
  expect(patchRes.status).toBe(200);
  const patched = (await patchRes.json()) as { user: { plan_tier: string } };
  expect(patched.user.plan_tier).toBe("pro");
});
