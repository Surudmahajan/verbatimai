import { handler, json, jsonWithSessionCookie, readJson, str, verifiedSessionIds } from "@/lib/server/api";
import { getDeps } from "@/lib/server/deps";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { pyStrip } from "@/lib/server/text";

export const dynamic = "force-dynamic";

export const POST = handler(async (req: Request) => {
  const title = str(await readJson(req), "title", { max: 200, def: "Untitled session" });
  await enforceRateLimit(req, "session");
  const id = await getDeps().store.createSession(pyStrip(title) || "Untitled session");
  return jsonWithSessionCookie(req, id, { id }, 201);
});

export const GET = handler(async (req: Request) => {
  const owned = verifiedSessionIds(req);
  if (owned.size === 0) return json([]);
  const all = await getDeps().store.listSessions();
  return json(all.filter((s) => owned.has(s.id)));
});
