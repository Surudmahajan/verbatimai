"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { API_URL } from "@/lib/api";
import {
  firebaseClientConfigured,
  firebaseEmailSignIn,
  firebaseEmailSignUp,
  firebaseGoogleSignIn,
  firebaseSendResetEmail,
  firebaseSignOut,
  subscribeFirebaseAuth,
} from "@/lib/firebase";

export interface VerbatimUser {
  uid: string;
  email: string;
  name: string;
  plan_tier: string;
  role: string;
}

export interface VerbatimUsage {
  period_key: string;
  live_seconds_used: number;
  live_mins_used: number;
  live_mins_limit: number | null;
  checks_count: number;
}

interface AuthContextValue {
  user: VerbatimUser | null;
  usage: VerbatimUsage | null;
  loading: boolean;
  configured: boolean;
  signInGoogle: () => Promise<void>;
  signInEmail: (email: string, password: string) => Promise<void>;
  signUpEmail: (name: string, email: string, password: string) => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  signOutUser: () => Promise<void>;
  refreshSession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function exchangeToken(path: string, idToken: string): Promise<{ user: VerbatimUser; usage: VerbatimUsage }> {
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id_token: idToken }),
  });
  const body = (await res.json()) as { user?: VerbatimUser; usage?: VerbatimUsage; detail?: string };
  if (!res.ok || !body.user || !body.usage) {
    throw new Error(typeof body.detail === "string" ? body.detail : "Authentication verification failed.");
  }
  return { user: body.user, usage: body.usage };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<VerbatimUser | null>(null);
  const [usage, setUsage] = useState<VerbatimUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const configured = firebaseClientConfigured();

  const refreshSession = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/auth/me`, { cache: "no-store" });
      if (res.ok) {
        const body = (await res.json()) as { user: VerbatimUser; usage: VerbatimUsage };
        setUser(body.user);
        setUsage(body.usage);
        return;
      }
    } catch {
      // ignore offline
    }
    setUser(null);
    setUsage(null);
  }, []);

  useEffect(() => {
    let active = true;

    async function handleSsoHashFirst() {
      if (typeof window !== "undefined" && window.location.hash.includes("univo_sso=")) {
        const params = new URLSearchParams(window.location.hash.slice(1));
        const token = params.get("univo_sso");
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
        if (token) {
          try {
            const data = await exchangeToken("/auth/univo-session", token);
            if (active) {
              setUser(data.user);
              setUsage(data.usage);
              setLoading(false);
              return true;
            }
          } catch {
            // fall through to normal session check
          }
        }
      }
      return false;
    }

    let unsub = () => {};
    void handleSsoHashFirst().then((handled) => {
      if (!active) return;
      if (handled) return;

      unsub = subscribeFirebaseAuth((fbUser) => {
        if (!active) return;
        if (!fbUser) {
          void refreshSession().finally(() => {
            if (active) setLoading(false);
          });
          return;
        }
        void fbUser
          .getIdToken()
          .then((tok) => exchangeToken("/auth/session", tok))
          .then((data) => {
            if (!active) return;
            setUser(data.user);
            setUsage(data.usage);
          })
          .catch(() => {
            if (!active) return;
            void refreshSession();
          })
          .finally(() => {
            if (active) setLoading(false);
          });
      });
    });

    return () => {
      active = false;
      unsub();
    };
  }, [refreshSession]);

  const signInGoogle = useCallback(async () => {
    const fbUser = await firebaseGoogleSignIn();
    const data = await exchangeToken("/auth/session", await fbUser.getIdToken());
    setUser(data.user);
    setUsage(data.usage);
  }, []);

  const signInEmail = useCallback(async (email: string, password: string) => {
    const fbUser = await firebaseEmailSignIn(email, password);
    const data = await exchangeToken("/auth/session", await fbUser.getIdToken());
    setUser(data.user);
    setUsage(data.usage);
  }, []);

  const signUpEmail = useCallback(async (name: string, email: string, password: string) => {
    const fbUser = await firebaseEmailSignUp(name, email, password);
    const data = await exchangeToken("/auth/session", await fbUser.getIdToken(true));
    setUser(data.user);
    setUsage(data.usage);
  }, []);

  const resetPassword = useCallback(async (email: string) => {
    await firebaseSendResetEmail(email);
  }, []);

  const signOutUser = useCallback(async () => {
    await fetch(`${API_URL}/auth/logout`, { method: "POST" }).catch(() => undefined);
    await firebaseSignOut().catch(() => undefined);
    setUser(null);
    setUsage(null);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        usage,
        loading,
        configured,
        signInGoogle,
        signInEmail,
        signUpEmail,
        resetPassword,
        signOutUser,
        refreshSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
