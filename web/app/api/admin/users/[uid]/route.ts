import { NextResponse } from "next/server";
import { HttpError, handler, liveAllowanceSeconds, readJson, requireAdmin, trustedUnivoCorsHeaders } from "@/lib/server/api";
import { getDeps } from "@/lib/server/deps";

export const dynamic = "force-dynamic";

const ALLOWED_PLANS = new Set(["free", "pro", "max", "enterprise", "exempt"]);
const ALLOWED_ROLES = new Set(["user", "admin"]);

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: trustedUnivoCorsHeaders(req) });
}

export const PATCH = handler(
  async (req: Request, { params }: { params: Promise<{ uid: string }> }) => {
    const actor = await requireAdmin(req);
    const { uid } = await params;
    const body = await readJson(req);

    const patch: { plan_tier?: string; role?: string; reset_usage?: boolean } = {};
    if (body.plan_tier !== undefined) {
      if (typeof body.plan_tier !== "string" || !ALLOWED_PLANS.has(body.plan_tier.trim().toLowerCase())) {
        throw new HttpError(422, "plan_tier must be free, pro, max, enterprise, or exempt.");
      }
      const normalized = body.plan_tier.trim().toLowerCase();
      patch.plan_tier = normalized === "enterprise" ? "max" : normalized;
    }
    if (body.role !== undefined) {
      if (typeof body.role !== "string" || !ALLOWED_ROLES.has(body.role.trim().toLowerCase())) {
        throw new HttpError(422, "role must be user or admin.");
      }
      const nextRole = body.role.trim().toLowerCase();
      if (uid === actor.uid && nextRole !== "admin") {
        throw new HttpError(400, "Cannot remove your own admin role.");
      }
      patch.role = nextRole;
    }
    if (body.reset_usage !== undefined) {
      patch.reset_usage = Boolean(body.reset_usage);
    }

    const updated = await getDeps().store.adminUpdateUser(uid, patch);
    if (!updated) throw new HttpError(404, "User not found.");

    const limitSec = liveAllowanceSeconds(updated.user.plan_tier, updated.user.role);
    return NextResponse.json(
      {
        user: {
          ...updated.user,
          live_seconds_used: updated.usage.live_seconds_used,
          live_mins_used: Math.round(updated.usage.live_seconds_used / 60),
          live_mins_limit: limitSec === null ? null : Math.round(limitSec / 60),
          checks_count: updated.usage.checks_count,
          period_key: updated.usage.period_key,
        },
      },
      { status: 200, headers: trustedUnivoCorsHeaders(req) },
    );
  },
  { allowUnivoOrigin: true },
);
