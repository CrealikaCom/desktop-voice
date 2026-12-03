// Qwen3-TTS and Higgs Audio v3 through the shared audio.cpp engine (audiocpp_server): one engine
// instance per model file, OpenAI-style POST /v1/audio/speech, a WAV back for each sentence.
//
// The engine address and key stay on the backend. CREALIKA_VOICE_AUDIO_URL points to an audiocpp_server
// started by hand instead of the shared engine (development only: such a server has no key).
import { decodeWav } from '../public/audio/wav.js';

// An engine path under the engine address, which may itself have a path.
const endpoint = (base, rel) => new URL(rel, base.endsWith('/') ? base : `${base}/`);

export class AudioEngineError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Languages of Qwen3-TTS (codes its language option takes).
export const QWEN_LANGUAGES = ['ru', 'en', 'zh', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'pt'];

/**
 * acquire(model): { url, apiKey } of the engine instance for a model file (path inside models/audio).
 */
export function createAudioEngine({ acquire, fetch = globalThis.fetch, env = process.env }) {
  const instances = new Map();

  async function connect(modelFile) {
    if (!instances.has(modelFile)) {
      const pending = (async () => {
        const e = env.CREALIKA_VOICE_AUDIO_URL ? { url: env.CREALIKA_VOICE_AUDIO_URL, apiKey: null } : await acquire(modelFile);
        const headers = e.apiKey ? { authorization: `Bearer ${e.apiKey}` } : {};
        // The id the server gives the loaded model.
        const res = await fetch(endpoint(e.url, 'v1/models'), { headers, signal: AbortSignal.timeout(30000) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new AudioEngineError('engine', `audio.cpp: /v1/models HTTP ${res.status}`);
        const id = body.data?.[0]?.id ?? body.models?.[0]?.id;
        if (!id) throw new AudioEngineError('engine', 'audio.cpp: no model is loaded');
        return { url: e.url, headers, id };
      })();
      instances.set(modelFile, pending);
      pending.catch(() => instances.delete(modelFile));
    }
    return instances.get(modelFile);
  }

  return {
    /**
     * One sentence -> { rate, samples }. request: the model-specific fields (voice, language,
     * voice_ref, reference_text, seed, options).
     */
    async speech(modelFile, input, request = {}, { signal } = {}) {
      const e = await connect(modelFile);
      const res = await fetch(endpoint(e.url, 'v1/audio/speech'), {
        method: 'POST',
        headers: { ...e.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model: e.id, input, response_format: 'wav', ...request }),
        // A request can wait for the one before it (the server runs them one at a time).
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15 * 60000)]) : AbortSignal.timeout(15 * 60000),
      });
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!res.ok) {
        let message = `HTTP ${res.status}`;
        try {
          message = JSON.parse(new TextDecoder().decode(bytes)).error?.message ?? message;
        } catch {
          // not JSON
        }
        // The engine may have been restarted: connect again next time.
        if (res.status === 401 || res.status >= 502) instances.delete(modelFile);
        throw new AudioEngineError('synthesis', `audio.cpp: ${message}`);
      }
      return decodeWav(bytes);
    },

    // Forgets the engine of a model file (after it was released).
    forget(modelFile) {
      instances.delete(modelFile);
    },
  };
}
