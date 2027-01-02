import { NextResponse } from "next/server";
import { clearAuthSessionCookie, handler, trustedUnivoCorsHeaders } from "@/lib/server/api";

export const dynamic = "force-dynamic";

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: trustedUnivoCorsHeaders(req) });
}

export const POST = handler(async (req: Request) => {
  const res = NextResponse.json({ ok: true }, { status: 200, headers: trustedUnivoCorsHeaders(req) });
  return clearAuthSessionCookie(res);
});
