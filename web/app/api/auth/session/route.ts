import { NextResponse } from "next/server";
import {
  HttpError,
  handler,
  liveAllowanceSeconds,
  readJson,
  setAuthSessionCookie,
  trustedUnivoCorsHeaders,
} from "@/lib/server/api";
import { isAdminEmail } from "@/lib/server/config";
import { getDeps } from "@/lib/server/deps";
import { firebaseServerConfigured, verifyFirebaseIdToken } from "@/lib/server/firebase";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: trustedUnivoCorsHeaders(req) });
}

export const POST = handler(async (req: Request) => {
  if (!firebaseServerConfigured()) {
    throw new HttpError(503, "Firebase authentication is not configured on this server.");
  }
  let token = "";
  const authHeader = req.headers.get("authorization") ?? "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.slice(7).trim();
  } else {
    const body = await readJson(req);
    token = typeof body.id_token === "string"
      ? body.id_token.trim()
      : typeof body.idToken === "string"
        ? body.idToken.trim()
        : "";
  }
  if (!token) throw new HttpError(400, "id_token is required.");

  let fb;
  try {
    fb = await verifyFirebaseIdToken(token);
  } catch {
    throw new HttpError(401, "Invalid, expired, or revoked Firebase ID token.");
  }

  const store = getDeps().store;
  const userRow = await store.upsertUser({
    uid: fb.uid,
    email: fb.email,
    name: fb.name,
    promoteAdmin: isAdminEmail(fb.email, fb.emailVerified),
  });
  const usage = await store.getUsage(userRow.uid);
  const limitSeconds = liveAllowanceSeconds(userRow.plan_tier, userRow.role);

  const res = NextResponse.json(
    {
      user: {
        uid: userRow.uid,
        email: userRow.email,
        name: userRow.name,
        plan_tier: userRow.plan_tier,
        role: userRow.role,
      },
      usage: {
        period_key: usage.period_key,
        live_seconds_used: usage.live_seconds_used,
        live_mins_used: Math.round(usage.live_seconds_used / 60),
        live_mins_limit: limitSeconds === null ? null : Math.round(limitSeconds / 60),
        checks_count: usage.checks_count,
      },
    },
    { status: 200, headers: trustedUnivoCorsHeaders(req) },
  );
  return setAuthSessionCookie(req, res, { uid: userRow.uid, email: userRow.email, name: userRow.name });
}, { allowUnivoOrigin: true });
