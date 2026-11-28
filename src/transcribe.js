// Transcription through the shared whisper.cpp engine: one engine instance per model file. The page
// decodes any audio file itself and sends 16 kHz mono WAV, which whisper-server reads without ffmpeg.
import { decodeWav } from '../public/audio/wav.js';

// An engine path under the engine address, which may itself have a path.
const endpoint = (base, rel) => new URL(rel, base.endsWith('/') ? base : `${base}/`);

export class TranscribeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const LANGUAGES = ['auto', 'en', 'ru', 'de', 'fr', 'es', 'it', 'pt', 'uk', 'pl', 'zh', 'ja', 'ko'];
export const MAX_BYTES = 512 << 20;

/** acquire(modelFile) -> { url, apiKey }; modelFile is a file inside models/whisper. */
export function createTranscriber({ acquire, fetch = globalThis.fetch }) {
  let busy = false;
  return {
    busy: () => busy,

    /** WAV bytes -> { text, language, duration, segments: [{start, end, text}] }. */
    async transcribe(modelFile, bytes, { language = 'auto' } = {}) {
      if (!LANGUAGES.includes(language)) throw new TranscribeError(400, 'bad_language', `unknown language ${language}`);
      let wav;
      try {
        wav = decodeWav(bytes);
      } catch (err) {
        throw new TranscribeError(400, 'bad_audio', String(err.message ?? err));
      }
      if (wav.rate !== 16000) throw new TranscribeError(400, 'bad_audio', 'expected 16 kHz audio');
      if (busy) throw new TranscribeError(409, 'busy', 'Another recording is being transcribed');
      busy = true;
      try {
        const e = await acquire(modelFile);
        const form = new FormData();
        form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'audio.wav');
        form.append('response_format', 'verbose_json');
        form.append('temperature', '0');
        form.append('language', language);
        const res = await fetch(endpoint(e.url, 'inference'), {
          method: 'POST',
          headers: { authorization: `Bearer ${e.apiKey}` },
          body: form,
          signal: AbortSignal.timeout(60 * 60000),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.error) throw new TranscribeError(502, 'engine', `whisper.cpp: ${body.error ?? `HTTP ${res.status}`}`);
        const segments = (body.segments ?? []).map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text ?? '').trim() }));
        return {
          text: String(body.text ?? segments.map((s) => s.text).join(' ')).trim(),
          language: body.language ?? (language === 'auto' ? null : language),
          duration: wav.samples.length / wav.rate,
          segments,
        };
      } finally {
        busy = false;
      }
    },
  };
}

/** Segments -> SubRip subtitles. */
export function toSrt(segments) {
  const time = (t) => {
    const ms = Math.round(t * 1000);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  return segments.map((s, i) => `${i + 1}\n${time(s.start)} --> ${time(s.end)}\n${s.text}\n`).join('\n');
}
