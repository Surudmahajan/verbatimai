import { HttpError, enforceAndRecordUsage, handler, json, readJson, requireAuth, requireKeys, requireSession, requireSessionOwner, startOnce, str, type RouteCtx } from "@/lib/server/api";
import { background, getDeps } from "@/lib/server/deps";
import { LinkError, assertSafePublicUrl } from "@/lib/server/links";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { runLink } from "@/lib/server/run";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Check a news article or a YouTube video (from its captions). */
export const POST = handler(async (req: Request, { params }: RouteCtx) => {
  const user = await requireAuth(req);
  const { id } = await params;
  const raw = str(await readJson(req), "url", { min: 8, max: 2000 });
  requireKeys();
  const row = await requireSession(id);
  requireSessionOwner(req, id, row, user);
  let url: string;
  try {
    url = await assertSafePublicUrl(raw);
  } catch (exc) {
    if (exc instanceof LinkError) throw new HttpError(422, exc.message);
    throw exc;
  }
  await enforceRateLimit(req, "run");
  await enforceAndRecordUsage(user, 0, 1);
  await startOnce(id, row);
  background(() => runLink(getDeps(), id, url), id);
  return json({ status: "queued" }, 202);
});
