import { HttpError, enforceAndRecordUsage, handler, json, readAudio, readForm, requireAuth, requireKeys, requireSession, requireSessionOwner, requireSpeech, startOnce, type RouteCtx } from "@/lib/server/api";
import { background, getDeps } from "@/lib/server/deps";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { runAudio } from "@/lib/server/run";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = handler(async (req: Request, { params }: RouteCtx) => {
  const user = await requireAuth(req);
  const { id } = await params;
  const form = await readForm(req);
  requireKeys();
  requireSpeech();
  const row = await requireSession(id);
  requireSessionOwner(req, id, row, user);
  const [name, data] = await readAudio(form, "audio.webm");
  if (!data.length) throw new HttpError(400, "empty audio file");
  await enforceRateLimit(req, "run");
  await enforceAndRecordUsage(user, 30, 1);
  await startOnce(id, row);
  background(() => runAudio(getDeps(), id, name, data), id);
  return json({ status: "queued" }, 202);
});
