"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

const CHUNK_SECONDS = 6;
const TEXT_FLUSH_MS = 3000;
const CONTINUOUS_FLUSH_MS = 8500;
const BAR_COUNT = 16;
const SPEECH_LANG_STORAGE_KEY = "verbatim-speech-lang";

const SPEECH_LANGUAGES: readonly { code: string; label: string }[] = [
  { code: "en-US", label: "English (US)" },
  { code: "en-IN", label: "English (India)" },
  { code: "hi-IN", label: "Hindi (हिन्दी)" },
  { code: "mr-IN", label: "Marathi (मराठी)" },
  { code: "es-ES", label: "Spanish (Español)" },
  { code: "fr-FR", label: "French (Français)" },
  { code: "de-DE", label: "German (Deutsch)" },
  { code: "pt-BR", label: "Portuguese" },
  { code: "ar-SA", label: "Arabic (العربية)" },
  { code: "ja-JP", label: "Japanese (日本語)" },
];

interface SpeechRecAlternative {
  transcript: string;
}
interface SpeechRecResult {
  isFinal: boolean;
  0?: SpeechRecAlternative;
}
interface SpeechRecEvent {
  resultIndex: number;
  results: ArrayLike<SpeechRecResult>;
}
interface SpeechRecInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: SpeechRecEvent) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}
type SpeechRecCtor = new () => SpeechRecInstance;

function getSpeechRecCtor(): SpeechRecCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecCtor;
    webkitSpeechRecognition?: SpeechRecCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface LiveRecorderProps {
  /** Existing session id (optional when `onStartSession` creates the session on first start). */
  id?: string | null;
  /** Called on start when no `id` exists yet; should create a session and return its id. */
  onStartSession?: () => Promise<string>;
  /** Whether server Whisper STT (`STT_API_KEY`) is configured. When false, browser SpeechRecognition streams live text segments. */
  speechConfigured?: boolean;
  disabled?: boolean;
  onDone?: (sessionId: string) => void;
  compact?: boolean;
}

/**
 * Live microphone listener with real-time voice level meter, live captions, and instant streaming claim checks.
 * Uses Whisper audio chunks when server STT is configured, or browser SpeechRecognition -> /live/segment otherwise.
 */
export function LiveRecorder({
  id,
  onStartSession,
  speechConfigured,
  disabled = false,
  onDone,
  compact = false,
}: LiveRecorderProps) {
  const [state, setState] = useState<"idle" | "starting" | "listening" | "finishing" | "done">("idle");
  const [speechReady, setSpeechReady] = useState<boolean>(Boolean(speechConfigured));
  const [seconds, setSeconds] = useState(0);
  const [sent, setSent] = useState(0);
  const [interim, setInterim] = useState("");
  const [lastSentText, setLastSentText] = useState("");
  const [error, setError] = useState("");
  const [speechLang, setSpeechLang] = useState("en-US");
  const [levels, setLevels] = useState<number[]>(() => Array(BAR_COUNT).fill(0.12));

  const sessionIdRef = useRef<string | null>(id ?? null);
  const speechModeRef = useRef<"browser" | "chunk">("browser");
  const stream = useRef<MediaStream | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const speechRec = useRef<SpeechRecInstance | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const meterRaf = useRef<number>(0);

  const stopping = useRef(false);
  const offset = useRef(0);
  const startedAt = useRef(0);
  const pending = useRef<Promise<unknown>[]>([]);
  const clock = useRef<ReturnType<typeof setInterval> | null>(null);
  const cut = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textFlushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const continuousFlushTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastSegmentAt = useRef(0);
  const latestInterimRef = useRef("");
  const textBuffer = useRef<string[]>([]);

  useEffect(() => {
    if (speechConfigured !== undefined) {
      setSpeechReady(speechConfigured);
      return;
    }
    api
      .health()
      .then((h) => setSpeechReady(Boolean(h.speech_configured)))
      .catch(() => {});
  }, [speechConfigured]);

  useEffect(() => {
    if (id) sessionIdRef.current = id;
  }, [id]);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SPEECH_LANG_STORAGE_KEY);
      if (saved && SPEECH_LANGUAGES.some((l) => l.code === saved)) {
        setSpeechLang(saved);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  function cleanupAudioGraph() {
    if (meterRaf.current) {
      cancelAnimationFrame(meterRaf.current);
      meterRaf.current = 0;
    }
    if (audioCtx.current) {
      void audioCtx.current.close().catch(() => {});
      audioCtx.current = null;
    }
  }

  useEffect(
    () => () => {
      stopping.current = true;
      if (cut.current) clearTimeout(cut.current);
      if (clock.current) clearInterval(clock.current);
      if (textFlushTimer.current) clearTimeout(textFlushTimer.current);
      if (continuousFlushTimer.current) clearInterval(continuousFlushTimer.current);
      try {
        speechRec.current?.stop();
      } catch {
        // ignore stop errors on unmount
      }
      if (rec.current?.state === "recording") rec.current.stop();
      stream.current?.getTracks().forEach((t) => t.stop());
      cleanupAudioGraph();
    },
    [],
  );

  function flushTextBuffer(force = false) {
    if (textFlushTimer.current) {
      clearTimeout(textFlushTimer.current);
      textFlushTimer.current = null;
    }
    const sid = sessionIdRef.current;
    const joined = textBuffer.current.join(" ").replace(/\s+/g, " ").trim();
    if (!sid || !joined) return;
    if (!force && joined.length < 12 && !/[.!?]$/.test(joined)) {
      textFlushTimer.current = setTimeout(() => flushTextBuffer(true), TEXT_FLUSH_MS);
      return;
    }
    textBuffer.current = [];
    if (joined.length < 5) return;
    lastSegmentAt.current = Date.now();
    const elapsed = Math.max(0, Math.round((Date.now() - startedAt.current) / 1000));
    setLastSentText(joined);
    const p = api
      .sendLiveSegment(sid, joined, elapsed)
      .then(() => setSent((n) => n + 1))
      .catch((e: Error) => setError(e.message));
    pending.current.push(p);
  }

  function startMeter(mediaStream: MediaStream) {
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      audioCtx.current = ctx;
      const src = ctx.createMediaStreamSource(mediaStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      let lastDraw = 0;

      const tick = (now: number) => {
        if (stopping.current) return;
        if (now - lastDraw >= 65) {
          lastDraw = now;
          analyser.getByteFrequencyData(data);
          const next = Array.from({ length: BAR_COUNT }, (_, i) => {
            const v = data[i % Math.min(data.length, 24)] ?? 0;
            return Math.max(0.14, Math.min(1, v / 170));
          });
          setLevels(next);
        }
        meterRaf.current = requestAnimationFrame(tick);
      };
      meterRaf.current = requestAnimationFrame(tick);
    } catch {
      // meter is visual enhancement only
    }
  }

  function switchToChunkFallback() {
    if (stopping.current || speechModeRef.current === "chunk" || !speechReady) return;
    speechModeRef.current = "chunk";
    if (textFlushTimer.current) {
      clearTimeout(textFlushTimer.current);
      textFlushTimer.current = null;
    }
    if (continuousFlushTimer.current) {
      clearInterval(continuousFlushTimer.current);
      continuousFlushTimer.current = null;
    }
    try {
      speechRec.current?.stop();
    } catch {
      // ignore
    }
    speechRec.current = null;
    recordAudioChunk();
  }

  function startSpeechCaptions(useBrowserAsCheckEngine: boolean) {
    const Ctor = getSpeechRecCtor();
    if (!Ctor) return false;
    try {
      const sr = new Ctor();
      sr.continuous = true;
      sr.interimResults = true;
      sr.lang = speechLang;
      sr.onresult = (event) => {
        let interimBuf = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          const txt = res[0]?.transcript?.trim() ?? "";
          if (!txt) continue;
          if (res.isFinal) {
            if (useBrowserAsCheckEngine && speechModeRef.current === "browser") {
              textBuffer.current.push(txt);
              flushTextBuffer(false);
            } else {
              setLastSentText(txt);
            }
          } else {
            interimBuf += (interimBuf ? " " : "") + txt;
          }
        }
        latestInterimRef.current = interimBuf;
        setInterim(interimBuf);
      };
      sr.onerror = (ev) => {
        if (ev.error === "not-allowed") {
          setError("Speech recognition permission was denied by the browser.");
        } else if (
          speechReady &&
          speechModeRef.current === "browser" &&
          (ev.error === "network" || ev.error === "service-not-allowed" || ev.error === "language-not-supported")
        ) {
          switchToChunkFallback();
        }
      };
      sr.onend = () => {
        if (!stopping.current && speechModeRef.current === "browser") {
          try {
            sr.start();
          } catch {
            // browser may throttle restarts briefly
          }
        }
      };
      sr.start();
      speechRec.current = sr;
      return true;
    } catch {
      return false;
    }
  }

  function recordAudioChunk() {
    const s = stream.current;
    const sid = sessionIdRef.current;
    if (!s || !sid) return;
    const r = new MediaRecorder(s);
    const parts: Blob[] = [];
    const started = offset.current;
    r.ondataavailable = (e) => e.data.size && parts.push(e.data);
    r.onstop = () => {
      const blob = new Blob(parts, { type: r.mimeType || "audio/webm" });
      offset.current = started + CHUNK_SECONDS;
      if (blob.size > 0) {
        const ext = (r.mimeType || "audio/webm").includes("mp4") ? "m4a" : r.mimeType.includes("ogg") ? "ogg" : "webm";
        const p = api
          .sendLiveChunk(sid, blob, `chunk-${started}.${ext}`, started, speechLang)
          .then(() => setSent((n) => n + 1))
          .catch((e: Error) => setError(e.message));
        pending.current.push(p);
      }
      if (!stopping.current) recordAudioChunk();
    };
    r.start();
    rec.current = r;
    cut.current = setTimeout(() => r.state === "recording" && r.stop(), CHUNK_SECONDS * 1000);
  }

  async function start() {
    if (disabled || state === "starting" || state === "listening" || state === "finishing") return;
    if (state === "done" && onStartSession) {
      sessionIdRef.current = null;
    }
    setError("");
    setInterim("");
    setLastSentText("");
    setSent(0);
    setSeconds(0);
    offset.current = 0;
    pending.current = [];
    textBuffer.current = [];

    const hasBrowserSpeech = Boolean(getSpeechRecCtor());
    if (!speechReady && !hasBrowserSpeech) {
      setError(
        "Live browser speech recognition isn't available in this browser and server STT isn't configured. Try Chrome/Edge, or paste a transcript.",
      );
      return;
    }

    setState("starting");
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError("The microphone is blocked. Allow microphone access in your browser, then try again.");
      setState("idle");
      return;
    }

    try {
      if (!sessionIdRef.current && onStartSession) {
        sessionIdRef.current = await onStartSession();
      }
    } catch (e) {
      stream.current?.getTracks().forEach((t) => t.stop());
      setError((e as Error).message);
      setState("idle");
      return;
    }

    stopping.current = false;
    startedAt.current = Date.now();
    lastSegmentAt.current = Date.now();
    latestInterimRef.current = "";
    setState("listening");
    clock.current = setInterval(() => setSeconds((n) => n + 1), 1000);
    startMeter(stream.current);

    // Prefer complete spoken phrases from browser SpeechRecognition when available; use Whisper chunks as fallback.
    if (hasBrowserSpeech) {
      speechModeRef.current = "browser";
      const startedSr = startSpeechCaptions(true);
      if (startedSr) {
        continuousFlushTimer.current = setInterval(() => {
          if (stopping.current || speechModeRef.current !== "browser") return;
          if (textBuffer.current.length > 0) {
            flushTextBuffer(true);
            return;
          }
          if (
            Date.now() - lastSegmentAt.current >= CONTINUOUS_FLUSH_MS &&
            latestInterimRef.current.trim().length >= 20
          ) {
            lastSegmentAt.current = Date.now();
            try {
              speechRec.current?.stop();
            } catch {
              // ignore; onend restarts listening
            }
          }
        }, 2000);
      } else if (speechReady) {
        speechModeRef.current = "chunk";
        recordAudioChunk();
      }
    } else {
      speechModeRef.current = "chunk";
      recordAudioChunk();
    }
  }

  async function stop() {
    stopping.current = true;
    setState("finishing");
    if (cut.current) clearTimeout(cut.current);
    if (clock.current) clearInterval(clock.current);
    if (textFlushTimer.current) clearTimeout(textFlushTimer.current);
    if (continuousFlushTimer.current) clearInterval(continuousFlushTimer.current);

    try {
      speechRec.current?.stop();
    } catch {
      // ignore
    }
    speechRec.current = null;
    if (speechModeRef.current === "browser") {
      if (interim.trim()) textBuffer.current.push(interim.trim());
      flushTextBuffer(true);
    }
    setInterim("");

    const r = rec.current;
    if (r && r.state === "recording") {
      await new Promise<void>((resolve) => {
        r.addEventListener("stop", () => resolve(), { once: true });
        r.stop();
      });
    }
    stream.current?.getTracks().forEach((t) => t.stop());
    cleanupAudioGraph();
    setLevels(Array(BAR_COUNT).fill(0.12));

    await Promise.allSettled(pending.current);
    const sid = sessionIdRef.current;
    try {
      if (sid && pending.current.length) await api.finishLive(sid);
      setState("done");
      if (sid) onDone?.(sid);
    } catch (e) {
      setError((e as Error).message);
      setState("done");
    }
  }

  function reset() {
    sessionIdRef.current = id ?? null;
    setState("idle");
    setSeconds(0);
    setSent(0);
    setInterim("");
    setLastSentText("");
    setError("");
  }

  const listening = state === "listening";
  const finishing = state === "finishing";

  if (state === "done" && !compact) {
    return error ? (
      <p className="mb-5 rounded-r-lg border-l-2 border-bad bg-bad-tint/50 py-2 pl-4 pr-3 text-sm text-bad">{error}</p>
    ) : null;
  }

  return (
    <section
      className={`no-print rounded-xl border border-line-strong bg-paper/75 ${compact ? "px-5 py-5" : "mb-6 bg-sheet px-5 py-4"}`}
      aria-live="polite"
    >
      <div className="flex flex-wrap items-center gap-4">
        <div className="relative shrink-0">
          {listening && <span className="absolute -inset-1.5 rounded-full bg-bad/25 animate-ping" aria-hidden />}
          <button
            type="button"
            onClick={listening ? stop : start}
            disabled={disabled || finishing || state === "starting"}
            className={`relative size-14 shrink-0 rounded-full grid place-items-center transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed ${
              listening
                ? "bg-bad shadow-md scale-105"
                : "bg-sheet ring-1 ring-line-strong hover:ring-bad hover:scale-105"
            }`}
            aria-label={listening ? "Stop live checking" : "Start live recording"}
          >
            <span className={listening ? "size-4 rounded-[3px] bg-sheet" : "size-4 rounded-full bg-bad"} />
          </button>
        </div>

        <div className="min-w-0 flex-1 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-medium num text-ink">
              {state === "idle" && "Start live recording & real-time fact checking"}
              {state === "starting" && "Opening microphone…"}
              {listening && `Listening live · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}
              {finishing && "Finishing live check…"}
              {state === "done" && "Live check complete"}
            </p>
            {listening && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-frost px-2.5 py-0.5 text-[11px] font-medium text-forest">
                <span className="size-1.5 rounded-full bg-teal" />
                Live checking active
              </span>
            )}
            <label className="ml-auto inline-flex items-center gap-1.5 text-xs text-soft">
              <span className="sr-only">Speech recognition language</span>
              <select
                aria-label="Speech language"
                value={speechLang}
                disabled={listening || finishing || state === "starting"}
                onChange={(e) => {
                  const next = e.target.value;
                  setSpeechLang(next);
                  try {
                    window.localStorage.setItem(SPEECH_LANG_STORAGE_KEY, next);
                  } catch {
                    // ignore storage errors
                  }
                }}
                className="arctic-input rounded-lg px-2 py-1 text-xs font-medium text-ink outline-none disabled:opacity-55 cursor-pointer"
                title="Language spoken into the microphone (claims auto-normalize to English for checking)"
              >
                {SPEECH_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="mt-0.5 text-soft">
            {state === "idle" &&
              (getSpeechRecCtor()
                ? "Speak naturally — phrases flush automatically every few seconds and factual claims verify live below."
                : speechReady
                  ? `Speak naturally — every ${CHUNK_SECONDS}s is transcribed and its factual claims are checked live.`
                  : "Speak naturally — phrases flush every ~8s and factual claims verify live below.")}
            {listening && `${sent} ${sent === 1 ? "segment" : "segments"} sent · Claims verify below as you keep talking.`}
            {finishing && "Checking the final spoken claims…"}
            {state === "done" && "All captured claims are checked below. Click the mic anytime to start another live check."}
          </p>
        </div>

        {listening && (
          <div className="flex items-end gap-1 h-8 px-1" aria-hidden="true">
            {levels.map((lv, i) => (
              <span
                key={i}
                className="w-1 rounded-full bg-teal/80 transition-[height] duration-75"
                style={{ height: `${Math.round(lv * 28)}px` }}
              />
            ))}
          </div>
        )}
      </div>

      {(listening || interim || lastSentText) && (interim || lastSentText) && (
        <div className="mt-3.5 rounded-lg border border-line bg-sheet/85 px-3.5 py-2.5 text-xs leading-relaxed text-soft">
          <span className="mr-2 font-semibold uppercase tracking-wider text-teal">Live words:</span>
          <span className="font-serif text-[14px] text-ink">
            {interim || lastSentText}
          </span>
        </div>
      )}

      {error && <p className="mt-2.5 text-sm text-bad">{error}</p>}
    </section>
  );
}
