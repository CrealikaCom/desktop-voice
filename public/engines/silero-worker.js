// Web Worker of Silero (Russian speech in the page): ONNX Runtime Web on WASM, normalization (numbers,
// Latin letters), stress with Silero Stress (and its homograph BERT) and Silero v5_cis_base synthesis.
// The libraries are the silero-tts-js scripts of the model set, which the backend serves under
// /models/silero/. Messages: {id, type: load|prepare|synthesize, ...} -> {id, ok, result|error};
// loading progress: {type: 'progress', share}.
'use strict';

const SAMPLE_RATE = 24000;
const MODELS = ['predictor', 'acoustic', 'vocoder', 'bert'];
let tts = null;
let stresser = null;
let loading = null;
let scriptsLoaded = false; // importScripts once: a second time would redeclare the libraries' globals

// All model files at once, with progress by bytes over all of them.
async function fetchAll(urls) {
  const responses = await Promise.all(urls.map(async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
    return res;
  }));
  const total = responses.reduce((n, r) => n + (Number(r.headers.get('content-length')) || 0), 0) || 1;
  let loaded = 0;
  const buffers = await Promise.all(responses.map(async (res) => {
    const reader = res.body.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      postMessage({ type: 'progress', share: Math.min(1, loaded / total) });
    }
    return new Blob(chunks).arrayBuffer();
  }));
  return Object.fromEntries(urls.map((u, i) => [u, buffers[i]]));
}

async function load({ base, threads }) {
  const started = performance.now();
  if (!scriptsLoaded) {
    importScripts(`${base}vendor/ort.wasm.min.js`, `${base}src/numbers.js`, `${base}src/text.js`, `${base}src/stress.js`, `${base}src/tts.js`);
    scriptsLoaded = true;
  }
  ort.env.wasm.wasmPaths = `${base}vendor/`;
  // Several WASM threads only with cross-origin isolation (the page has it), else one.
  ort.env.wasm.numThreads = threads ?? (self.crossOriginIsolated ? Math.min(navigator.hardwareConcurrency || 4, 8) : 1);
  const urls = [...MODELS.map((m) => `${base}models/${m}.onnx`), `${base}models/stress.json`, `${base}models/stress.bin`, `${base}models/tts-meta.json`];
  const files = await fetchAll(urls);
  const downloaded = performance.now();
  const options = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const sessions = {};
  for (const m of MODELS) sessions[m] = await ort.InferenceSession.create(files[`${base}models/${m}.onnx`], options);
  const json = (url) => JSON.parse(new TextDecoder().decode(files[url]));
  const stressMeta = json(`${base}models/stress.json`);
  stresser = new SileroStressLib.SileroStress(stressMeta, SileroStressLib.readWeights(stressMeta, files[`${base}models/stress.bin`]), sessions.bert);
  tts = new SileroTTSLib.SileroTTS(json(`${base}models/tts-meta.json`), sessions);
  return { threads: ort.env.wasm.numThreads, loadMs: Math.round(downloaded - started), initMs: Math.round(performance.now() - downloaded) };
}

// As silero-tts-js does for the CIS voices: normalization, then stress, also on meaningful one-syllable
// words; stress marks of the source are kept. Text with less than 60% Cyrillic gets no stress.
async function prepare({ text }) {
  const normalized = SileroText.normalizeForSilero(text);
  if (SileroText.cyrillicRatio(normalized) < 0.6) return normalized;
  const options = { singleVowel: true, skipSingle: SileroStressLib.UNSTRESSED_WORDS };
  return SileroText.keepSourceStress(normalized, await stresser.stress(normalized, options));
}

async function synthesize({ text, voice, speed }) {
  // Nothing to read without Russian letters (signs, an empty string after normalization).
  if (!/[\u0430-\u044f\u0451]/i.test(text)) return new Float32Array(0);
  return Float32Array.from(await tts.synthesize(text, voice, { speed: speed ?? 1 }));
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    let result;
    if (type === 'load') {
      loading ??= load(data).catch((err) => {
        loading = null;
        throw err;
      });
      result = await loading;
    } else if (type === 'prepare') result = await prepare(data);
    else if (type === 'synthesize') {
      const samples = await synthesize(data);
      postMessage({ id, ok: true, result: { rate: SAMPLE_RATE, samples } }, [samples.buffer]);
      return;
    } else throw new Error(`unknown message ${type}`);
    postMessage({ id, ok: true, result });
  } catch (err) {
    postMessage({ id, ok: false, error: String(err?.message ?? err) });
  }
};
