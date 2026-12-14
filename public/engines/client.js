// Synthesis in the page, for Silero and Kokoro on a computer without a real graphics card: the model
// runs in a Web Worker, each sentence is sent to the backend as a WAV, and the backend joins them.
import { encodeWav } from '../audio/wav.js';

// A worker with request/response messages and progress events.
function rpc(url, options) {
  const worker = new Worker(url, options);
  const pending = new Map();
  let seq = 0;
  let onProgress = null;
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') return onProgress?.(data.share);
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.ok) p.resolve(data.result);
    else p.reject(new Error(data.error));
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'the synthesis worker failed'));
    pending.clear();
  };
  return {
    call(message, transfer = []) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...message, id }, transfer);
      });
    },
    progress(fn) {
      onProgress = fn;
    },
    terminate() {
      worker.terminate();
    },
  };
}

const WORKERS = {
  silero: () => rpc('/engines/silero-worker.js'),
  kokoro: () => rpc('/engines/kokoro-worker.js', { type: 'module' }),
};
const engines = new Map();
let dsp = null;

/** The engine of a model in the page: { load(onProgress), prepare(text, voice), synthesize(prepared, voice, speed) }. */
export function pageEngine(model) {
  if (!WORKERS[model]) throw new Error(`${model} does not run in the page`);
  if (!engines.has(model)) {
    const w = WORKERS[model]();
    let loaded = null;
    engines.set(model, {
      load(onProgress) {
        w.progress(onProgress);
        loaded ??= w.call({ type: 'load', base: `/models/${model}/` }).catch((err) => {
          loaded = null;
          throw err;
        });
        return loaded;
      },
      prepare: (text, voice) => w.call({ type: 'prepare', text, voice }),
      synthesize: (text, voice, speed) => w.call({ type: 'synthesize', text, voice, speed }),
    });
  }
  return engines.get(model);
}

// Pitch (and speed for models without their own) off the page's thread.
async function adjust(samples, rate, settings) {
  if (!settings.pitch && settings.nativeSpeed) return samples;
  dsp ??= rpc('/engines/dsp-worker.js', { type: 'module' });
  return dsp.call({ samples, rate, settings }, [samples.buffer]);
}

/**
 * Synthesizes the missing sentences of a generation in the page and uploads them.
 * onEvent({ stage: 'loading'|'sentence', share?, done?, total? }); signal stops it between sentences.
 */
export async function runInPage(g, { onEvent, signal }) {
  const engine = pageEngine(g.model);
  onEvent?.({ stage: 'loading', share: 0 });
  await engine.load((share) => onEvent?.({ stage: 'loading', share }));
  let done = g.sentences.filter((s) => s.done).length;
  for (let i = 0; i < g.sentences.length; i++) {
    if (signal?.aborted) return false;
    if (g.sentences[i].done) continue;
    const prepared = await engine.prepare(g.sentences[i].text, g.voice);
    const { rate, samples } = await engine.synthesize(prepared, g.voice, g.speed);
    const out = await adjust(samples, rate, { speed: g.speed, pitch: g.pitch, nativeSpeed: true });
    if (signal?.aborted) return false;
    const url = `/api/generations/${g.id}/sentences/${i}?prepared=${encodeURIComponent(prepared.slice(0, 1500))}`;
    const res = await fetch(url, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: encodeWav(out, rate) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? `HTTP ${res.status}`);
    g.sentences[i].done = true;
    onEvent?.({ stage: 'sentence', done: ++done, total: g.sentences.length });
  }
  const res = await fetch(`/api/generations/${g.id}/finish`, { method: 'POST' });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? `HTTP ${res.status}`);
  return true;
}

/** Any audio file -> mono samples at a rate, decoded by the browser; longer than maxSeconds is refused. */
export async function decodeMono(file, rate, maxSeconds = Infinity) {
  const ctx = new AudioContext();
  try {
    const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
    if (decoded.duration > maxSeconds) throw new Error(`The recording is longer than ${maxSeconds / 60} minutes`);
    const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * rate), rate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    return (await offline.startRendering()).getChannelData(0);
  } finally {
    ctx.close();
  }
}

/** Any audio file -> 16 kHz mono WAV bytes (for transcription). */
export async function toWav16k(file) {
  const samples = await decodeMono(file, 16000);
  return { bytes: encodeWav(samples, 16000), duration: samples.length / 16000 };
}
