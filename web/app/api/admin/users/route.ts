import { NextResponse } from "next/server";
import { handler, liveAllowanceSeconds, requireAdmin, trustedUnivoCorsHeaders } from "@/lib/server/api";
import { getDeps } from "@/lib/server/deps";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: trustedUnivoCorsHeaders(req) });
}

export const GET = handler(
  async (req: Request) => {
    await requireAdmin(req);
    const u = new URL(req.url);
    const search = u.searchParams.get("search") ?? "";
    const rawLimit = Number(u.searchParams.get("limit") ?? "100");
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 200) : 100;
    const rows = await getDeps().store.adminListUsers(search, limit);

    return NextResponse.json(
      {
        users: rows.map(({ user, usage }) => {
          const limitSec = liveAllowanceSeconds(user.plan_tier, user.role);
          return {
            ...user,
            live_seconds_used: usage.live_seconds_used,
            live_mins_used: Math.round(usage.live_seconds_used / 60),
            live_mins_limit: limitSec === null ? null : Math.round(limitSec / 60),
            checks_count: usage.checks_count,
            period_key: usage.period_key,
          };
        }),
      },
      { status: 200, headers: trustedUnivoCorsHeaders(req) },
    );
  },
  { allowUnivoOrigin: true },
);
