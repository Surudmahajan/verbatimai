import { HttpError, enforceAndRecordUsage, handler, json, readJson, requireAuth, requireKeys, requireSession, requireSessionOwner, str, type RouteCtx } from "@/lib/server/api";
import { background, getDeps } from "@/lib/server/deps";
import { enforceRateLimit } from "@/lib/server/rateLimit";
import { runLiveTextSegment } from "@/lib/server/run";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Accept one live transcript phrase from browser speech recognition or client captioning.
 * Starts the live session cleanly on the first segment without requiring server Whisper STT keys.
 */
export const POST = handler(async (req: Request, { params }: RouteCtx) => {
  const user = await requireAuth(req);
  const { id } = await params;
  const body = await readJson(req);
  const text = str(body, "text", { min: 5, max: 2000 });
  const rawOffset = body.offset_s ?? 0;
  if (typeof rawOffset !== "number" || !Number.isFinite(rawOffset) || rawOffset < 0 || rawOffset > 6 * 3600) {
    throw new HttpError(422, [{ type: "float_parsing", loc: ["body", "offset_s"], msg: "offset_s must be between 0 and 21600", input: rawOffset }]);
  }
  const speaker = typeof body.speaker === "string" && body.speaker.trim() ? body.speaker.trim().slice(0, 60) : null;

  requireKeys();
  const store = getDeps().store;
  let row = await requireSession(id);
  requireSessionOwner(req, id, row, user);
  if (row.status === "created" && (await store.claimStart(id, "live"))) {
    await store.setSession(id, { source_type: "live" });
    await store.emit(id, "status", { status: "live" });
    row = { ...row, status: "live" };
  } else {
    row = await requireSession(id);
  }
  if (row.status !== "live") throw new HttpError(409, `session already ${row.status}`);
  if (row.meta.live_finished) throw new HttpError(409, "live session already finished");

  await enforceRateLimit(req, "chunk", id);
  await enforceAndRecordUsage(user, 10, 1);
  await store.livePending(id, 1);
  background(() => runLiveTextSegment(getDeps(), id, text, rawOffset, speaker));
  return json({ status: "live" }, 202);
});
