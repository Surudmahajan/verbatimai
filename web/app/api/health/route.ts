import { NextResponse } from "next/server";
import { activeSearchProviderNames, getSettings, keysConfigured, providers, speechConfigured } from "@/lib/server/config";
import { getDeps } from "@/lib/server/deps";

export const dynamic = "force-dynamic";

export async function GET() {
  const s = getSettings();
  const ps = providers(s).filter((p) => p.api_key);
  const storeHealth = await getDeps().store.ping();
  if (!storeHealth.ok && storeHealth.error) {
    console.error("Healthcheck store ping failed:", storeHealth.error);
  }
  const database = storeHealth.ok
    ? storeHealth.storage === "postgres"
      ? "connected"
      : "in-memory"
    : "unreachable";

  return NextResponse.json(
    {
      status: storeHealth.ok ? "ok" : "error",
      keys_configured: keysConfigured(s),
      speech_configured: speechConfigured(s),
      llm_model: ps.length ? ps[0].models[0] : "",
      llm_providers: ps.map((p) => p.name),
      search_providers: activeSearchProviderNames(s),
      stt_model: speechConfigured(s) ? s.sttModel : "",
      storage: storeHealth.storage,
      database,
      db_latency_ms: storeHealth.latency_ms,
    },
    { status: storeHealth.ok ? 200 : 503 },
  );
}
