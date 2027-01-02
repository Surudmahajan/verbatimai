import { handler, json, jsonWithSessionCookie, readJson, requireAuth, str } from "@/lib/server/api";
import { getDeps } from "@/lib/server/deps";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { pyStrip } from "@/lib/server/text";

export const dynamic = "force-dynamic";

export const POST = handler(async (req: Request) => {
  const user = await requireAuth(req);
  const title = str(await readJson(req), "title", { max: 200, def: "Untitled session" });
  await enforceRateLimit(req, "session");
  const id = await getDeps().store.createSession(pyStrip(title) || "Untitled session", "transcript", {}, user.uid);
  return jsonWithSessionCookie(req, id, { id }, 201);
});

export const GET = handler(async (req: Request) => {
  const user = await requireAuth(req);
  const mine = await getDeps().store.listSessions(50, user.uid);
  return json(mine);
});
