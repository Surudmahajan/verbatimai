"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "./AuthContext";

export function AuthGate({ children }: { children: ReactNode }) {
  const { user, loading, desktopPort, signInWithUnivoToken } = useAuth();
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [connectingDesktop, setConnectingDesktop] = useState(false);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollRef.current !== null) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, []);

  if (loading) {
    return (
      <div className="mx-auto max-w-md px-5 py-24 text-center text-sm text-soft">
        Checking your Univo session…
      </div>
    );
  }

  if (user) {
    return <>{children}</>;
  }

  const univoUrl = (process.env.NEXT_PUBLIC_UNIVO_URL || "http://localhost:5173").replace(/\/$/, "");
  const redirectInSameWindow = () => {
    const nextOrigin = typeof window !== "undefined" ? window.location.origin : "";
    const target = `${univoUrl}/#/sso-authorize?app=verbatim&next=${encodeURIComponent(nextOrigin)}`;
    window.location.href = target;
  };

  const handleContinue = async () => {
    if (!desktopPort) {
      redirectInSameWindow();
      return;
    }

    setStatusError(null);
    setConnectingDesktop(true);
    try {
      const res = await fetch(`http://127.0.0.1:${desktopPort}/auth/start`, { cache: "no-store" });
      if (!res.ok) throw new Error("Local desktop bridge did not respond.");
      const data = (await res.json()) as { state?: string };
      const state = data.state;
      if (!state) throw new Error("Desktop auth state missing.");

      setStatusMsg("Opened Univo in your default browser. Finish signing in there to connect Verbatim Desktop automatically…");
      if (pollRef.current !== null) window.clearInterval(pollRef.current);

      pollRef.current = window.setInterval(async () => {
        try {
          const pollRes = await fetch(
            `http://127.0.0.1:${desktopPort}/auth/poll?state=${encodeURIComponent(state)}`,
            { cache: "no-store" },
          );
          if (!pollRes.ok) return;
          const pollBody = (await pollRes.json()) as { status?: string; id_token?: string };
          if (pollBody.status === "completed" && pollBody.id_token) {
            if (pollRef.current !== null) {
              window.clearInterval(pollRef.current);
              pollRef.current = null;
            }
            await signInWithUnivoToken(pollBody.id_token);
            setConnectingDesktop(false);
            setStatusMsg(null);
          }
        } catch {
          // ignore transient poll hiccups while waiting on user browser sign-in
        }
      }, 1200);
    } catch {
      setConnectingDesktop(false);
      setStatusError("Could not reach desktop browser handoff. Opening Univo directly instead…");
      redirectInSameWindow();
    }
  };

  return (
    <div className="mx-auto max-w-md px-5 py-16 sm:py-24">
      <div className="rounded-2xl border border-line bg-sheet p-6 sm:p-8 shadow-sm space-y-5 text-center">
        <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-sage/60 bg-paper shadow-xs">
          <img src="/verbatim-logo.png" alt="Verbatim logo" width={30} height={30} className="size-7.5 object-contain" />
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-sage/60 bg-paper px-3 py-0.5 text-[11px] font-medium text-forest">
          Univo Single Sign-On
        </span>

        <div className="space-y-2">
          <h1 className="font-serif text-2xl text-ink">Sign in through Univo</h1>
          <p className="text-sm text-soft leading-relaxed">
            Verbatim shares your central Univo account and monthly quota — no separate account required.
            Shared report links remain view-only.
          </p>
        </div>

        <button
          type="button"
          disabled={connectingDesktop}
          onClick={() => void handleContinue()}
          className="arctic-btn-primary w-full rounded-xl py-2.5 px-4 text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-70"
        >
          <span>{connectingDesktop ? "Waiting for Browser Sign-In…" : "Continue with Univo Account →"}</span>
        </button>

        {statusMsg && (
          <div className="rounded-xl border border-sage/50 bg-paper px-3.5 py-2.5 text-xs text-forest leading-relaxed">
            {statusMsg}
          </div>
        )}
        {statusError && (
          <div className="rounded-xl border border-red-300 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 leading-relaxed">
            {statusError}
          </div>
        )}

        <p className="text-xs text-soft">
          {desktopPort
            ? "Opens your system browser (Chrome, Brave, Edge) so you can use your existing Google session."
            : "You'll sign in once on Univo (Google or Email) and return here automatically."}
        </p>

        {desktopPort && (
          <button
            type="button"
            onClick={redirectInSameWindow}
            className="text-[11.5px] text-soft underline hover:text-ink cursor-pointer"
          >
            Or sign in inside this window instead
          </button>
        )}
      </div>
    </div>
  );
}
