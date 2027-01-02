import { enforceAndRecordUsage, handler, json, readJson, requireAuth, requireKeys, requireSession, requireSessionOwner, startOnce, str, type RouteCtx } from "@/lib/server/api";
import { background, getDeps } from "@/lib/server/deps";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { runTranscript } from "@/lib/server/run";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = handler(async (req: Request, { params }: RouteCtx) => {
  const user = await requireAuth(req);
  const { id } = await params;
  const text = str(await readJson(req), "text", { min: 10, max: 30_000 });
  requireKeys();
  const row = await requireSession(id);
  requireSessionOwner(req, id, row, user);
  await enforceRateLimit(req, "run");
  await enforceAndRecordUsage(user, 0, 1);
  await startOnce(id, row);
  background(() => runTranscript(getDeps(), id, text), id);
  return json({ status: "queued" }, 202);
});
