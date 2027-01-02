"use client";

import type { ReactNode } from "react";
import { useAuth } from "./AuthContext";

export function AuthGate({ children }: { children: ReactNode }) {
  const { user, loading, desktopPort } = useAuth();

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

  const handleContinue = () => {
    if (desktopPort) {
      // Top-level navigation avoids Chromium Private Network Access blocks on HTTPS -> http://127.0.0.1 fetch()
      window.location.href = `http://127.0.0.1:${desktopPort}/auth/start-page`;
      return;
    }
    redirectInSameWindow();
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
          onClick={handleContinue}
          className="arctic-btn-primary w-full rounded-xl py-2.5 px-4 text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
        >
          <span>Continue with Univo Account →</span>
        </button>

        <p className="text-xs text-soft">
          {desktopPort
            ? "Opens your default browser (Chrome, Brave, Edge) so you can use your existing Google session."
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
