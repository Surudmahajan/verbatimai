/**
 * Optional speech-to-text over any OpenAI-compatible /audio/transcriptions endpoint (Whisper-style).
 * OpenRouter and NVIDIA NIM don't offer one, so audio features stay off unless STT_* is set.
 */
import type { SpeechClient, TranscriptPiece } from "./base";
import { requestWithRetry } from "./http";

export class SpeechNotConfigured extends Error {
  override name = "SpeechNotConfigured";
}

function mimeFor(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mp3") || lower.endsWith(".mpeg") || lower.endsWith(".mpga")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".flac")) return "audio/flac";
  return "audio/webm";
}

export class WhisperClient implements SpeechClient {
  private baseUrl: string;
  constructor(baseUrl: string, private apiKey: string, readonly model: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async transcribe(filename: string, data: Uint8Array, opts?: { language?: string }): Promise<TranscriptPiece[]> {
    const form = new FormData();
    form.append("file", new Blob([data as BlobPart], { type: mimeFor(filename) }), filename);
    form.append("model", this.model);
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    if (opts?.language) {
      const langCode = opts.language.split("-")[0]?.trim().toLowerCase();
      if (langCode && /^[a-z]{2,3}$/.test(langCode)) {
        form.append("language", langCode);
      }
    }
    const resp = await requestWithRetry(`${this.baseUrl}/audio/transcriptions`, {
      method: "POST", headers: { Authorization: `Bearer ${this.apiKey}` }, body: form,
    }, { service: "Speech-to-text", timeoutMs: 120_000 });
    const body = (await resp.json()) as { segments?: { start?: number; end?: number; text?: string }[]; text?: string; duration?: number };
    let pieces: TranscriptPiece[] = (body.segments ?? []).map((s) => ({
      start: Number(s.start ?? 0), end: Number(s.end ?? 0), text: (s.text ?? "").trim(),
    }));
    if (!pieces.length && body.text) pieces = [{ start: 0, end: Number(body.duration ?? 0), text: body.text.trim() }];
    return pieces.filter((p) => p.text);
  }
}

export class NoSpeech implements SpeechClient {
  async transcribe(): Promise<TranscriptPiece[]> {
    throw new SpeechNotConfigured("speech-to-text is not set up: add STT_BASE_URL, STT_API_KEY and STT_MODEL to .env");
  }
}
