// Web Worker of Kokoro (English speech in the page): faster-kokoro, that is Kokoro-82M v1.0 with its
// decoder replaced by a distilled mel head and the Vocos vocoder, 8-bit, on ONNX Runtime Web (WASM, up to
// 8 threads with cross-origin isolation). Phonemes are made here too, by the misaki port (misaki/index.js).
// Tokens are characters of the model's vocabulary, the style is the voice vector row for the token count,
// the output is 24 kHz. Files come from /models/kokoro/.
// Messages: {id, type: load|prepare|synthesize, ...} -> {id, ok, result|error}; progress {type: 'progress', share}.
import { createEnglishG2P } from './misaki/index.js';

const SAMPLE_RATE = 24000;
const MAX_TOKENS = 510;
let ort = null;
let session = null;
let vocab = null;
let base = null;
let loading = null;
let g2p = null;
const voices = new Map();

// The body is read straight into one buffer (sized by Content-Length), with progress.
async function fetchBytes(url, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  let buffer = new Uint8Array(total || 1 << 20);
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > buffer.length) {
      const grown = new Uint8Array(Math.max(buffer.length * 2, loaded + value.length));
      grown.set(buffer.subarray(0, loaded));
      buffer = grown;
    }
    buffer.set(value, loaded);
    loaded += value.length;
    onBytes?.(loaded, total);
  }
  return loaded === buffer.length ? buffer.buffer : buffer.slice(0, loaded).buffer;
}

async function voice(name) {
  if (!/^[ab][fm]_[a-z]+$/.test(name)) throw new Error(`unknown voice ${name}`);
  if (!voices.has(name)) voices.set(name, new Float32Array(await fetchBytes(`${base}voices/${name}.bin`)));
  return voices.get(name);
}

const accentOf = (name) => (name[0] === 'b' ? 'gb' : 'us');

async function load({ base: b, threads }) {
  const started = performance.now();
  base = b;
  g2p = createEnglishG2P({
    json: async (name) => JSON.parse(new TextDecoder().decode(await fetchBytes(`${base}g2p/${name}`))),
    binary: (name) => fetchBytes(`${base}g2p/${name}`),
  });
  // The American accent loads with the model (default voices a*), the British one with the first b* voice.
  const english = g2p('us');
  english.catch(() => {}); // the await below reports it, after the model
  ort = await import(`${base}vendor/ort.webgpu.min.mjs`);
  ort.env.wasm.wasmPaths = `${base}vendor/`;
  ort.env.wasm.numThreads = threads ?? (self.crossOriginIsolated ? Math.min(navigator.hardwareConcurrency || 4, 8) : 1);
  vocab = JSON.parse(new TextDecoder().decode(await fetchBytes(`${base}models/tokenizer.json`))).model.vocab;
  let model = new Uint8Array(await fetchBytes(`${base}models/model_q8.onnx`, (loaded, total) => {
    postMessage({ type: 'progress', share: total ? Math.min(1, loaded / total) : 0 });
  }));
  const downloaded = performance.now();
  // WASM only: the 8-bit model computes wrong values on WebGPU.
  session = await ort.InferenceSession.create(model, { graphOptimizationLevel: 'all', executionProviders: ['wasm'] });
  model = null; // the session keeps its own copy of the weights
  await english;
  return { threads: ort.env.wasm.numThreads, loadMs: Math.round(downloaded - started), initMs: Math.round(performance.now() - downloaded) };
}

async function synthesize({ phonemes, voice: name, speed }) {
  const ids = [...phonemes].map((c) => vocab[c]).filter((x) => x !== undefined).slice(0, MAX_TOKENS);
  if (!ids.length) return new Float32Array(0);
  const style = await voice(name);
  const n = Math.min(ids.length, 509);
  const out = await session.run({
    input_ids: new ort.Tensor('int64', BigInt64Array.from([0, ...ids, 0].map(BigInt)), [1, ids.length + 2]),
    style: new ort.Tensor('float32', style.slice(n * 256, n * 256 + 256), [1, 256]),
    speed: new ort.Tensor('float32', new Float32Array([speed ?? 1]), [1]),
  });
  return Float32Array.from(out.waveform.data);
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'load') {
      loading ??= load(data).catch((err) => {
        loading = null;
        throw err;
      });
      postMessage({ id, ok: true, result: await loading });
    } else if (type === 'prepare') {
      if (!g2p) throw new Error('not loaded');
      postMessage({ id, ok: true, result: (await g2p(accentOf(data.voice)))(data.text) });
    } else if (type === 'synthesize') {
      const samples = await synthesize({ phonemes: data.text, voice: data.voice, speed: data.speed });
      postMessage({ id, ok: true, result: { rate: SAMPLE_RATE, samples } }, [samples.buffer]);
    } else throw new Error(`unknown message ${type}`);
  } catch (err) {
    postMessage({ id, ok: false, error: String(err?.message ?? err) });
  }
};
