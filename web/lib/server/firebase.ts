/**
 * Server-side Firebase ID token verification for Verbatim (Phase 3 Univo SSO).
 * Verifies RS256 signatures directly against Google's official Firebase JWKS using Node `node:crypto`
 * (avoiding Next.js/Vercel Turbopack `serverExternalPackages` bundling issues with `firebase-admin`),
 * and checks token revocation / account disablement via Identity Toolkit when service-account credentials exist.
 */
import { createPublicKey, createSign, verify as cryptoVerify, type JsonWebKey, type KeyObject } from "node:crypto";

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
  provider: string;
}

const g = globalThis as unknown as {
  __verbatimFirebaseVerifier?: (token: string) => Promise<VerifiedFirebaseUser>;
  __verbatimJwksCache?: { keys: Map<string, KeyObject>; expiresAt: number };
  __verbatimGoogleTokenCache?: { accessToken: string; expiresAt: number };
};

const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

export function setFirebaseVerifierHook(fn: ((token: string) => Promise<VerifiedFirebaseUser>) | undefined): void {
  g.__verbatimFirebaseVerifier = fn;
}

function getProjectId(): string {
  return (process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "").trim();
}

export function firebaseServerConfigured(): boolean {
  if (g.__verbatimFirebaseVerifier) return true;
  return Boolean(getProjectId());
}

function parseMaxAgeMs(cacheControl: string | null): number {
  const m = /max-age=(\d+)/i.exec(cacheControl || "");
  const sec = m ? Number(m[1]) : 300;
  return Math.min(Math.max(sec, 60), 3600) * 1000;
}

async function fetchJwks(forceRefresh = false): Promise<Map<string, KeyObject>> {
  const now = Date.now();
  if (!forceRefresh && g.__verbatimJwksCache && g.__verbatimJwksCache.expiresAt > now) {
    return g.__verbatimJwksCache.keys;
  }
  const resp = await fetch(JWKS_URL, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(`FIREBASE_JWKS_HTTP_${resp.status}`);
  }
  const body = (await resp.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const map = new Map<string, KeyObject>();
  for (const jwk of body.keys ?? []) {
    if (!jwk.kid) continue;
    map.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
  }
  if (map.size === 0) {
    throw new Error("FIREBASE_JWKS_EMPTY");
  }
  g.__verbatimJwksCache = {
    keys: map,
    expiresAt: now + parseMaxAgeMs(resp.headers.get("cache-control")),
  };
  return map;
}

async function getGoogleIdentityToken(): Promise<string | null> {
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL ?? "").trim();
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY ?? "").trim().replace(/\\n/g, "\n");
  if (!clientEmail || !privateKey) return null;

  const now = Date.now();
  if (g.__verbatimGoogleTokenCache && g.__verbatimGoogleTokenCache.expiresAt > now + 60_000) {
    return g.__verbatimGoogleTokenCache.accessToken;
  }

  const nowSec = Math.floor(now / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claimsB64 = Buffer.from(
    JSON.stringify({
      iss: clientEmail,
      scope: "https://www.googleapis.com/auth/identitytoolkit",
      aud: "https://oauth2.googleapis.com/token",
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString("base64url");
  const signingInput = `${headerB64}.${claimsB64}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  const sigB64 = signer.sign(privateKey).toString("base64url");

  const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${signingInput}.${sigB64}`,
    }),
  });
  if (!tokenResp.ok) {
    throw new Error(`FIREBASE_OAUTH_HTTP_${tokenResp.status}`);
  }
  const tokenJson = (await tokenResp.json()) as { access_token?: string; expires_in?: number };
  if (!tokenJson.access_token) {
    throw new Error("FIREBASE_OAUTH_MISSING_TOKEN");
  }
  g.__verbatimGoogleTokenCache = {
    accessToken: tokenJson.access_token,
    expiresAt: now + Math.max(Number(tokenJson.expires_in ?? 3600) - 120, 60) * 1000,
  };
  return tokenJson.access_token;
}

async function verifyNotRevoked(projectId: string, uid: string, authTimeSec: number): Promise<void> {
  const accessToken = await getGoogleIdentityToken();
  if (!accessToken) return;

  const resp = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ localId: [uid] }),
    },
  );
  if (!resp.ok) {
    throw new Error(`FIREBASE_LOOKUP_HTTP_${resp.status}`);
  }
  const body = (await resp.json()) as { users?: { disabled?: boolean; validSince?: string | number }[] };
  const acct = body.users?.[0];
  if (!acct) throw new Error("FIREBASE_USER_NOT_FOUND");
  if (acct.disabled) throw new Error("FIREBASE_USER_DISABLED");
  if (acct.validSince !== undefined) {
    const validSinceSec = Number(acct.validSince);
    if (Number.isFinite(validSinceSec) && authTimeSec < validSinceSec) {
      throw new Error("FIREBASE_TOKEN_REVOKED");
    }
  }
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser> {
  const token = (idToken ?? "").trim();
  if (!token) throw new Error("FIREBASE_TOKEN_MISSING");
  if (g.__verbatimFirebaseVerifier) {
    return g.__verbatimFirebaseVerifier(token);
  }

  const projectId = getProjectId();
  if (!projectId) throw new Error("FIREBASE_CONFIG_MISSING");

  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("FIREBASE_JWT_MALFORMED");
  const [headerB64, payloadB64, sigB64] = parts;

  let header: { alg?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    throw new Error("FIREBASE_JWT_DECODE_ERROR");
  }

  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new Error("FIREBASE_JWT_HEADER_INVALID");
  }

  let keys = await fetchJwks(false);
  let pubKey = keys.get(header.kid);
  if (!pubKey) {
    keys = await fetchJwks(true);
    pubKey = keys.get(header.kid);
  }
  if (!pubKey) throw new Error("FIREBASE_UNKNOWN_KID");

  const sigOk = cryptoVerify(
    "RSA-SHA256",
    Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
    pubKey,
    Buffer.from(sigB64, "base64url"),
  );
  if (!sigOk) throw new Error("FIREBASE_SIGNATURE_INVALID");

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(payload.exp ?? 0);
  const iat = Number(payload.iat ?? 0);
  const authTime = Number(payload.auth_time ?? 0);
  if (!Number.isFinite(exp) || exp <= nowSec - 60) throw new Error("FIREBASE_TOKEN_EXPIRED");
  if (!Number.isFinite(iat) || iat > nowSec + 300) throw new Error("FIREBASE_IAT_FUTURE");
  if (!Number.isFinite(authTime) || authTime > nowSec + 300) throw new Error("FIREBASE_AUTH_TIME_FUTURE");
  if (payload.aud !== projectId) throw new Error("FIREBASE_AUDIENCE_MISMATCH");
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error("FIREBASE_ISSUER_MISMATCH");

  const uid = String(payload.sub || payload.user_id || "").trim();
  const email = String(payload.email || "").trim().toLowerCase();
  if (!uid || uid.length > 128 || !email) {
    throw new Error("FIREBASE_CLAIMS_INCOMPLETE");
  }

  await verifyNotRevoked(projectId, uid, authTime);

  const fbMeta = (payload.firebase as Record<string, unknown> | undefined) ?? {};
  return {
    uid,
    email,
    emailVerified: Boolean(payload.email_verified),
    name: String(payload.name || email.split("@")[0] || "Builder").trim(),
    provider: String(fbMeta.sign_in_provider || "firebase"),
  };
}
