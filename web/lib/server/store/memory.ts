/** In-memory store: local development without a database, and tests. Data is lost on restart. */
import type { GateResult, Judgment, Source } from "../models";
import { fromVerdictRow, sortSources, verdictRow } from "./common";
import {
  newId, nowIso,
  type AdminOverview, type AdminUserWithUsage, type ClaimBundle, type ClaimRow, type Meta, type SegmentRow,
  type SessionPatch, type SessionRow, type SessionSummaryRow, type SourceRow, type Store, type StoreHealth,
  type StoredEvent, type UsageRow, type UserRow, type VerdictRow,
} from "./types";

const clone = <T>(x: T): T => structuredClone(x);
const currentMonthKey = () => new Date().toISOString().slice(0, 7);

export class MemoryStore implements Store {
  private sessions = new Map<string, SessionRow & { n: number; pending: number }>();
  private segments: SegmentRow[] = [];
  private claims = new Map<string, ClaimRow & { n: number }>();
  private sources: (Source & { claim_id: string })[] = [];
  private verdicts = new Map<string, VerdictRow>();
  private cache = new Map<string, string>();
  private events = new Map<string, StoredEvent[]>();
  private waiters = new Map<string, Set<() => void>>();
  private rateLimits = new Map<string, { count: number; resetAt: number }>();
  private users = new Map<string, UserRow>();
  private usage = new Map<string, UsageRow>();
  private counter = 0;

  async createSession(title: string, sourceType = "transcript", meta: Meta = {}, userId: string | null = null): Promise<string> {
    const id = newId();
    this.sessions.set(id, { id, title, source_type: sourceType, status: "created", error: null, meta: clone(meta), created_at: nowIso(), user_id: userId, n: ++this.counter, pending: 0 });
    return id;
  }

  async claimStart(sessionId: string, status = "queued"): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== "created") return false;
    s.status = status;
    return true;
  }

  async setSession(sessionId: string, patch: SessionPatch): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (patch.meta !== undefined) s.meta = clone(patch.meta);
    if (patch.status) s.status = patch.status;
    if (patch.source_type) s.source_type = patch.source_type;
    if (patch.error !== undefined && patch.error !== null) s.error = patch.error;
  }

  async getSessionRow(sessionId: string): Promise<SessionRow | null> {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const { n, pending, ...row } = s;
    void n; void pending;
    return clone(row);
  }

  async listSessions(limit = 50, userId?: string | null): Promise<SessionSummaryRow[]> {
    return [...this.sessions.values()]
      .filter((s) => (userId === undefined ? true : s.user_id === userId))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.n - a.n))
      .slice(0, limit)
      .map((s) => {
        const cs = [...this.claims.values()].filter((c) => c.session_id === s.id);
        const fv = (v: string) => cs.filter((c) => this.verdicts.get(c.id)?.final_verdict === v).length;
        return { id: s.id, title: s.title, source_type: s.source_type, status: s.status, created_at: s.created_at,
          n_claims: cs.length, n_supported: fv("SUPPORTED"), n_contradicted: fv("CONTRADICTED") };
      });
  }

  async upsertUser(user: { uid: string; email: string; name: string; promoteAdmin?: boolean }): Promise<UserRow> {
    const now = nowIso();
    const existing = this.users.get(user.uid);
    if (existing) {
      existing.email = user.email;
      existing.name = user.name || existing.name;
      if (user.promoteAdmin) existing.role = "admin";
      existing.updated_at = now;
      return clone(existing);
    }
    const created: UserRow = {
      uid: user.uid,
      email: user.email,
      name: user.name || user.email.split("@")[0] || "Builder",
      plan_tier: "free",
      role: user.promoteAdmin ? "admin" : "user",
      created_at: now,
      updated_at: now,
    };
    this.users.set(user.uid, created);
    return clone(created);
  }

  async getUser(uid: string): Promise<UserRow | null> {
    const u = this.users.get(uid);
    return u ? clone(u) : null;
  }

  async setUserPlan(uid: string, planTier: string): Promise<void> {
    const u = this.users.get(uid);
    if (u) {
      u.plan_tier = planTier;
      u.updated_at = nowIso();
    }
  }

  async getUsage(uid: string, periodKey = currentMonthKey()): Promise<UsageRow> {
    const key = `${uid}:${periodKey}`;
    const u = this.usage.get(key);
    return u ? clone(u) : { uid, period_key: periodKey, live_seconds_used: 0, checks_count: 0 };
  }

  async addUsage(uid: string, deltaSeconds: number, deltaChecks = 1, periodKey = currentMonthKey()): Promise<UsageRow> {
    const key = `${uid}:${periodKey}`;
    const cur = this.usage.get(key) ?? { uid, period_key: periodKey, live_seconds_used: 0, checks_count: 0 };
    cur.live_seconds_used += Math.max(0, Math.round(deltaSeconds));
    cur.checks_count += Math.max(0, Math.round(deltaChecks));
    this.usage.set(key, cur);
    return clone(cur);
  }

  async adminOverview(periodKey = currentMonthKey()): Promise<AdminOverview> {
    const users = [...this.users.values()];
    const sessions = [...this.sessions.values()];
    let totalLiveSeconds = 0;
    let totalChecks = 0;
    for (const u of this.usage.values()) {
      if (u.period_key === periodKey) {
        totalLiveSeconds += u.live_seconds_used;
        totalChecks += u.checks_count;
      }
    }
    return {
      users: {
        total: users.length,
        admins: users.filter((u) => u.role === "admin").length,
        paid: users.filter((u) => u.plan_tier !== "free").length,
      },
      sessions: {
        total: sessions.length,
        live: sessions.filter((s) => s.status === "live" || s.status === "running").length,
      },
      usage: { period_key: periodKey, total_live_seconds: totalLiveSeconds, total_checks: totalChecks },
      storage: "memory",
    };
  }

  async adminListUsers(search = "", limit = 100, periodKey = currentMonthKey()): Promise<AdminUserWithUsage[]> {
    const q = search.trim().toLowerCase();
    return [...this.users.values()]
      .filter((u) => !q || u.email.toLowerCase().includes(q) || u.name.toLowerCase().includes(q) || u.uid.toLowerCase().includes(q))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
      .slice(0, limit)
      .map((u) => {
        const usage = this.usage.get(`${u.uid}:${periodKey}`) ?? {
          uid: u.uid,
          period_key: periodKey,
          live_seconds_used: 0,
          checks_count: 0,
        };
        return { user: clone(u), usage: clone(usage) };
      });
  }

  async adminUpdateUser(
    uid: string,
    patch: { plan_tier?: string; role?: string; reset_usage?: boolean },
    periodKey = currentMonthKey(),
  ): Promise<AdminUserWithUsage | null> {
    const u = this.users.get(uid);
    if (!u) return null;
    if (patch.plan_tier) u.plan_tier = patch.plan_tier;
    if (patch.role) u.role = patch.role;
    u.updated_at = nowIso();
    const usageKey = `${uid}:${periodKey}`;
    if (patch.reset_usage) {
      this.usage.set(usageKey, { uid, period_key: periodKey, live_seconds_used: 0, checks_count: 0 });
    }
    const usage = this.usage.get(usageKey) ?? { uid, period_key: periodKey, live_seconds_used: 0, checks_count: 0 };
    return { user: clone(u), usage: clone(usage) };
  }

  async addSegment(sessionId: string, idx: number, text: string, start_s: number | null = null, end_s: number | null = null, speaker: string | null = null) {
    const seg: SegmentRow = { id: newId(), session_id: sessionId, idx, start_s, end_s, speaker, text };
    this.segments.push(seg);
    return clone(seg);
  }

  async getSegments(sessionId: string): Promise<SegmentRow[]> {
    return clone(this.segments.filter((s) => s.session_id === sessionId).sort((a, b) => a.idx - b.idx));
  }

  async addClaim(sessionId: string, segmentId: string, text: string, normText: string, ctype: string, speaker: string | null) {
    const id = newId();
    const status = ctype === "factual" ? "checking" : "opinion";
    this.claims.set(id, { id, session_id: sessionId, segment_id: segmentId, text, norm_text: normText, type: ctype, speaker, status, error: null, created_at: nowIso(), n: ++this.counter });
    return id;
  }

  async setClaimStatus(claimId: string, status: string, error: string | null = null) {
    const c = this.claims.get(claimId);
    if (c) Object.assign(c, { status, error });
  }

  async countClaims(sessionId: string, status: string) {
    return [...this.claims.values()].filter((c) => c.session_id === sessionId && c.status === status).length;
  }

  async saveSources(claimId: string, sources: Record<string, Source>) {
    for (const s of Object.values(sources)) this.sources.push({ ...clone(s), claim_id: claimId });
  }

  async getSources(claimId: string) {
    return sortSources(this.sources.filter((s) => s.claim_id === claimId).map(({ claim_id, ...s }) => (void claim_id, clone(s))));
  }

  async saveVerdict(claimId: string, judgment: Judgment, result: GateResult, { cached, latency_ms }: { cached: boolean; latency_ms: number }) {
    this.verdicts.set(claimId, clone(verdictRow(claimId, judgment, result, cached, latency_ms)));
    await this.setClaimStatus(claimId, "done");
  }

  async cachePut(normText: string, claimId: string) {
    this.cache.delete(normText); // INSERT OR REPLACE moves the row to the end
    this.cache.set(normText, claimId);
  }

  async cacheEntries(limit = 2000): Promise<[string, string][]> {
    const entries = [...this.cache.entries()];
    return limit > 0 && entries.length > limit ? entries.slice(-limit) : entries;
  }

  async getJudgmentAndResult(claimId: string) {
    const v = this.verdicts.get(claimId);
    return v ? fromVerdictRow(clone(v)) : null;
  }

  private bundle(c: ClaimRow & { n: number }): ClaimBundle {
    const { n, ...claim } = c;
    void n;
    const verdict = this.verdicts.get(c.id) ?? null;
    let source: SourceRow | null = null;
    if (verdict?.source_sid) {
      const s = this.sources.find((x) => x.claim_id === c.id && x.sid === verdict.source_sid);
      if (s) source = { claim_id: c.id, sid: s.sid, url: s.url, title: s.title, raw_text: s.raw_text };
    }
    return clone({ claim, verdict, source });
  }

  async claimBundle(claimId: string) {
    const c = this.claims.get(claimId);
    return c ? this.bundle(c) : null;
  }

  async sessionBundle(sessionId: string) {
    const session = await this.getSessionRow(sessionId);
    if (!session) return null;
    const claims = [...this.claims.values()]
      .filter((c) => c.session_id === sessionId)
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.n - b.n))
      .map((c) => this.bundle(c));
    return { session, segments: await this.getSegments(sessionId), claims };
  }

  async emit(sessionId: string, type: string, data: Record<string, unknown>, claimId: string | null = null) {
    const log = this.events.get(sessionId) ?? [];
    this.events.set(sessionId, log);
    const seq = log.length + 1;
    log.push({ seq, type, claim_id: claimId, data: clone(data) });
    for (const wake of this.waiters.get(sessionId) ?? []) wake();
    this.waiters.delete(sessionId);
    return seq;
  }

  async eventsAfter(sessionId: string, after: number) {
    return clone((this.events.get(sessionId) ?? []).slice(after));
  }

  waitForEvents(sessionId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(sessionId) ?? new Set();
      this.waiters.set(sessionId, set);
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        resolve();
      };
      const t = setTimeout(done, timeoutMs);
      set.add(done);
    });
  }

  async livePending(sessionId: string, delta: number) {
    const s = this.sessions.get(sessionId);
    if (!s) return 0;
    s.pending += delta;
    return s.pending;
  }

  async hitRateLimit(key: string, windowMs: number, nowMs = Date.now()) {
    if (this.rateLimits.size > 500) {
      for (const [k, v] of this.rateLimits) {
        if (v.resetAt <= nowMs) this.rateLimits.delete(k);
      }
    }
    const cur = this.rateLimits.get(key);
    if (!cur || cur.resetAt <= nowMs) {
      const next = { count: 1, resetAt: nowMs + windowMs };
      this.rateLimits.set(key, next);
      return { ...next };
    }
    cur.count += 1;
    return { ...cur };
  }

  async ping(): Promise<StoreHealth> {
    return { ok: true, storage: "memory", latency_ms: 0 };
  }
}
