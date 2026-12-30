# Verbatim — Project State

- **Canonical Local Folder:** `G:\verbatim` (Next.js app inside `G:\verbatim\web`)
- **GitHub Repository:** `https://github.com/Surudmahajan/verbatimai` (branch: `main`)
- **Important Guardrail:** **NEVER push to `Surudmahajan/Verbatim-arena-` or `Shravani07-tech/Verbatim-arena-`** — that was the separate hackathon submission repository. `origin` here is strictly `Surudmahajan/verbatimai`.

## Completed Phases
- **Phase 1 (`cd4fc3b`):**
  - Kept Arctic Sage UI/design intact while removing unused hackathon clutter (`smoke-wind-footer.tsx`, `VIDEO_SCRIPT.md`, judge `.env` reveal) and optimizing heavy SVG filters (`GlassSurface.tsx`, `GooeyNav.tsx`, `BorderGlow.tsx`).
  - Added real-time `POST /api/sessions/[id]/live/segment` (`runLiveTextSegment`) so browser `SpeechRecognition` live claim checking works even without `STT_API_KEY`.
  - Promoted `"Live recording"` to the default first homepage tab with an inline `<LiveRecorder>` + `<LiveCheckFeed>` real-time verdict feed.
- **Phase 2 (`cd4fc3b`):**
  - Updated `PostgresStore` to support **both** Neon serverless HTTP (`*.neon.tech`) and standard TCP Postgres (`pg.Pool` for Render/Railway/Supabase/Docker).
  - Hardened `GET /api/health` (`storage`, `database`, `db_latency_ms`, `503` on DB unreachable), added DB indexes, periodic expired `rate_limits` cleanup, bounded `cacheEntries(limit=2000)`, and security headers in `next.config.ts`.
  - **Tests verified:** `tsc --noEmit`, `next build`, and `vitest run` (`19` files, `844` tests passed).

## Pending (Phase 3)
- Wire Verbatim into the central **Univo** ecosystem (shared Google Auth / password reset, unified account quotas, and Free `₹0` / Pro `₹50` / Max `₹200` Razorpay billing hooks).
