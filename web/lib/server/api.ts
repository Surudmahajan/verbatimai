/** Route helpers: CSRF origin check, session ownership cookies (anti-IDOR), upload validation, and safe error formatting. */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getSettings, isAdminEmail, keysConfigured, speechConfigured } from "./config";
import { getDeps, skipKeyCheck } from "./deps";
import { verifyFirebaseIdToken } from "./firebase";
import type { SessionRow, UserRow } from "./store/types";
import { cpLen } from "./text";

const OWNER_COOKIE = "verbatim_sessions";
const AUTH_COOKIE = "verbatim_auth";
const MAX_OWNED_COOKIES = 25;
const MAX_JSON_BYTES = 256 * 1024;
const AUTH_TTL_MS = 5 * 24 * 3600 * 1000;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface AuthUser {
  uid: string;
  email: string;
  name: string;
}

export function liveAllowanceSeconds(planTier: string, role = "user"): number | null {
  if (role === "admin") return null;
  const t = (planTier || "free").trim().toLowerCase();
  if (t === "exempt") return null;
  if (t === "pro") return 500 * 60;
  if (t === "max" || t === "enterprise") return 2_500 * 60;
  return 30 * 60;
}

const gSecret = globalThis as unknown as { __verbatimCookieSecret?: string };
function sessionSecret(): string {
  const configured = (process.env.VERBATIM_SESSION_SECRET ?? "").trim();
  if (configured) return configured;
  if (!gSecret.__verbatimCookieSecret) {
    gSecret.__verbatimCookieSecret = randomBytes(32).toString("hex");
  }
  return gSecret.__verbatimCookieSecret;
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly detail: unknown, readonly headers?: HeadersInit) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
}

export const json = (body: unknown, status = 200, headers?: HeadersInit) => NextResponse.json(body, { status, headers });

export type RouteCtx = { params: Promise<{ id: string }> };

function expectedHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const h = req.headers.get("x-forwarded-host") || req.headers.get("host");
  if (h) hosts.add(h.split(",")[0].trim().toLowerCase());
  for (const envHost of [process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.SITE_URL]) {
    if (!envHost) continue;
    try {
      const normalized = envHost.startsWith("http") ? new URL(envHost).host : envHost;
      if (normalized) hosts.add(normalized.toLowerCase());
    } catch {
      // ignore invalid URL env
    }
  }
  return hosts;
}

function isTrustedUnivoOrigin(originHeader: string | null): boolean {
  const origin = (originHeader ?? "").trim().replace(/\/$/, "");
  if (!origin) return false;
  const allowed = new Set<string>(["http://localhost:5173", "http://127.0.0.1:5173"]);
  for (const envOrigin of [process.env.UNIVO_APP_URL, process.env.SITE_URL]) {
    if (envOrigin?.trim()) allowed.add(envOrigin.trim().replace(/\/$/, ""));
  }
  return allowed.has(origin);
}

/** Block cross-site POST/PUT/PATCH/DELETE requests from untrusted browser origins (CSRF). */
export function verifySameOrigin(req: Request, allowUnivoOrigin = false): void {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return;
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  const source = origin || referer;
  if (!source) return;
  if (allowUnivoOrigin && isTrustedUnivoOrigin(origin || source)) return;
  let sourceHost: string;
  try {
    sourceHost = new URL(source).host.toLowerCase();
  } catch {
    throw new HttpError(403, "Cross-site request blocked");
  }
  const allowed = expectedHosts(req);
  if (allowed.size > 0 && !allowed.has(sourceHost)) {
    throw new HttpError(403, "Cross-site request blocked");
  }
}

export function signSessionToken(sessionId: string): string {
  const mac = createHmac("sha256", sessionSecret()).update(sessionId).digest("hex").slice(0, 32);
  return `${sessionId}.${mac}`;
}

function verifyToken(token: string): string | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const sid = token.slice(0, dot);
  const expected = signSessionToken(sid);
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return sid;
}

function parseCookieValue(cookieHeader: string | null, name: string): string {
  if (!cookieHeader) return "";
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return "";
}

/** Return the set of session IDs cryptographically signed in this caller's HttpOnly cookie or X-Session-Token. */
export function verifiedSessionIds(req: Request): Set<string> {
  const ids = new Set<string>();
  const rawCookie = parseCookieValue(req.headers.get("cookie"), OWNER_COOKIE);
  if (rawCookie) {
    for (const tok of rawCookie.split(",")) {
      const sid = verifyToken(tok.trim());
      if (sid) ids.add(sid);
    }
  }
  const headerTok = req.headers.get("x-session-token")?.trim();
  if (headerTok) {
    const sid = verifyToken(headerTok);
    if (sid) ids.add(sid);
  }
  return ids;
}

export function requireSessionOwner(req: Request, sessionId: string, row?: SessionRow | null, user?: AuthUser | null): void {
  if (row?.user_id) {
    if (user?.uid && row.user_id === user.uid) return;
    if (verifiedSessionIds(req).has(sessionId)) return;
    throw new HttpError(403, "Forbidden: you do not own this session.");
  }
  if (!verifiedSessionIds(req).has(sessionId)) {
    throw new HttpError(403, "Forbidden: you do not own this session.");
  }
}

function signAuthCookieValue(user: AuthUser): string {
  const payload = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + AUTH_TTL_MS }), "utf8").toString("base64url");
  const mac = createHmac("sha256", sessionSecret()).update(`auth:${payload}`).digest("base64url");
  return `${payload}.${mac}`;
}

function verifyAuthCookieValue(raw: string): AuthUser | null {
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = createHmac("sha256", sessionSecret()).update(`auth:${payload}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      uid?: string;
      email?: string;
      name?: string;
      exp?: number;
    };
    if (!parsed.uid || !parsed.email || typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null;
    return { uid: parsed.uid, email: parsed.email, name: parsed.name || parsed.email.split("@")[0] || "Builder" };
  } catch {
    return null;
  }
}

export async function resolveAuthUser(req: Request): Promise<AuthUser | null> {
  const authHeader = req.headers.get("authorization") ?? "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (!token) throw new HttpError(401, "Missing Bearer token.");
    try {
      const fb = await verifyFirebaseIdToken(token);
      const user = await getDeps().store.upsertUser({
        uid: fb.uid,
        email: fb.email,
        name: fb.name,
        promoteAdmin: isAdminEmail(fb.email, fb.emailVerified),
      });
      return { uid: user.uid, email: user.email, name: user.name };
    } catch {
      throw new HttpError(401, "Invalid or expired Firebase authentication token.");
    }
  }
  const cookieVal = parseCookieValue(req.headers.get("cookie"), AUTH_COOKIE);
  if (!cookieVal) return null;
  return verifyAuthCookieValue(cookieVal);
}

export async function requireAuth(req: Request): Promise<AuthUser> {
  const user = await resolveAuthUser(req);
  if (!user) {
    throw new HttpError(401, "Sign in required. Authenticate with Univo / Google to continue.");
  }
  return user;
}

export async function requireAdmin(req: Request): Promise<UserRow> {
  const auth = await requireAuth(req);
  const store = getDeps().store;
  let row = await store.getUser(auth.uid);
  if (!row) {
    row = await store.upsertUser({ uid: auth.uid, email: auth.email, name: auth.name });
  }
  if (row.role !== "admin") {
    throw new HttpError(403, "Administrator access required.");
  }
  return row;
}

export function setAuthSessionCookie(req: Request, res: NextResponse, user: AuthUser): NextResponse {
  const isHttps = req.headers.get("x-forwarded-proto") === "https" || process.env.VERCEL === "1";
  res.cookies.set(AUTH_COOKIE, signAuthCookieValue(user), {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: Math.floor(AUTH_TTL_MS / 1000),
  });
  return res;
}

export function clearAuthSessionCookie(res: NextResponse): NextResponse {
  res.cookies.delete(AUTH_COOKIE);
  return res;
}

export async function enforceAndRecordUsage(
  user: AuthUser,
  liveSecondsDelta = 0,
  checksDelta = 1,
): Promise<{ user: UserRow; limitSeconds: number | null; usedSeconds: number }> {
  const store = getDeps().store;
  const row = await store.upsertUser(user);
  const limitSeconds = liveAllowanceSeconds(row.plan_tier, row.role);
  const current = await store.getUsage(row.uid);
  if (limitSeconds !== null && liveSecondsDelta > 0 && current.live_seconds_used + liveSecondsDelta > limitSeconds) {
    const mins = Math.round(limitSeconds / 60);
    throw new HttpError(429, `Monthly Verbatim live check allowance reached (${mins} mins/mo on ${row.plan_tier} tier). Upgrade on Univo to continue.`);
  }
  const updated = await store.addUsage(row.uid, liveSecondsDelta, checksDelta);
  return { user: row, limitSeconds, usedSeconds: updated.live_seconds_used };
}

export function trustedUnivoCorsHeaders(req: Request): HeadersInit {
  const origin = (req.headers.get("origin") ?? "").trim().replace(/\/$/, "");
  if (!origin || !isTrustedUnivoOrigin(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Credentials": "true",
    Vary: "Origin",
  };
}

export function jsonWithSessionCookie(req: Request, sessionId: string, body: unknown, status = 201): NextResponse {
  const existing = [...verifiedSessionIds(req)].filter((id) => id !== sessionId);
  const nextIds = [sessionId, ...existing].slice(0, MAX_OWNED_COOKIES);
  const cookieVal = nextIds.map(signSessionToken).join(",");
  const res = NextResponse.json(body, { status });
  const isHttps = req.headers.get("x-forwarded-proto") === "https" || process.env.VERCEL === "1";
  res.cookies.set(OWNER_COOKIE, cookieVal, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: 30 * 24 * 3600,
  });
  return res;
}

/** Wrap a handler: checks same-origin CSRF, turns HttpError into {"detail": ...}; anything else is a plain 500. */
export function handler<C>(fn: (req: Request, ctx: C) => Promise<Response>, opts?: { allowUnivoOrigin?: boolean }) {
  return async (req: Request, ctx: C): Promise<Response> => {
    const cors = opts?.allowUnivoOrigin ? trustedUnivoCorsHeaders(req) : undefined;
    try {
      verifySameOrigin(req, Boolean(opts?.allowUnivoOrigin));
      return await fn(req, ctx);
    } catch (exc) {
      if (exc instanceof HttpError) {
        return json({ detail: exc.detail }, exc.status, { ...cors, ...exc.headers });
      }
      console.error(exc);
      return json({ detail: "Internal Server Error" }, 500, cors);
    }
  };
}

export function requireKeys(): void {
  if (skipKeyCheck()) return;
  if (!keysConfigured(getSettings())) {
    throw new HttpError(
      503,
      "API keys missing: set OPENROUTER_API_KEY or NVIDIA_API_KEY, plus a search key (PARALLEL_API_KEY, SERPER_API_KEY, JINA_API_KEY, or TAVILY_API_KEY), in .env (or Vercel env), then restart or redeploy.",
    );
  }
}

export function requireSpeech(): void {
  if (skipKeyCheck()) return;
  if (!speechConfigured(getSettings())) {
    throw new HttpError(503, "Speech-to-text isn't set up on this server, so audio can't be checked. Paste a transcript or a link instead.");
  }
}

export async function requireSession(id: string): Promise<SessionRow> {
  const row = await getDeps().store.getSessionRow(id);
  if (!row) throw new HttpError(404, "session not found");
  return row;
}

/** Move the session from "created" to "queued" exactly once; a second start is a 409. */
export async function startOnce(id: string, row: SessionRow): Promise<void> {
  if (row.status !== "created" || !(await getDeps().store.claimStart(id))) {
    const now = (await getDeps().store.getSessionRow(id))?.status ?? row.status;
    throw new HttpError(409, `session already ${now}`);
  }
}

const invalid = (loc: string[], msg: string, type: string, input?: unknown) =>
  new HttpError(422, [{ type, loc, msg, input }]);

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const contentLen = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLen) && contentLen > MAX_JSON_BYTES) {
    throw new HttpError(413, "Request body too large");
  }
  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    throw invalid(["body"], "JSON decode error", "json_invalid");
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_JSON_BYTES) {
    throw new HttpError(413, "Request body too large");
  }
  let body: unknown;
  try {
    body = JSON.parse(rawText);
  } catch {
    throw invalid(["body"], "JSON decode error", "json_invalid");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid(["body"], "Input should be a valid dictionary", "dict_type");
  }
  return body as Record<string, unknown>;
}

/** A string field with pydantic's length rules (lengths in characters). */
export function str(body: Record<string, unknown>, field: string, o: { min?: number; max?: number; def?: string } = {}): string {
  const v = body[field] ?? o.def;
  if (v === undefined) throw invalid(["body", field], "Field required", "missing");
  if (typeof v !== "string") throw invalid(["body", field], "Input should be a valid string", "string_type");
  const n = cpLen(v);
  if (o.min !== undefined && n < o.min) throw invalid(["body", field], `String should have at least ${o.min} characters`, "string_too_short");
  if (o.max !== undefined && n > o.max) throw invalid(["body", field], `String should have at most ${o.max} characters`, "string_too_long");
  return v;
}

export function int(body: Record<string, unknown>, field: string, o: { min: number; max: number; def: number }): number {
  const v = body[field] ?? o.def;
  if (typeof v !== "number" || !Number.isInteger(v)) throw invalid(["body", field], "Input should be a valid integer", "int_type");
  if (v < o.min) throw invalid(["body", field], `Input should be greater than or equal to ${o.min}`, "greater_than_equal");
  if (v > o.max) throw invalid(["body", field], `Input should be less than or equal to ${o.max}`, "less_than_equal");
  return v;
}

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // the usual Whisper-style upload limit
export const AUDIO_TYPES = [".mp3", ".wav", ".m4a", ".webm", ".ogg", ".mp4", ".flac", ".mpeg", ".mpga"];

function isDisguisedNonAudio(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const headAscii = Buffer.from(bytes.subarray(0, 64)).toString("utf8").trimStart().toLowerCase();
  if (headAscii.startsWith("<!doctype") || headAscii.startsWith("<html") || headAscii.startsWith("<script") || headAscii.startsWith("<svg")) {
    return true;
  }
  // Reject Windows PE (MZ), Linux ELF, PDF, and ZIP executables renamed to .mp3/.webm
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return true;
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true;
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return true;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return true;
  return false;
}

export function hasValidAudioSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || isDisguisedNonAudio(bytes)) return false;
  const b0 = bytes[0], b1 = bytes[1], b2 = bytes[2], b3 = bytes[3];
  // EBML/WebM/Matroska
  if (b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) return true;
  // OggS
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true;
  // RIFF (WAV)
  if (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) return true;
  // fLaC
  if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) return true;
  // MP3 ID3 tag or MPEG frame sync
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) return true;
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0) return true;
  // MP4 / M4A ("ftyp" at offset 4)
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  return false;
}

function sanitizeFilename(rawName: string, fallback: string): string {
  const base = rawName.split(/[\\/]/).pop() ?? fallback;
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return clean || fallback;
}

export async function readForm(req: Request): Promise<FormData> {
  try {
    return await req.formData();
  } catch {
    throw invalid(["body", "file"], "Field required", "missing");
  }
}

export async function readAudio(form: FormData, defaultName: string): Promise<[string, Uint8Array]> {
  const file = form.get("file");
  if (!file || typeof file === "string") throw invalid(["body", "file"], "Field required", "missing");
  const name = sanitizeFilename(file.name || defaultName, defaultName).toLowerCase();
  if (!AUDIO_TYPES.some((t) => name.endsWith(t))) {
    throw new HttpError(415, `unsupported audio type; use one of ${AUDIO_TYPES.join(", ")}`);
  }
  if (file.size > MAX_AUDIO_BYTES) throw new HttpError(413, "audio file is larger than 25 MB");
  const data = new Uint8Array(await file.arrayBuffer());
  if (isDisguisedNonAudio(data) || (!skipKeyCheck() && data.length > 0 && !hasValidAudioSignature(data))) {
    throw new HttpError(415, "uploaded file content does not match a valid audio container");
  }
  return [name, data];
}
