/** Runtime settings read from the environment. Keys are never logged or returned. */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { NVIDIA_URL, OPENROUTER_URL, type Provider } from "./clients/llm";

let rootEnvLoaded = false;

/**
 * Local runs keep one .env at the repo root (next to web/), like the Python API did. Variables already set win,
 * so on Vercel the project's Environment Variables are what count. Tests never read it.
 */
function loadRootEnv(): void {
  if (rootEnvLoaded || process.env.VITEST) return;
  rootEnvLoaded = true;
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "..", ".env"),
    path.resolve(process.cwd(), "..", "..", "..", ".env"),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    let v = m[2];
    if (/^(["'`]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

export const DEFAULT_OPENROUTER_MODELS = "openrouter/free,nvidia/nemotron-3.5-super-vl:free";
export const DEFAULT_NVIDIA_MODELS = "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning,qwen/qwen4-35b-a3b";
export const DEFAULT_SEARCH_PROVIDERS = "parallel,serper,jina,tavily";

const env = (name: string) => (process.env[name] ?? "").trim();
const list = (name: string, def: string) => (env(name) || def).split(",").map((m) => m.trim()).filter(Boolean);

export interface Settings {
  openrouterApiKey: string;
  openrouterModels: string[];
  nvidiaApiKey: string;
  nvidiaModels: string[];
  tavilyApiKey: string;
  parallelApiKey: string;
  serperApiKey: string;
  jinaApiKey: string;
  searchProviders: string[];
  sttBaseUrl: string;
  sttApiKey: string;
  sttModel: string;
  databaseUrl: string;
}

export function getSettings(): Settings {
  loadRootEnv();
  return {
    openrouterApiKey: env("OPENROUTER_API_KEY"),
    openrouterModels: list("OPENROUTER_MODELS", DEFAULT_OPENROUTER_MODELS),
    nvidiaApiKey: env("NVIDIA_API_KEY"),
    nvidiaModels: list("NVIDIA_MODELS", DEFAULT_NVIDIA_MODELS),
    tavilyApiKey: env("TAVILY_API_KEY"),
    parallelApiKey: env("PARALLEL_API_KEY"),
    serperApiKey: env("SERPER_API_KEY"),
    jinaApiKey: env("JINA_API_KEY"),
    searchProviders: list("SEARCH_PROVIDERS", DEFAULT_SEARCH_PROVIDERS).map((p) => p.toLowerCase()),
    sttBaseUrl: env("STT_BASE_URL"),
    sttApiKey: env("STT_API_KEY"),
    sttModel: env("STT_MODEL"),
    databaseUrl: env("DATABASE_URL") || env("POSTGRES_URL"),
  };
}

/** At least one AI provider plus at least one web search key. Speech is optional. */
export const searchConfigured = (s: Settings) =>
  Boolean(s.parallelApiKey || s.serperApiKey || s.jinaApiKey || s.tavilyApiKey);
export const keysConfigured = (s: Settings) => Boolean((s.openrouterApiKey || s.nvidiaApiKey) && searchConfigured(s));
export const speechConfigured = (s: Settings) => Boolean(s.sttBaseUrl && s.sttApiKey && s.sttModel);

/** Check whether a Firebase-verified email is listed in ADMIN_EMAILS. */
export function isAdminEmail(email: string, emailVerified = false): boolean {
  if (!emailVerified || !email) return false;
  const normalized = email.trim().toLowerCase();
  const configured = (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(normalized);
}

export function activeSearchProviderNames(s: Settings): string[] {
  const configured = new Set<string>();
  if (s.parallelApiKey) configured.add("Parallel");
  if (s.serperApiKey) configured.add("Serper");
  if (s.jinaApiKey) configured.add("Jina");
  if (s.tavilyApiKey) configured.add("Tavily");
  const labelMap: Record<string, string> = {
    parallel: "Parallel",
    serper: "Serper",
    jina: "Jina",
    tavily: "Tavily",
  };
  const ordered: string[] = [];
  for (const id of s.searchProviders) {
    const label = labelMap[id];
    if (label && configured.has(label) && !ordered.includes(label)) ordered.push(label);
  }
  for (const label of configured) {
    if (!ordered.includes(label)) ordered.push(label);
  }
  return ordered;
}

export function providers(s: Settings): Provider[] {
  return [
    { name: "NVIDIA", base_url: NVIDIA_URL, api_key: s.nvidiaApiKey, models: s.nvidiaModels },
    { name: "OpenRouter", base_url: OPENROUTER_URL, api_key: s.openrouterApiKey, models: s.openrouterModels, extra_headers: { "X-Title": "Verbatim Arena" } },
  ];
}
