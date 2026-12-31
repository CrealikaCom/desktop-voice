// Silero (Russian) and Kokoro (English, faster-kokoro) on the backend, through onnxruntime-node: the same model
// sets and the same text preparation as in the page, so the two paths sound the same.
//
// Silero: the set ships the silero-tts-js libraries (classic scripts that use a global `ort` and define
// globals); they are evaluated once in this process with onnxruntime-node as `ort`.
// Kokoro: phonemes come from the misaki port in public/engines/misaki, read from the set's g2p/ folder.
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createEnglishG2P } from '../public/engines/misaki/index.js';
import { NO_SPINNING } from './runtime.js';

export const SAMPLE_RATE = 24000;
const SILERO_MODELS = ['predictor', 'acoustic', 'vocoder', 'bert'];
const KOKORO_MAX_TOKENS = 510;

let sileroLibs = null;

// The session options for a list of execution providers, e.g. ['webgpu', 'cpu'].
const sessionOptions = (providers) => ({ executionProviders: providers, graphOptimizationLevel: 'all' });

async function loadSileroLibs(ort, dir) {
  if (sileroLibs) return sileroLibs;
  globalThis.ort = ort;
  for (const name of ['numbers', 'text', 'stress', 'tts']) {
    const code = await fs.readFile(path.join(dir, 'src', `${name}.js`), 'utf8');
    vm.runInThisContext(code, { filename: `silero-${name}.js` });
  }
  sileroLibs = { SileroText: globalThis.SileroText, SileroStressLib: globalThis.SileroStressLib, SileroTTSLib: globalThis.SileroTTSLib };
  return sileroLibs;
}

// dir: the Silero set. Returns { prepare, homographs, synthesize, voices }.
export async function createSilero({ ort, dir, providers = ['cpu'] }) {
  const { SileroText, SileroStressLib, SileroTTSLib } = await loadSileroLibs(ort, dir);
  const sessions = {};
  for (const m of SILERO_MODELS) {
    // The stress BERT is small and runs on the CPU; the speech graphs use the given providers.
    sessions[m] = await ort.InferenceSession.create(path.join(dir, 'models', `${m}.onnx`), { ...sessionOptions(m === 'bert' ? ['cpu'] : providers), extra: NO_SPINNING });
  }
  const json = async (rel) => JSON.parse(await fs.readFile(path.join(dir, rel), 'utf8'));
  const stressMeta = await json('models/stress.json');
  const stressBin = await fs.readFile(path.join(dir, 'models', 'stress.bin'));
  const weights = SileroStressLib.readWeights(stressMeta, stressBin.buffer.slice(stressBin.byteOffset, stressBin.byteOffset + stressBin.length));
  const stresser = new SileroStressLib.SileroStress(stressMeta, weights, sessions.bert);
  const tts = new SileroTTSLib.SileroTTS(await json('models/tts-meta.json'), sessions);
  return createSileroApi({ SileroText, SileroStressLib, stresser, tts, voices: await json('voices.json') });
}

// Shared by the backend and tests: what the page's worker does, as functions.
export function createSileroApi({ SileroText, SileroStressLib, stresser, tts, voices }) {
  return {
    voices,
    // Normalization, then stress on every word (and on meaningful one-syllable words), keeping stress
    // marks from the source; text with less than 60% Cyrillic gets no stress.
    async prepare(text) {
      const normalized = SileroText.normalizeForSilero(text);
      if (SileroText.cyrillicRatio(normalized) < 0.6) return normalized;
      const options = { singleVowel: true, skipSingle: SileroStressLib.UNSTRESSED_WORDS };
      return SileroText.keepSourceStress(normalized, await stresser.stress(normalized, options));
    },
    // For other models: stress only on homographs and on the words marked in the text, as U+0301 after the
    // stressed vowel. Numbers are written out first, as for Silero.
    async homographs(text) {
      const normalized = SileroText.normalizeForSilero(text);
      if (SileroText.cyrillicRatio(normalized) < 0.6) return text;
      const out = [];
      for (const line of normalized.split('\n')) {
        // After normalization "+" stands only before a stressed vowel.
        const marked = line.trim() ? SileroText.keepSourceStress(line, await stresser.homosolver.call(line.replaceAll('+', ''))) : line;
        out.push(marked.replace(/\+(\p{L})/gu, '$1́'));
      }
      return out.join('\n');
    },
    async synthesize(text, voice, { speed = 1 } = {}) {
      if (!/[\u0430-\u044f\u0451]/i.test(text)) return new Float32Array(0);
      return Float32Array.from(await tts.synthesize(text, voice, { speed }));
    },
  };
}

// dir: the Kokoro set; model: the file inside models/ (model_q8.onnx, or a full-precision model).
export async function createKokoro({ ort, dir, model = 'model_q8.onnx', providers = ['cpu'] }) {
  const session = await ort.InferenceSession.create(path.join(dir, 'models', model), sessionOptions(providers));
  const vocab = JSON.parse(await fs.readFile(path.join(dir, 'models', 'tokenizer.json'), 'utf8')).model.vocab;
  const g2p = createEnglishG2P({
    json: async (name) => JSON.parse(await fs.readFile(path.join(dir, 'g2p', name), 'utf8')),
    binary: async (name) => {
      const b = await fs.readFile(path.join(dir, 'g2p', name));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    },
  });
  const voices = new Map();
  async function style(name) {
    if (!/^[ab][fm]_[a-z]+$/.test(name)) throw new Error(`unknown voice ${name}`);
    if (!voices.has(name)) {
      const b = await fs.readFile(path.join(dir, 'voices', `${name}.bin`));
      voices.set(name, new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)));
    }
    return voices.get(name);
  }
  return {
    // Text -> phonemes of the voice's accent (a* American, b* British).
    async prepare(text, voice) {
      return (await g2p(voice[0] === 'b' ? 'gb' : 'us'))(text);
    },
    async synthesize(phonemes, voice, { speed = 1 } = {}) {
      const ids = [...phonemes].map((c) => vocab[c]).filter((x) => x !== undefined).slice(0, KOKORO_MAX_TOKENS);
      if (!ids.length) return new Float32Array(0);
      const s = await style(voice);
      const n = Math.min(ids.length, 509);
      const out = await session.run({
        input_ids: new ort.Tensor('int64', BigInt64Array.from([0, ...ids, 0].map(BigInt)), [1, ids.length + 2]),
        style: new ort.Tensor('float32', s.slice(n * 256, n * 256 + 256), [1, 256]),
        speed: new ort.Tensor('float32', new Float32Array([speed]), [1]),
      });
      return Float32Array.from(out.waveform.data);
    },
  };
}
