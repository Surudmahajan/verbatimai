import { enforceAndRecordUsage, handler, int, jsonWithSessionCookie, readJson, requireAuth, requireKeys, startOnce, str } from "@/lib/server/api";
import { runArena } from "@/lib/server/arena";
import { background, getDeps } from "@/lib/server/deps";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { pyStrip } from "@/lib/server/text";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Two AI agents debate the topic; every sentence goes through the same gated pipeline. */
export const POST = handler(async (req: Request) => {
  const user = await requireAuth(req);
  const body = await readJson(req);
  const rawTopic = str(body, "topic", { min: 5, max: 200 });
  const rounds = int(body, "rounds", { min: 1, max: 4, def: 2 });
  requireKeys();
  await enforceRateLimit(req, "run");
  await enforceAndRecordUsage(user, 0, 1);
  const d = getDeps();
  const topic = pyStrip(rawTopic);
  const sid = await d.store.createSession(`Arena: ${topic}`, "arena", { topic, rounds }, user.uid);
  await startOnce(sid, (await d.store.getSessionRow(sid))!);
  background(() => runArena(d, sid, topic, rounds), sid);
  return jsonWithSessionCookie(req, sid, { id: sid }, 201);
});
