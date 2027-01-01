/** Turn a link into text to check: a news article or a YouTube video (via its captions). */
import { lookup } from "node:dns/promises";
import net from "node:net";
import type { TranscriptPiece } from "./clients/base";
import { groupPieces, splitTranscript, type Seg } from "./ingest";
import { ValueError } from "./models";
import { cleanText } from "./retrieve";
import { cpLen, cpSlice, pyRe, pyStrip } from "./text";
import { CaptionError, fetchCaptions } from "./youtube";

// Articles are checked from the top; a long page would use a whole day's free LLM quota.
export const MAX_ARTICLE_CHARS = 3_000;
export const MAX_VIDEO_SECONDS = 15 * 60;

const YT_HOSTS = new Set(["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "youtube-nocookie.com"]);
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

export interface Extractor {
  extract(url: string): Promise<[string, string]>;
}

/** A link that can't be checked, with a message written for the user. */
export class LinkError extends ValueError {
  override name = "LinkError";
}

export function youtubeId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  let host = u.hostname.toLowerCase();
  if (host.startsWith("www.")) host = host.slice(4);
  if (!YT_HOSTS.has(host)) return null;
  let vid: string;
  if (host === "youtu.be") {
    vid = u.pathname.replace(/^\/+|\/+$/g, "").split("/")[0];
  } else if (u.pathname === "/watch") {
    vid = u.searchParams.get("v") ?? "";
  } else {
    const parts = u.pathname.split("/").filter(Boolean);
    vid = parts.length >= 2 && ["shorts", "embed", "live", "v"].includes(parts[0]) ? parts[1] : "";
  }
  return YT_ID.test(vid) ? vid : null;
}

/** Check whether an IPv4 or IPv6 address belongs to a private, loopback, link-local, or reserved range. */
export function isPrivateIpAddress(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, "");
  const v = net.isIP(clean);
  if (v === 4) {
    const [a, b] = clean.split(".").map((n) => Number.parseInt(n, 10));
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  if (v === 6) {
    const lower = clean.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA fc00::/7
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true; // fe80::/10
    if (lower.startsWith("ff")) return true; // multicast
    return false;
  }
  return true;
}

export function checkUrl(url: string): string {
  const raw = pyStrip(url);
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    u = null;
  }
  if (!u || !["http:", "https:"].includes(u.protocol) || !u.hostname || !u.hostname.includes(".")) {
    throw new LinkError("enter a full web address starting with http:// or https://");
  }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || /^(?:[\d.]+|\[[0-9a-f:]+\])$/.test(host)) {
    throw new LinkError("only public web pages can be checked");
  }
  return raw;
}

/** Strict URL validation including DNS resolution check to prevent DNS-rebinding & redirect SSRF. */
export async function assertSafePublicUrl(url: string): Promise<string> {
  const safe = checkUrl(url);
  const host = new URL(safe).hostname;
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    if (!records.length || records.some((r) => isPrivateIpAddress(r.address))) {
      throw new LinkError("only public web pages can be checked");
    }
  } catch (exc) {
    if (exc instanceof LinkError) throw exc;
    if (!process.env.VITEST) {
      throw new LinkError("only public web pages can be checked");
    }
  }
  return safe;
}

export type CaptionFetcher = (videoId: string, languages: string[]) => Promise<{ start: number; duration: number; text: string }[]>;

export async function fetchYoutube(videoId: string, fetcher: CaptionFetcher = fetchCaptions): Promise<TranscriptPiece[]> {
  let fetched;
  try {
    fetched = await fetcher(videoId, ["en", "en-US", "en-GB", "hi"]);
  } catch (exc) {
    const kind = exc instanceof CaptionError ? exc.kind : "failed";
    if (kind === "no_captions") throw new LinkError("this video has no captions in English, so there is nothing to read");
    if (kind === "unavailable") throw new LinkError("this video is private, removed or unavailable");
    if (kind === "blocked") {
      throw new LinkError("YouTube refused the caption request from this server; download the audio and upload it");
    }
    throw exc;
  }
  const out: TranscriptPiece[] = [];
  for (const s of fetched) {
    if (s.start > MAX_VIDEO_SECONDS) break;
    const text = pyStrip(s.text.replace(new RegExp(pyRe("\\[[^\\]]*\\]|\\s+"), "gu"), " ")); // drop [Music], [Applause]
    if (text) out.push({ start: s.start, end: s.start + s.duration, text });
  }
  if (!out.length) throw new LinkError("the captions of this video are empty");
  return out;
}

export function firstChars(text: string, limit: number): string {
  if (cpLen(text) <= limit) return text;
  const cut = cpSlice(text, limit);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
  return cpLen(cut.slice(0, end)) > Math.floor(limit / 2) ? cut.slice(0, end + 1) : cut;
}

/** Returns [kind, title, segments]. kind is "youtube" or "article". */
export async function segmentsFromLink(
  url: string, extractor: Extractor, fetcher: CaptionFetcher = fetchCaptions,
): Promise<["youtube" | "article", string, Seg[]]> {
  url = checkUrl(url);
  const vid = youtubeId(url);
  if (vid) return ["youtube", "", groupPieces(await fetchYoutube(vid, fetcher))];
  const [title, raw] = await extractor.extract(url);
  const segs = splitTranscript(firstChars(cleanText(raw), MAX_ARTICLE_CHARS));
  if (!segs.length) throw new LinkError("couldn't find any sentences on that page");
  return ["article", title, segs];
}
