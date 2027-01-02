/** Postgres store: Neon serverless HTTP on Vercel, or pooled node-postgres (`pg`) for Render/Railway/Docker. */
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { Pool } from "pg";
import type { Corroboration, GateResult, Judgment, Source } from "../models";
import { fromVerdictRow, sortSources, verdictRow } from "./common";
import {
  newId, nowIso,
  type AdminOverview, type AdminUserWithUsage, type ClaimBundle, type ClaimRow, type Meta, type SegmentRow,
  type SessionPatch, type SessionRow, type SessionSummaryRow, type SourceRow, type Store, type StoreHealth,
  type StoredEvent, type UsageRow, type UserRow, type VerdictRow,
} from "./types";

const currentMonthKey = () => new Date().toISOString().slice(0, 7);

// One statement, run under an advisory lock: when several cold starts hit a new database at once, plain
// CREATE TABLE IF NOT EXISTS can race and fail with a duplicate-key error.
const SCHEMA = `DO $$ BEGIN
  PERFORM pg_advisory_xact_lock(727274);
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, title TEXT, source_type TEXT, status TEXT, error TEXT, meta JSONB NOT NULL DEFAULT '{}',
    created_at TEXT, user_id TEXT, n BIGSERIAL, event_seq INT NOT NULL DEFAULT 0, live_pending INT NOT NULL DEFAULT 0);
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
  CREATE TABLE IF NOT EXISTS users (
    uid TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, plan_tier TEXT NOT NULL DEFAULT 'free',
    role TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS user_usage (
    uid TEXT NOT NULL, period_key TEXT NOT NULL, live_seconds_used INT NOT NULL DEFAULT 0,
    checks_count INT NOT NULL DEFAULT 0, PRIMARY KEY (uid, period_key));
  CREATE TABLE IF NOT EXISTS segments (
    id TEXT PRIMARY KEY, session_id TEXT, idx INT, start_s DOUBLE PRECISION, end_s DOUBLE PRECISION, speaker TEXT, text TEXT);
  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY, session_id TEXT, segment_id TEXT, text TEXT, norm_text TEXT, type TEXT, speaker TEXT,
    status TEXT, error TEXT, created_at TEXT, n BIGSERIAL);
  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY, claim_id TEXT, sid TEXT, url TEXT, title TEXT, snippet TEXT, raw_text TEXT);
  CREATE TABLE IF NOT EXISTS verdicts (
    claim_id TEXT PRIMARY KEY, model_verdict TEXT, final_verdict TEXT, source_sid TEXT, quote TEXT, evidence TEXT,
    explanation TEXT, gate_passed BOOLEAN, match_type TEXT, score DOUBLE PRECISION, span_start INT, span_end INT,
    gate_reason TEXT, num_check TEXT, entity_check BOOLEAN, relevance TEXT, cached BOOLEAN, latency_ms INT,
    corroboration JSONB NOT NULL DEFAULT '[]');
  CREATE TABLE IF NOT EXISTS claim_cache (norm_text TEXT PRIMARY KEY, claim_id TEXT, created_at TEXT, n BIGSERIAL);
  CREATE TABLE IF NOT EXISTS events (
    session_id TEXT, seq INT, type TEXT, claim_id TEXT, data JSONB, PRIMARY KEY (session_id, seq));
  CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY, count INT NOT NULL, reset_at BIGINT NOT NULL);
  CREATE INDEX IF NOT EXISTS ix_sessions_created ON sessions(created_at DESC, n DESC);
  CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS ix_segments_session ON segments(session_id, idx);
  CREATE INDEX IF NOT EXISTS ix_claims_session ON claims(session_id, created_at);
  CREATE INDEX IF NOT EXISTS ix_claims_session_order ON claims(session_id, created_at, n);
  CREATE INDEX IF NOT EXISTS ix_sources_claim ON sources(claim_id);
  CREATE INDEX IF NOT EXISTS ix_rate_limits_reset ON rate_limits(reset_at);
  ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE segments ENABLE ROW LEVEL SECURITY;
  ALTER TABLE claims ENABLE ROW LEVEL SECURITY;
  ALTER TABLE sources ENABLE ROW LEVEL SECURITY;
  ALTER TABLE verdicts ENABLE ROW LEVEL SECURITY;
  ALTER TABLE claim_cache ENABLE ROW LEVEL SECURITY;
  ALTER TABLE events ENABLE ROW LEVEL SECURITY;
  ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;
  ALTER TABLE users ENABLE ROW LEVEL SECURITY;
  ALTER TABLE user_usage ENABLE ROW LEVEL SECURITY;
END $$`;

const POLL_MS = 400;
const CLAIM_COLS = "c.id, c.session_id, c.segment_id, c.text, c.norm_text, c.type, c.speaker, c.status, c.error, c.created_at";
const VERDICT_COLS = `v.claim_id, v.model_verdict, v.final_verdict, v.source_sid, v.quote, v.evidence, v.explanation,
  v.gate_passed, v.match_type, v.score, v.span_start, v.span_end, v.gate_reason, v.num_check, v.entity_check,
  v.relevance, v.cached, v.latency_ms, v.corroboration`;

export type Row = Record<string, unknown>;

/** Runs one SQL statement with $1.. parameters and returns its rows. */
export type QueryFn = (text: string, params: unknown[]) => Promise<Row[]>;

export function isNeonUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.endsWith(".neon.tech");
  } catch {
    return false;
  }
}

function poolSslOption(url: string): boolean | { rejectUnauthorized: boolean } | undefined {
  try {
    const u = new URL(url);
    const mode = u.searchParams.get("sslmode")?.toLowerCase();
    if (mode === "disable") return undefined;
    if (mode === "require" || mode === "prefer" || mode === "verify-ca" || mode === "verify-full") {
      return { rejectUnauthorized: mode === "verify-full" };
    }
    const host = u.hostname.toLowerCase();
    const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "db" || host === "postgres";
    return isLocal ? undefined : { rejectUnauthorized: false };
  } catch {
    return undefined;
  }
}

export function neonQuery(url: string): QueryFn {
  const sql: NeonQueryFunction<false, false> = neon(url);
  return async (text, params) => (await sql.query(text, params)) as Row[];
}

export function pgQuery(url: string): QueryFn {
  const pool = new Pool({
    connectionString: url,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: poolSslOption(url),
  });
  return async (text, params) => (await pool.query<Row>(text, params)).rows;
}

export function createQueryFn(url: string): QueryFn {
  return isNeonUrl(url) ? neonQuery(url) : pgQuery(url);
}

export class PostgresStore implements Store {
  private run: QueryFn;
  private ready: Promise<void> | null = null;
  private rateLimitHits = 0;

  /** A database URL (Neon HTTP or standard Postgres TCP), or any query function (tests use PGlite). */
  constructor(urlOrQuery: string | QueryFn) {
    this.run = typeof urlOrQuery === "string" ? createQueryFn(urlOrQuery) : urlOrQuery;
  }

  private async q(text: string, params: unknown[] = []): Promise<Row[]> {
    this.ready ??= (async () => {
      await this.run(SCHEMA, []);
    })().catch((e) => {
      this.ready = null;
      throw e;
    });
    await this.ready;
    return this.run(text, params);
  }

  async createSession(title: string, sourceType = "transcript", meta: Meta = {}, userId: string | null = null) {
    const id = newId();
    await this.q("INSERT INTO sessions (id, title, source_type, status, error, meta, created_at, user_id) VALUES ($1,$2,$3,'created',NULL,$4,$5,$6)",
      [id, title, sourceType, JSON.stringify(meta), nowIso(), userId]);
    return id;
  }

  async claimStart(sessionId: string, status = "queued") {
    const rows = await this.q("UPDATE sessions SET status=$2 WHERE id=$1 AND status='created' RETURNING id", [sessionId, status]);
    return rows.length > 0;
  }

  async setSession(sessionId: string, patch: SessionPatch) {
    const sets: string[] = [];
    const params: unknown[] = [sessionId];
    const add = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col}=$${params.length}`);
    };
    if (patch.meta !== undefined) add("meta", JSON.stringify(patch.meta));
    if (patch.status) add("status", patch.status);
    if (patch.source_type) add("source_type", patch.source_type);
    if (patch.error !== undefined && patch.error !== null) add("error", patch.error);
    if (sets.length) await this.q(`UPDATE sessions SET ${sets.join(", ")} WHERE id=$1`, params);
  }

  async getSessionRow(sessionId: string) {
    const rows = await this.q("SELECT id, title, source_type, status, error, meta, created_at, user_id FROM sessions WHERE id=$1", [sessionId]);
    return rows.length ? (rows[0] as unknown as SessionRow) : null;
  }

  async listSessions(limit = 50, userId?: string | null) {
    const whereClause = userId === undefined ? "" : "WHERE s.user_id = $2";
    const params: unknown[] = userId === undefined ? [limit] : [limit, userId];
    const rows = await this.q(
      `SELECT s.id, s.title, s.source_type, s.status, s.created_at,
              COUNT(c.id)::int AS n_claims,
              COALESCE(SUM(CASE WHEN v.final_verdict='SUPPORTED' THEN 1 ELSE 0 END), 0)::int AS n_supported,
              COALESCE(SUM(CASE WHEN v.final_verdict='CONTRADICTED' THEN 1 ELSE 0 END), 0)::int AS n_contradicted
       FROM sessions s LEFT JOIN claims c ON c.session_id=s.id LEFT JOIN verdicts v ON v.claim_id=c.id
       ${whereClause}
       GROUP BY s.id ORDER BY s.created_at DESC, s.n DESC LIMIT $1`, params);
    return rows as unknown as SessionSummaryRow[];
  }

  async upsertUser(user: { uid: string; email: string; name: string; promoteAdmin?: boolean }): Promise<UserRow> {
    const now = nowIso();
    const fallbackName = user.name || user.email.split("@")[0] || "Builder";
    const initialRole = user.promoteAdmin ? "admin" : "user";
    const rows = await this.q(
      `INSERT INTO users (uid, email, name, plan_tier, role, created_at, updated_at)
       VALUES ($1, $2, $3, 'free', $4, $5, $5)
       ON CONFLICT (uid) DO UPDATE SET
         email = EXCLUDED.email,
         name = COALESCE(NULLIF(EXCLUDED.name, ''), users.name),
         role = CASE WHEN $6 THEN 'admin' ELSE users.role END,
         updated_at = EXCLUDED.updated_at
       RETURNING uid, email, name, plan_tier, role, created_at, updated_at`,
      [user.uid, user.email, fallbackName, initialRole, now, Boolean(user.promoteAdmin)],
    );
    return rows[0] as unknown as UserRow;
  }

  async getUser(uid: string): Promise<UserRow | null> {
    const rows = await this.q("SELECT uid, email, name, plan_tier, role, created_at, updated_at FROM users WHERE uid=$1", [uid]);
    return rows.length ? (rows[0] as unknown as UserRow) : null;
  }

  async setUserPlan(uid: string, planTier: string): Promise<void> {
    await this.q("UPDATE users SET plan_tier=$2, updated_at=$3 WHERE uid=$1", [uid, planTier, nowIso()]);
  }

  async getUsage(uid: string, periodKey = currentMonthKey()): Promise<UsageRow> {
    const rows = await this.q(
      "SELECT uid, period_key, live_seconds_used, checks_count FROM user_usage WHERE uid=$1 AND period_key=$2",
      [uid, periodKey],
    );
    if (!rows.length) return { uid, period_key: periodKey, live_seconds_used: 0, checks_count: 0 };
    return {
      uid: String(rows[0].uid),
      period_key: String(rows[0].period_key),
      live_seconds_used: Number(rows[0].live_seconds_used),
      checks_count: Number(rows[0].checks_count),
    };
  }

  async addUsage(uid: string, deltaSeconds: number, deltaChecks = 1, periodKey = currentMonthKey()): Promise<UsageRow> {
    const sec = Math.max(0, Math.round(deltaSeconds));
    const chk = Math.max(0, Math.round(deltaChecks));
    const rows = await this.q(
      `INSERT INTO user_usage (uid, period_key, live_seconds_used, checks_count)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (uid, period_key) DO UPDATE SET
         live_seconds_used = user_usage.live_seconds_used + EXCLUDED.live_seconds_used,
         checks_count = user_usage.checks_count + EXCLUDED.checks_count
       RETURNING uid, period_key, live_seconds_used, checks_count`,
      [uid, periodKey, sec, chk],
    );
    return {
      uid: String(rows[0].uid),
      period_key: String(rows[0].period_key),
      live_seconds_used: Number(rows[0].live_seconds_used),
      checks_count: Number(rows[0].checks_count),
    };
  }

  async adminOverview(periodKey = currentMonthKey()): Promise<AdminOverview> {
    const [uRow] = await this.q(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END), 0)::int AS admins,
              COALESCE(SUM(CASE WHEN plan_tier <> 'free' THEN 1 ELSE 0 END), 0)::int AS paid
       FROM users`,
    );
    const [sRow] = await this.q(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(CASE WHEN status IN ('live','running') THEN 1 ELSE 0 END), 0)::int AS live
       FROM sessions`,
    );
    const [mRow] = await this.q(
      `SELECT COALESCE(SUM(live_seconds_used), 0)::int AS sec,
              COALESCE(SUM(checks_count), 0)::int AS checks
       FROM user_usage WHERE period_key=$1`,
      [periodKey],
    );
    return {
      users: { total: Number(uRow?.total ?? 0), admins: Number(uRow?.admins ?? 0), paid: Number(uRow?.paid ?? 0) },
      sessions: { total: Number(sRow?.total ?? 0), live: Number(sRow?.live ?? 0) },
      usage: { period_key: periodKey, total_live_seconds: Number(mRow?.sec ?? 0), total_checks: Number(mRow?.checks ?? 0) },
      storage: "postgres",
    };
  }

  async adminListUsers(search = "", limit = 100, periodKey = currentMonthKey()): Promise<AdminUserWithUsage[]> {
    const q = search.trim().toLowerCase();
    const params: unknown[] = q ? [periodKey, `%${q}%`, limit] : [periodKey, limit];
    const where = q ? "WHERE LOWER(u.email) LIKE $2 OR LOWER(u.name) LIKE $2 OR LOWER(u.uid) LIKE $2" : "";
    const limitParam = q ? "$3" : "$2";
    const rows = await this.q(
      `SELECT u.uid, u.email, u.name, u.plan_tier, u.role, u.created_at, u.updated_at,
              COALESCE(g.live_seconds_used, 0)::int AS live_seconds_used,
              COALESCE(g.checks_count, 0)::int AS checks_count
       FROM users u
       LEFT JOIN user_usage g ON g.uid = u.uid AND g.period_key = $1
       ${where}
       ORDER BY u.created_at DESC
       LIMIT ${limitParam}`,
      params,
    );
    return rows.map((r) => ({
      user: {
        uid: String(r.uid),
        email: String(r.email),
        name: String(r.name),
        plan_tier: String(r.plan_tier),
        role: String(r.role),
        created_at: String(r.created_at),
        updated_at: String(r.updated_at),
      },
      usage: {
        uid: String(r.uid),
        period_key: periodKey,
        live_seconds_used: Number(r.live_seconds_used ?? 0),
        checks_count: Number(r.checks_count ?? 0),
      },
    }));
  }

  async adminUpdateUser(
    uid: string,
    patch: { plan_tier?: string; role?: string; reset_usage?: boolean },
    periodKey = currentMonthKey(),
  ): Promise<AdminUserWithUsage | null> {
    const sets: string[] = [];
    const params: unknown[] = [uid];
    if (patch.plan_tier) {
      params.push(patch.plan_tier);
      sets.push(`plan_tier=$${params.length}`);
    }
    if (patch.role) {
      params.push(patch.role);
      sets.push(`role=$${params.length}`);
    }
    params.push(nowIso());
    sets.push(`updated_at=$${params.length}`);

    const updatedUsers = await this.q(
      `UPDATE users SET ${sets.join(", ")} WHERE uid=$1
       RETURNING uid, email, name, plan_tier, role, created_at, updated_at`,
      params,
    );
    if (!updatedUsers.length) return null;

    if (patch.reset_usage) {
      await this.q(
        `INSERT INTO user_usage (uid, period_key, live_seconds_used, checks_count)
         VALUES ($1, $2, 0, 0)
         ON CONFLICT (uid, period_key) DO UPDATE SET live_seconds_used = 0, checks_count = 0`,
        [uid, periodKey],
      );
    }
    const usage = await this.getUsage(uid, periodKey);
    return { user: updatedUsers[0] as unknown as UserRow, usage };
  }

  async addSegment(sessionId: string, idx: number, text: string, start_s: number | null = null, end_s: number | null = null, speaker: string | null = null) {
    const seg: SegmentRow = { id: newId(), session_id: sessionId, idx, start_s, end_s, speaker, text };
    await this.q("INSERT INTO segments VALUES ($1,$2,$3,$4,$5,$6,$7)", [seg.id, sessionId, idx, start_s, end_s, speaker, text]);
    return seg;
  }

  async getSegments(sessionId: string) {
    return (await this.q("SELECT id, session_id, idx, start_s, end_s, speaker, text FROM segments WHERE session_id=$1 ORDER BY idx, start_s NULLS FIRST", [sessionId])) as unknown as SegmentRow[];
  }

  async addClaim(sessionId: string, segmentId: string, text: string, normText: string, ctype: string, speaker: string | null) {
    const id = newId();
    await this.q("INSERT INTO claims (id, session_id, segment_id, text, norm_text, type, speaker, status, error, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9)",
      [id, sessionId, segmentId, text, normText, ctype, speaker, ctype === "factual" ? "checking" : "opinion", nowIso()]);
    return id;
  }

  async setClaimStatus(claimId: string, status: string, error: string | null = null) {
    await this.q("UPDATE claims SET status=$2, error=$3 WHERE id=$1", [claimId, status, error]);
  }

  async countClaims(sessionId: string, status: string) {
    const rows = await this.q("SELECT COUNT(*)::int AS n FROM claims WHERE session_id=$1 AND status=$2", [sessionId, status]);
    return Number(rows[0].n);
  }

  async saveSources(claimId: string, sources: Record<string, Source>) {
    const list = Object.values(sources);
    if (!list.length) return;
    const params: unknown[] = [];
    const values = list.map((s) => {
      params.push(newId(), claimId, s.sid, s.url, s.title, s.snippet, s.raw_text);
      const b = params.length - 7;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`;
    });
    await this.q(`INSERT INTO sources VALUES ${values.join(",")}`, params);
  }

  async getSources(claimId: string) {
    const rows = await this.q("SELECT sid, url, title, snippet, raw_text FROM sources WHERE claim_id=$1", [claimId]);
    return sortSources(rows as unknown as Source[]);
  }

  async saveVerdict(claimId: string, judgment: Judgment, result: GateResult, { cached, latency_ms }: { cached: boolean; latency_ms: number }) {
    const v = verdictRow(claimId, judgment, result, cached, latency_ms);
    await this.q(
      `INSERT INTO verdicts (claim_id, model_verdict, final_verdict, source_sid, quote, evidence, explanation, gate_passed,
         match_type, score, span_start, span_end, gate_reason, num_check, entity_check, relevance, cached, latency_ms, corroboration)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       ON CONFLICT (claim_id) DO UPDATE SET model_verdict=EXCLUDED.model_verdict, final_verdict=EXCLUDED.final_verdict,
         source_sid=EXCLUDED.source_sid, quote=EXCLUDED.quote, evidence=EXCLUDED.evidence, explanation=EXCLUDED.explanation,
         gate_passed=EXCLUDED.gate_passed, match_type=EXCLUDED.match_type, score=EXCLUDED.score,
         span_start=EXCLUDED.span_start, span_end=EXCLUDED.span_end, gate_reason=EXCLUDED.gate_reason,
         num_check=EXCLUDED.num_check, entity_check=EXCLUDED.entity_check, relevance=EXCLUDED.relevance,
         cached=EXCLUDED.cached, latency_ms=EXCLUDED.latency_ms, corroboration=EXCLUDED.corroboration`,
      [v.claim_id, v.model_verdict, v.final_verdict, v.source_sid, v.quote, v.evidence, v.explanation, v.gate_passed,
        v.match_type, v.score, v.span_start, v.span_end, v.gate_reason, v.num_check, v.entity_check, v.relevance,
        v.cached, v.latency_ms, JSON.stringify(v.corroboration)]);
    await this.setClaimStatus(claimId, "done");
  }

  async cachePut(normText: string, claimId: string) {
    await this.q(`INSERT INTO claim_cache (norm_text, claim_id, created_at) VALUES ($1,$2,$3)
      ON CONFLICT (norm_text) DO UPDATE SET claim_id=EXCLUDED.claim_id, created_at=EXCLUDED.created_at`, [normText, claimId, nowIso()]);
  }

  async cacheEntries(limit = 2000): Promise<[string, string][]> {
    const cap = limit > 0 ? limit : 2000;
    const rows = await this.q(
      "SELECT norm_text, claim_id FROM (SELECT norm_text, claim_id, n FROM claim_cache ORDER BY n DESC LIMIT $1) sub ORDER BY n",
      [cap],
    );
    return rows.map((r) => [String(r.norm_text), String(r.claim_id)]);
  }

  async getJudgmentAndResult(claimId: string) {
    const rows = await this.q(`SELECT ${VERDICT_COLS} FROM verdicts v WHERE v.claim_id=$1`, [claimId]);
    return rows.length ? fromVerdictRow(rows[0] as unknown as VerdictRow) : null;
  }

  private async bundles(where: string, params: unknown[]): Promise<ClaimBundle[]> {
    const rows = await this.q(
      `SELECT ${CLAIM_COLS}, row_to_json(v) AS verdict,
              CASE WHEN s.sid IS NULL THEN NULL ELSE json_build_object('claim_id', s.claim_id, 'sid', s.sid, 'url', s.url, 'title', s.title, 'raw_text', s.raw_text) END AS source
       FROM claims c
       LEFT JOIN (SELECT ${VERDICT_COLS} FROM verdicts v) v ON v.claim_id = c.id
       LEFT JOIN LATERAL (SELECT * FROM sources s WHERE s.claim_id = c.id AND s.sid = v.source_sid LIMIT 1) s ON true
       WHERE ${where} ORDER BY c.created_at, c.n`, params);
    return rows.map((r) => {
      const { verdict, source, ...claim } = r;
      const v = verdict as VerdictRow | null;
      if (v) v.corroboration = (v.corroboration ?? []) as Corroboration[];
      return { claim: claim as unknown as ClaimRow, verdict: v, source: (source as SourceRow | null) ?? null };
    });
  }

  async claimBundle(claimId: string) {
    const b = await this.bundles("c.id=$1", [claimId]);
    return b[0] ?? null;
  }

  async sessionBundle(sessionId: string) {
    const session = await this.getSessionRow(sessionId);
    if (!session) return null;
    const [segments, claims] = await Promise.all([this.getSegments(sessionId), this.bundles("c.session_id=$1", [sessionId])]);
    return { session, segments, claims };
  }

  async emit(sessionId: string, type: string, data: Record<string, unknown>, claimId: string | null = null) {
    // the session row lock gives each event the next number, in commit order, across server instances
    const rows = await this.q(
      `WITH s AS (UPDATE sessions SET event_seq = event_seq + 1 WHERE id=$1 RETURNING event_seq)
       INSERT INTO events (session_id, seq, type, claim_id, data) SELECT $1, event_seq, $2, $3, $4 FROM s RETURNING seq`,
      [sessionId, type, claimId, JSON.stringify(data)]);
    return rows.length ? Number(rows[0].seq) : 0;
  }

  async eventsAfter(sessionId: string, after: number) {
    const rows = await this.q("SELECT seq, type, claim_id, data FROM events WHERE session_id=$1 AND seq>$2 ORDER BY seq", [sessionId, after]);
    return rows as unknown as StoredEvent[];
  }

  waitForEvents(_sessionId: string, timeoutMs: number) {
    return new Promise<void>((r) => setTimeout(r, Math.min(POLL_MS, timeoutMs)));
  }

  async livePending(sessionId: string, delta: number) {
    const rows = await this.q("UPDATE sessions SET live_pending = GREATEST(0, live_pending + $2) WHERE id=$1 RETURNING live_pending", [sessionId, delta]);
    return rows.length ? Number(rows[0].live_pending) : 0;
  }

  async hitRateLimit(key: string, windowMs: number, nowMs = Date.now()) {
    const nextReset = nowMs + windowMs;
    const rows = await this.q(
      `INSERT INTO rate_limits (key, count, reset_at) VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= $3 THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= $3 THEN $2 ELSE rate_limits.reset_at END
       RETURNING count, reset_at`,
      [key, nextReset, nowMs],
    );
    if (++this.rateLimitHits % 50 === 0) {
      void this.q("DELETE FROM rate_limits WHERE reset_at <= $1", [nowMs]).catch(() => undefined);
    }
    return { count: Number(rows[0].count), resetAt: Number(rows[0].reset_at) };
  }

  async ping(): Promise<StoreHealth> {
    const t0 = performance.now();
    try {
      await this.q("SELECT 1");
      return { ok: true, storage: "postgres", latency_ms: Math.round(performance.now() - t0) };
    } catch (exc) {
      return {
        ok: false,
        storage: "postgres",
        latency_ms: Math.round(performance.now() - t0),
        error: exc instanceof Error ? exc.message : String(exc),
      };
    }
  }
}
