/**
 * Server-side Firebase ID token verification for Verbatim (Phase 3 Univo SSO).
 * Uses Firebase Admin SDK (`verifyIdToken(..., true)` with revocation check).
 */
import { cert, getApp, getApps, initializeApp, type App } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
  provider: string;
}

const g = globalThis as unknown as {
  __verbatimFirebaseVerifier?: (token: string) => Promise<VerifiedFirebaseUser>;
};

export function setFirebaseVerifierHook(fn: ((token: string) => Promise<VerifiedFirebaseUser>) | undefined): void {
  g.__verbatimFirebaseVerifier = fn;
}

export function firebaseServerConfigured(): boolean {
  if (g.__verbatimFirebaseVerifier) return true;
  return Boolean(
    process.env.FIREBASE_PROJECT_ID?.trim()
    && process.env.FIREBASE_CLIENT_EMAIL?.trim()
    && process.env.FIREBASE_PRIVATE_KEY?.trim(),
  );
}

function getFirebaseAdminApp(): App {
  const projectId = (process.env.FIREBASE_PROJECT_ID ?? "").trim();
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL ?? "").trim();
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY ?? "").trim().replace(/\\n/g, "\n");
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error("FIREBASE_CONFIG_MISSING");
  }
  const appName = `verbatim-${projectId}`;
  const existing = getApps().find((a) => a.name === appName);
  if (existing) return existing;
  return initializeApp({ credential: cert({ projectId, clientEmail, privateKey }), projectId }, appName);
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser> {
  const token = (idToken ?? "").trim();
  if (!token) throw new Error("FIREBASE_TOKEN_MISSING");
  if (g.__verbatimFirebaseVerifier) {
    return g.__verbatimFirebaseVerifier(token);
  }
  const app = getFirebaseAdminApp();
  const decoded = await getAuth(app).verifyIdToken(token, true);
  const uid = String(decoded.uid || decoded.sub || "").trim();
  const email = String(decoded.email || "").trim().toLowerCase();
  if (!uid || !email) {
    throw new Error("FIREBASE_CLAIMS_INCOMPLETE");
  }
  const fbMeta = (decoded.firebase as Record<string, unknown> | undefined) ?? {};
  return {
    uid,
    email,
    emailVerified: Boolean(decoded.email_verified),
    name: String(decoded.name || email.split("@")[0] || "Builder").trim(),
    provider: String(fbMeta.sign_in_provider || "firebase"),
  };
}
