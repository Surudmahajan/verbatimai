/** Call the Next.js route handlers directly, with fakes and collected background jobs. */
import { setTestHooks } from "@/lib/server/deps";
import { setFirebaseVerifierHook } from "@/lib/server/firebase";
import * as arena from "@/app/api/arena/route";
import * as health from "@/app/api/health/route";
import * as sessions from "@/app/api/sessions/route";
import * as session from "@/app/api/sessions/[id]/route";
import * as audio from "@/app/api/sessions/[id]/audio/route";
import * as events from "@/app/api/sessions/[id]/events/route";
import * as link from "@/app/api/sessions/[id]/link/route";
import * as chunk from "@/app/api/sessions/[id]/live/chunk/route";
import * as finish from "@/app/api/sessions/[id]/live/finish/route";
import * as liveSegment from "@/app/api/sessions/[id]/live/segment/route";
import * as transcript from "@/app/api/sessions/[id]/transcript/route";
import { fakeDeps, type TestDeps } from "./fixtures";

const BASE = "http://test.local/api";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const jsonReq = (path: string, body: unknown, method = "POST", headers: Record<string, string> = {}) =>
  new Request(BASE + path, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

export function fileForm(name: string, bytes: string, extra: Record<string, string> = {}) {
  const form = new FormData();
  form.append("file", new Blob([bytes]), name);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return form;
}

export class Client {
  pending: Promise<unknown>[] = [];
  cookieHeader = "";
  authToken = "test-fb-user-1";
  constructor(readonly deps: TestDeps = fakeDeps()) {
    setTestHooks(deps, (p) => this.pending.push(p));
    setFirebaseVerifierHook(async (token) => {
      if (token === "invalid") throw new Error("INVALID");
      const suffix = token.replace(/^test-fb-/, "") || "user-1";
      return {
        uid: `uid-${suffix}`,
        email: `${suffix}@univo.test`,
        emailVerified: true,
        name: `User ${suffix}`,
        provider: "google.com",
      };
    });
  }
  close() {
    setTestHooks(undefined);
    setFirebaseVerifierHook(undefined);
  }
  private captureCookies(res: Response): Response {
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      const m = /verbatim_sessions=([^;]+)/.exec(setCookie);
      if (m) this.cookieHeader = `verbatim_sessions=${m[1]}`;
    }
    return res;
  }
  authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${this.authToken}`,
      ...(this.cookieHeader ? { cookie: this.cookieHeader } : {}),
      ...extra,
    };
  }
  health = () => health.GET();
  createSession = async (body: unknown = {}) =>
    this.captureCookies(await sessions.POST(jsonReq("/sessions", body, "POST", this.authHeaders()), undefined));
  listSessions = () => sessions.GET(new Request(BASE + "/sessions", { headers: this.authHeaders() }), undefined);
  getSession = (id: string) => session.GET(new Request(`${BASE}/sessions/${id}`, { headers: this.authHeaders() }), ctx(id));
  transcript = (id: string, text: string) =>
    transcript.POST(jsonReq(`/sessions/${id}/transcript`, { text }, "POST", this.authHeaders()), ctx(id));
  link = (id: string, url: string) =>
    link.POST(jsonReq(`/sessions/${id}/link`, { url }, "POST", this.authHeaders()), ctx(id));
  arena = async (body: unknown, headers: Record<string, string> = {}) =>
    this.captureCookies(await arena.POST(jsonReq("/arena", body, "POST", this.authHeaders(headers)), undefined));
  audio = (id: string, form: FormData) =>
    audio.POST(new Request(`${BASE}/sessions/${id}/audio`, { method: "POST", body: form, headers: this.authHeaders() }), ctx(id));
  chunk = (id: string, form: FormData, headers: Record<string, string> = {}) =>
    chunk.POST(new Request(`${BASE}/sessions/${id}/live/chunk`, { method: "POST", body: form, headers: this.authHeaders(headers) }), ctx(id));
  liveSegment = (id: string, body: unknown, headers: Record<string, string> = {}) =>
    liveSegment.POST(jsonReq(`/sessions/${id}/live/segment`, body, "POST", this.authHeaders(headers)), ctx(id));
  finish = (id: string) =>
    finish.POST(new Request(`${BASE}/sessions/${id}/live/finish`, { method: "POST", headers: this.authHeaders() }), ctx(id));
  events = (id: string, headers: Record<string, string> = {}) =>
    events.GET(new Request(`${BASE}/sessions/${id}/events`, { headers: this.authHeaders(headers) }), ctx(id));

  async newSession(title = "t"): Promise<string> {
    return ((await (await this.createSession({ title })).json()) as { id: string }).id;
  }

  /** Wait for every background job (and the jobs they start), then return the session. */
  async waitDone(id: string) {
    for (let i = 0; i < 50; i++) {
      const n = this.pending.length;
      await Promise.all(this.pending);
      if (this.pending.length === n) break;
    }
    return (await (await this.getSession(id)).json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
}
