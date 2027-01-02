import { NextResponse } from "next/server";
import { handler, liveAllowanceSeconds, requireAuth, trustedUnivoCorsHeaders } from "@/lib/server/api";
import { getDeps } from "@/lib/server/deps";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: trustedUnivoCorsHeaders(req) });
}

export const GET = handler(async (req: Request) => {
  const auth = await requireAuth(req);
  const store = getDeps().store;
  const userRow = await store.upsertUser(auth);
  const usage = await store.getUsage(userRow.uid);
  const limitSeconds = liveAllowanceSeconds(userRow.plan_tier, userRow.role);

  return NextResponse.json(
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
});
