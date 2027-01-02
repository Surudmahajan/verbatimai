import { NextResponse } from "next/server";
import { handler, requireAdmin, trustedUnivoCorsHeaders } from "@/lib/server/api";
import { getDeps } from "@/lib/server/deps";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: trustedUnivoCorsHeaders(req) });
}

export const GET = handler(
  async (req: Request) => {
    await requireAdmin(req);
    const overview = await getDeps().store.adminOverview();
    return NextResponse.json(overview, { status: 200, headers: trustedUnivoCorsHeaders(req) });
  },
  { allowUnivoOrigin: true },
);
