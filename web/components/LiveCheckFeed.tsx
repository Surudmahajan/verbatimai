"use client";

import Link from "next/link";
import { useLiveSession } from "@/lib/useSession";
import { CheckBadges, VerdictBadge, ruleFor } from "./badges";
import { VerificationRing } from "./MotionPrimitives";

/**
 * Compact inline live-checking stream displayed directly inside the homepage workspace
 * as claims are extracted and verified during a live recording.
 */
export function LiveCheckFeed({ id }: { id: string }) {
  const { claims, segments, status, error, connected } = useLiveSession(id);

  let supported = 0;
  let contradicted = 0;
  let unverifiable = 0;
  let checking = 0;
  for (const c of claims) {
    if (c.status === "checking") checking++;
    else if (c.status === "done" && c.verdict) {
      if (c.verdict.final_verdict === "SUPPORTED") supported++;
      else if (c.verdict.final_verdict === "CONTRADICTED") contradicted++;
      else unverifiable++;
    }
  }

  return (
    <div className="rounded-xl border border-line bg-sheet/90 p-4 space-y-3.5" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-frost px-2.5 py-0.5 font-medium text-forest">
            <span className={`size-1.5 rounded-full ${status === "done" ? "bg-ok" : connected ? "bg-teal" : "bg-unk"}`} />
            {status === "done" ? "Finished" : "Checking live"}
          </span>
          <span className="font-medium text-ok num">{supported} supported</span>
          <span className="text-line-strong">·</span>
          <span className="font-medium text-bad num">{contradicted} contradicted</span>
          <span className="text-line-strong">·</span>
          <span className="font-medium text-unk num">{unverifiable} unverifiable</span>
          {checking > 0 && (
            <>
              <span className="text-line-strong">·</span>
              <span className="inline-flex items-center gap-1 text-teal num">
                <VerificationRing size="sm" /> {checking} checking
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-3 text-xs font-medium">
          <Link href={`/session/${id}`} className="text-teal hover:text-forest hover:underline underline-offset-4">
            Open full view →
          </Link>
          <Link href={`/session/${id}/report`} className="text-soft hover:text-ink hover:underline underline-offset-4">
            Report
          </Link>
        </div>
      </div>

      {error && <p className="text-xs text-bad">{error}</p>}

      {claims.length === 0 ? (
        <div className="flex items-center gap-2.5 py-2 text-xs text-soft">
          <VerificationRing size="sm" />
          <span>
            {segments.length === 0
              ? "Listening for your first factual claim…"
              : status === "live"
                ? "Listening & checking spoken facts live (say a specific number, date, or fact)…"
                : "Extracting claims and searching live web evidence…"}
          </span>
        </div>
      ) : (
        <ul className="max-h-72 space-y-2.5 overflow-y-auto pr-1">
          {[...claims].reverse().map((c) => (
            <li
              key={c.id}
              className={`rounded-r-xl border border-line/80 border-l-[3px] bg-paper/75 px-3.5 py-2.5 ${ruleFor(c)}`}
            >
              <div className="flex items-start justify-between gap-3">
                <p className="text-sm leading-snug text-ink">{c.text}</p>
                <VerdictBadge claim={c} />
              </div>
              {c.verdict && c.status === "done" && (
                <div className="mt-2 space-y-1.5">
                  <CheckBadges verdict={c.verdict} compact />
                  {c.verdict.evidence && (
                    <p className="border-l-2 border-sage/60 pl-2.5 font-serif text-xs italic text-soft line-clamp-2">
                      &ldquo;{c.verdict.evidence}&rdquo;
                    </p>
                  )}
                  {c.source?.url && (
                    <a
                      href={c.source.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-block max-w-full truncate text-[11px] text-teal hover:underline"
                    >
                      {c.source.title || c.source.url}
                    </a>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
