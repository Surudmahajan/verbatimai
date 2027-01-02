# Verbatim Arena: the fact-checker that can't make things up

[![CI](https://github.com/Surudmahajan/verbatimai/actions/workflows/ci.yml/badge.svg)](https://github.com/Surudmahajan/verbatimai/actions/workflows/ci.yml)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)](https://nextjs.org/)
[![Tests](https://img.shields.io/badge/Vitest-864%20Passed-2D7A5A)](web/test)
[![License](https://img.shields.io/badge/License-Source--Available%20(All%20Rights%20Reserved)-223D30)](LICENSE)

> **Other AI fact-checkers can invent their evidence. VerbatimAI can't.**

VerbatimAI fact-checks live conversations: lectures, debates, meetings, podcasts, articles, and YouTube videos. An LLM may *propose* a verdict, but it must back it with a sentence copied verbatim from a retrieved web source. Deterministic TypeScript code — the **Verbatim Gate** — then verifies that the sentence genuinely exists in that source, that its numbers and units match the claim, and that it refers to the claim's subject and event. If any check fails, the verdict is downgraded to `UNVERIFIABLE`. The gate can never upgrade a verdict, and the evidence shown on screen is always cut directly from the source's own text by character offsets.

**Live Web App:** https://verbatimaiunivo.vercel.app  
**Central Account & Downloads (Univo):** https://univosystems.vercel.app  
**Windows Installer (`v1.0.0`):** [Download `VerbatimSetup.exe`](https://github.com/Surudmahajan/verbatimai/releases/latest)  
**Deployment Guide:** [`docs/DEPLOY.md`](docs/DEPLOY.md)

**Measured:** on 40 labeled claims, a plain LLM fact-checker put evidence on screen that wasn't in its source 5.7% of the time with `gpt-oss-120b` and 14.7% with `gpt-oss-20b`. With the Verbatim Gate: **0%** for both.

---

## How to Use Verbatim

### 1. Sign in via Univo SSO (Web or Windows Desktop)
- **Web (`https://verbatimaiunivo.vercel.app`):** Click **Continue with Univo Account →** to sign in once via Google or Email on Univo and sync your monthly quota.
- **Windows Desktop (`VerbatimSetup.exe`):** Install from [GitHub Releases](https://github.com/Surudmahajan/verbatimai/releases/latest). Clicking **Continue with Univo Account →** automatically opens your **default system browser** (`Chrome`, `Brave`, or `Edge`) so you reuse your existing Google login without re-entering passwords inside the desktop window.
- **View-only Shared Reports:** Anyone with a `/session/[id]/report` link can read verified evidence and source highlights without logging in.

### 2. Ways to Check Claims
- **Listen Live (`10s` streaming checks):** Uses native Web Speech Recognition (with multilingual **Hindi / Marathi / non-English → English verification** + automatic Whisper audio chunk failover) to extract and check claims continuously as you speak.
- **Paste a Transcript:** Paste speeches, podcasts, or interview text (`Speaker:` labels supported).
- **Upload or Record Audio:** Transcribed via any OpenAI-compatible Whisper `/audio/transcriptions` endpoint (`STT_*`).
- **Paste a Link:** Fact-check news articles or YouTube videos directly from their text/captions.
- **Debate Arena (`/arena`):** Watch two LLMs debate a topic while every factual claim is verified in real time through the same Verbatim Gate.

---

## Discipline & Stack

Five components working together from one Next.js 16 application:

| # | Component | Tech | What it does |
|---|-----------|------|--------------|
| 1 | Web UI | Next.js 16, React 19, Tailwind 4, SSE (`EventSource`) | Paste / upload / record / live mic / link input, real-time claim feed, highlighted verbatim quotes inside retrieved sources, corroboration badges, shareable Open Graph reports, Admin RBAC panel |
| 2 | API Service | Next.js Route Handlers (TypeScript), `after()` jobs | Sessions, uploads, live speech segments/chunks, links, SSE event replay (`Last-Event-ID`), Univo Firebase SSO sessions, `/api/admin/*` |
| 3 | Verification Pipeline | Deterministic TypeScript + LLM Client | Transcribe/normalize → extract claims → cache → multi-provider web search → judge → **Verbatim Gate** + corroboration |
| 4 | Storage & Cache | Neon Serverless Postgres / In-memory (`@electric-sql/pglite` in tests) | Sessions, segments, claims, retrieved sources, verdicts, rate-limit counters, usage metering, replayable event log, verified claim cache |
| 5 | Eval & Security Suite | `vitest` (`21` files / `864` tests) + `tsx` eval CLI | Unit + fuzz + security/RBAC tests, 40-claim three-mode ablation (`eval/results.md`) |

**External Providers (with automatic failover):**
- **LLMs:** OpenRouter (`OPENROUTER_MODELS`) + NVIDIA NIM (`NVIDIA_MODELS`, reasoning tokens disabled for low-latency live checking) with automatic model/provider failover on 429/402/timeouts.
- **Web Search:** Multi-provider failover configurable via `SEARCH_PROVIDERS` across **Parallel**, **Serper**, **Jina Reader/Search**, and **Tavily**.
- **Speech-to-Text (optional):** Any Whisper-compatible `/audio/transcriptions` endpoint via `STT_BASE_URL`, `STT_API_KEY`, `STT_MODEL`.
- **Auth:** Server-side Firebase RS256 JWKS + Identity Toolkit token revocation lookup + `HttpOnly` HMAC-signed session cookies (`VERBATIM_SESSION_SECRET`) shared with **Univo**.

---

## Architecture

```text
┌──────────────────────────── WEB & DESKTOP APP ────────────────────────┐
│ Live Mic | Transcript | Audio | Link | Debate Arena · Shareable Report│
└──────────────┬───────────────────────────────────────▲────────────────┘
               │ REST (POST sessions, live segments)   │ SSE (Last-Event-ID)
               ▼                                       │
┌─────────────────────── NEXT.JS API (web/app/api) ────┴────────────────┐
│  PIPELINE (per session background job + concurrency semaphore)        │
│  ① Ingest (text, audio, live speech, article link, YouTube captions)  │
│  ─► ② Optional Whisper STT & Multilingual Normalization               │
│  ─► ③ Extract Atomic Checkable Claims (LLM) ─► ④ Guarded Claim Cache  │
│  ─► ⑤ Multi-Search Retrieval (Parallel → Serper → Jina → Tavily)      │
│  ─► ⑥ Judge Verdict & Cite Exact Span (OpenRouter → NVIDIA NIM)       │
│  ─► ⑦ VERBATIM GATE (plain code) + Corroboration ─► ⑧ Postgres + SSE  │
└──────────────┬────────────────────────────────────────────────────────┘
               ▼
 Neon Postgres / In-memory: sessions · segments · claims · verdicts · usage
```

---

## The Verbatim Gate

[`web/lib/server/gate.ts`](web/lib/server/gate.ts) — plain deterministic code with **zero LLM calls**:

1. **Existence.** The quote must exist in the cited source: exact match after normalizing case, unicode quotes/dashes, and whitespace; then punctuation-insensitive match; then fuzzy match (≥ 95), allowed only if the matched span has *identical* digits and negation-word count. Matches require word boundaries (`"possible"` never matches inside `"impossible"`). The UI renders the source's exact substring by character offset, never the model's wording.
2. **Entity anchor.** At least one named subject from the claim (person, organization, location, acronym) must appear in the evidence, the source title, or adjacent sentences (`"Chandrayaan-3 launched in July. Its lander Vikram touched down…"`). Acronyms match case-sensitively.
3. **Numbers & units.** Percentages, years, fiscal years (`FY24`, `2023-24`), currencies, `million`/`billion`, `lakh`/`crore`, and units (`km`/`m`/`ft`, `km/s` vs `m/s`, `km/h` vs `mph`, `kg`/`g`/`tonnes`, `°C`/`°F`) are converted and checked individually. A length never matches a speed.
4. **Event alignment.** If a claim asserts an event (`"built"` / `"launched"`) and the quote describes only a different event (`"fell"` / `"landed"`), a `SUPPORTED` verdict downgrades to `UNVERIFIABLE` even when years match.

After the gate:
- **Source crediting:** URLs are categorized (`official` → `research` → `news` → `reference` → `other`) so stronger sources are inspected first.
- **Corroboration:** Code checks remaining retrieved sites against the exact same gate criteria (`"Also found on N other sites"`) with zero extra LLM calls.

Decision table (fixed precedence: existence → entity → numbers → event):

| Model verdict | Numbers | Subject | Final |
|---|---|---|---|
| `SUPPORTED` | match or n/a | pass | `SUPPORTED` (`UNVERIFIABLE` if event conflicts) |
| `SUPPORTED` | mismatch | any | `UNVERIFIABLE`: numbers disagree |
| `SUPPORTED` | absent | any | `UNVERIFIABLE`: figure not in quote |
| `CONTRADICTED` | mismatch or n/a | pass | `CONTRADICTED` |
| `CONTRADICTED` | match | pass | `UNVERIFIABLE`: quote agrees with claim figures, unless it also states another figure or negation (`CONTRADICTED`) |
| `CONTRADICTED` | absent | pass | `CONTRADICTED` |
| any | any | fail | `UNVERIFIABLE`: quote isn't about the claim's subject |

---

## Benchmark

40 hand-labeled claims (15 true, 15 false, 5 subject/year/event traps, 5 unverifiable; 21 containing numbers), scored across 3 ablation modes on identical sources and judge outputs. Run with `make eval`.

> **Provider note:** Published benchmark runs below (`eval/results.md`, `eval/results_gpt-oss-20b.md`) were judged with `openai/gpt-oss-120b` and `openai/gpt-oss-20b`. The deterministic Verbatim Gate enforces the 0% hallucinated-quote guarantee regardless of which runtime model is configured.

| Model | Mode | Made-up evidence on screen | Accuracy (answered) | Abstention | Overall accuracy | Answered |
|---|---|---|---|---|---|---|
| `gpt-oss-120b` | A. Baseline (un-gated) | **5.7%** (2/35) | 97.1% | 12.5% | 95.0% | 35/40 |
| `gpt-oss-120b` | B. + Existence check | **0%** | 97.1% | 12.5% | 95.0% | 35/40 |
| `gpt-oss-120b` | C. VerbatimAI, full gate | **0%** | 97.1% | 12.5% | 95.0% | 35/40 |
| `gpt-oss-20b` | A. Baseline (un-gated) | **14.7%** (5/34) | 100% | 15.0% | 97.5% | 34/40 |
| `gpt-oss-20b` | B. + Existence check | **0%** | 100% | 15.0% | 97.5% | 34/40 |
| `gpt-oss-20b` | C. VerbatimAI, full gate | **0%** | 100% | 20.0% | 92.5% | 32/40 |

Full details and failure analyses: [`eval/results.md`](eval/results.md) and [`eval/results_gpt-oss-20b.md`](eval/results_gpt-oss-20b.md).

---

## Local Development Setup

### Option 1: One-Command Docker
```bash
cp .env.example .env      # add OPENROUTER_API_KEY / NVIDIA_API_KEY and at least one search key
make up                   # or: docker compose up --build
```
Open **http://localhost:3000** (`/api/health` reports key/DB status without exposing secrets).

### Option 2: Node.js 20+ (`web/`)
```bash
git clone https://github.com/Surudmahajan/verbatimai.git
cd verbatimai
cp .env.example .env

cd web
npm install
npm run dev
```

Without `DATABASE_URL`, sessions run in-memory cleanly for local testing. In production, configure `DATABASE_URL` (Neon Postgres), `VERBATIM_SESSION_SECRET` (32+ random chars), and `FIREBASE_*` / `UNIVO_APP_URL`.

Check a single claim directly from the CLI:
```bash
cd web && npm run check -- "India's GDP grew 8.2% in FY24"
```

### Tests, Typecheck & Eval
```bash
make test        # 864 vitest tests (21 files; PGlite runs Postgres contract tests)
make typecheck   # tsc --noEmit
make eval        # 40-claim ablation runner
```

### Package Windows Desktop App (`VerbatimSetup.exe`)
```powershell
powershell -ExecutionPolicy Bypass -File .\desktop\build_installer.ps1
```
Produces a thin `~8 MB` launcher (`dist\Verbatim\Verbatim.exe` + `dist\VerbatimSetup.exe`) that opens the live Vercel app in a dedicated browser profile with native microphone access and a localhost system-browser SSO handoff (`127.0.0.1`).

---

## Technical Decisions & Hardening Highlights

- **Deterministic Gate vs. LLM Self-Critique:** Splitting verdict generation from offset-verified span extraction turns citation hallucination checking into deterministic string/number/event verification (~milliseconds, 0% fake quotes).
- **Safe Claim Caching:** Cache hits require matching numbers and negation counts in addition to fuzzy text similarity so `"X is Y"` never serves `"X is not Y"`.
- **Server-Side Security & Auth:** Native `node:crypto` RS256 JWKS verification + Google Identity Toolkit revocation checks, HMAC-signed `HttpOnly` session cookies, strict `UNIVO_APP_URL` CORS allowlisting, per-IP/user rate limits (`sessions`, `chunks`, `runs`), and `ADMIN_EMAILS` RBAC.
- **SSE Event Replay:** Reconnects cleanly via `Last-Event-ID` across stateless Vercel serverless functions backed by Neon Postgres.

---

## Repository Layout

```text
web/app/                   Next.js pages (/, /arena, /session/[id], /session/[id]/report) & API routes
web/app/api/               sessions, live segments/chunks, audio, link, arena, auth, admin, health
web/lib/server/            ingest, extract, cache, retrieve, judge, gate, numbers, entity, eventCheck, run
web/lib/server/clients/    OpenRouter/NVIDIA chat, Parallel/Serper/Jina/Tavily search, Whisper STT
web/lib/server/store/      Neon Postgres & in-memory stores sharing one typed interface
web/components/            UI, AuthGate/AuthContext, LiveRecorder, LiveCheckFeed, SiteHeader/Footer
web/test/                  21 Vitest suites (864 tests including gate fuzzing & security RBAC)
desktop/                   Windows --app launcher, system-browser loopback SSO, Inno Setup installer
eval/                      40-claim benchmark harness & reproducible results
docs/DEPLOY.md             Vercel + Neon free-tier deployment guide
```

---

## License

Copyright (c) 2026-2027 Surud Mahajan (Univo Ecosystem / Verbatim).  
Licensed under the **Proprietary Source-Available Evaluation & Portfolio License** — see [`LICENSE`](LICENSE) for full terms. Viewing, cloning, and running locally for technical evaluation or portfolio review is permitted; commercial use or hosted re-deployment without written permission is prohibited.
