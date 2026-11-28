// Speech models on the backend: one interface for the four of them.
//
//   const engine = await synth.engine(modelId);
//   const prepared = await engine.prepare(text, voice);        // what the model reads
//   const { rate, samples } = await engine.synthesize(prepared, voice, { speed }, { signal });
//
// Silero and Kokoro run on onnxruntime-node (graphics card first, then the processor); Qwen3-TTS and
// Higgs Audio v3 on the shared audio.cpp engine. Speed is native for Silero and Kokoro (engine.nativeSpeed);
// pitch, and speed for the others, are applied afterwards (public/audio/dsp.js).
import fs from 'node:fs/promises';
import path from 'node:path';
import { cyrillicRatio } from '../public/text/sentences.js';
import { QWEN_LANGUAGES } from './audiocpp.js';
import { createKokoro, createSilero, SAMPLE_RATE } from './onnx-engines.js';
import { gpuProviders } from './runtime.js';

export class SynthError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Higgs: a fixed seed keeps the delivery steady from sentence to sentence.
const HIGGS_SEED = 42;
const QWEN_SEED = 42;

/** Higgs voices: <dir>/<id>.wav with <id>.json { name, gender, language, text } next to it. */
export async function higgsVoices(dir) {
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json')).sort();
  const voices = [];
  for (const n of names) {
    const id = n.slice(0, -5);
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) continue;
    const meta = JSON.parse(await fs.readFile(path.join(dir, n), 'utf8'));
    voices.push({ id, name: meta.name ?? id, gender: meta.gender ?? null, language: meta.language ?? null, text: meta.text, file: path.join(dir, `${id}.wav`) });
  }
  return voices;
}

/**
 * catalog: models.json; models: the models store; runtime: onnxruntime-node loader; audio: audio.cpp
 * client; prefersGpu(): whether to put Silero and Kokoro on the graphics card; higgsDir: Higgs voices.
 */
export function createSynth({ catalog, models, runtime, audio, prefersGpu, higgsDir }) {
  const byId = new Map(catalog.models.map((m) => [m.id, m]));
  const cache = new Map();
  let ort = null;

  async function providers(gpu) {
    ort ??= await runtime.load();
    return gpu ? [...gpuProviders(ort), 'cpu'] : ['cpu'];
  }

  function model(id) {
    const m = byId.get(id);
    if (!m || m.kind !== 'tts') throw new SynthError('unknown_model', `unknown speech model ${id}`);
    return m;
  }

  async function needReady(id) {
    if (!(await models.ready(id))) throw new SynthError('not_ready', `${model(id).name} is not downloaded yet`);
  }

  // Silero is also the stress tool of the other models (homographs), so it is shared.
  async function silero(gpu) {
    const key = `silero:${gpu}`;
    if (!cache.has(key)) {
      await needReady('silero');
      const p = createSilero({ ort: (ort ??= await runtime.load()), dir: models.dirOf('silero'), providers: await providers(gpu) });
      cache.set(key, p);
      p.catch(() => cache.delete(key));
    }
    return cache.get(key);
  }

  // Kokoro on the backend runs on the processor: ONNX Runtime's WebGPU provider computes this model
  // wrongly (in both precisions), while native CPU threads are fast enough. With the backend path
  // (a real graphics card) it uses the full-precision model when it is downloaded, else the 8-bit one.
  async function kokoro() {
    const full = Boolean(model('kokoro').gpuModel) && models.has(model('kokoro').gpuModel) && (await models.ready(model('kokoro').gpuModel));
    const key = `kokoro:${full}`;
    if (!cache.has(key)) {
      await needReady('kokoro');
      const p = createKokoro({ ort: (ort ??= await runtime.load()), dir: models.dirOf('kokoro'), model: full ? 'model.onnx' : 'model_q8.onnx', providers: ['cpu'] });
      cache.set(key, p);
      p.catch(() => cache.delete(key));
    }
    return cache.get(key);
  }

  // Russian text gets stress marks on homographs only (U+0301), the rest as is.
  async function homographs(text) {
    if (cyrillicRatio(text) < 0.6) return text;
    if (!(await models.ready('silero')) || !(await runtime.ready())) return text;
    return (await silero(false)).homographs(text);
  }

  const languageOf = (text) => (cyrillicRatio(text) >= 0.6 ? 'ru' : /\p{Script=Latin}/u.test(text) ? 'en' : null);
  const fileOf = (m) => `${m.dir.slice('audio/'.length)}/${m.files[0][0]}`;

  return {
    languageOf,

    /** Voices of a model: [{id, name, gender, language?}]. */
    async voices(id) {
      const m = model(id);
      if (id === 'silero') {
        if (!(await models.ready(id))) return [];
        const list = JSON.parse(await fs.readFile(path.join(models.dirOf(id), 'voices.json'), 'utf8'));
        return list.map(([vid, , gender]) => ({ id: vid, name: sileroName(vid), gender, language: 'ru' }));
      }
      if (id === 'kokoro') return m.voices.map((vid) => kokoroVoice(vid));
      if (id === 'higgs-audio-v3') return (await higgsVoices(higgsDir)).map(({ id: vid, name, gender, language }) => ({ id: vid, name, gender, language }));
      return m.voices.map((v) => ({ ...v }));
    },

    async engine(id) {
      const m = model(id);
      await needReady(id);
      if (id === 'silero' || id === 'kokoro') {
        const gpu = await prefersGpu();
        const e = id === 'silero' ? await silero(gpu) : await kokoro();
        return {
          nativeSpeed: true,
          prepare: (text, voice) => e.prepare(text, voice),
          async synthesize(prepared, voice, { speed = 1 } = {}) {
            return { rate: SAMPLE_RATE, samples: await e.synthesize(prepared, voice, { speed }) };
          },
        };
      }
      if (id === 'qwen3-tts') {
        return {
          nativeSpeed: false,
          // Homographs are resolved by Silero Stress (the right form, the letter yo), but the marks are dropped:
          // Qwen3-TTS reads words with U+0301 or "+" wrongly.
          prepare: async (text) => (await homographs(text)).replaceAll('\u0301', ''),
          async synthesize(prepared, voice, _settings, { signal } = {}) {
            if (!m.voices.some((v) => v.id === voice)) throw new SynthError('unknown_voice', `unknown voice ${voice}`);
            // A CustomVoice preset by options.voice_id; the language as a code, or auto.
            return audio.speech(fileOf(m), prepared, {
              seed: QWEN_SEED,
              options: { voice_id: voice, language: QWEN_LANGUAGES.includes(languageOf(prepared)) ? languageOf(prepared) : 'auto' },
            }, { signal });
          },
        };
      }
      if (id === 'higgs-audio-v3') {
        const voices = await higgsVoices(higgsDir);
        return {
          nativeSpeed: false,
          prepare: (text) => homographs(text),
          async synthesize(prepared, voice, _settings, { signal } = {}) {
            const v = voices.find((x) => x.id === voice);
            if (!v) throw new SynthError('unknown_voice', `unknown voice ${voice}`);
            return audio.speech(fileOf(m), prepared, {
              voice_ref: { type: 'path', path: v.file },
              reference_text: v.text,
              seed: HIGGS_SEED,
            }, { signal });
          },
        };
      }
      throw new SynthError('unknown_model', `no engine for ${id}`);
    },

    // Model file paths inside models/audio, for releasing the engine.
    audioFile: (id) => fileOf(model(id)),
  };
}

// "ru_aigul" -> "Aigul", "ru_alfia2" -> "Alfia 2".
export function sileroName(id) {
  const base = id.replace(/^ru_/, '').replace(/(\d+)$/, ' $1');
  return base.charAt(0).toUpperCase() + base.slice(1);
}

// "af_heart" -> { name: "Heart", gender: "female", language: "en-US" }.
export function kokoroVoice(id) {
  const [, accent, g, rest] = /^([ab])([fm])_(.+)$/.exec(id) ?? [];
  return {
    id,
    name: rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : id,
    gender: g === 'f' ? 'female' : g === 'm' ? 'male' : null,
    language: accent === 'b' ? 'en-GB' : 'en-US',
  };
}
