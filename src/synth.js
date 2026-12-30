// Speech models on the backend: one interface for all of them.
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
import { speedFactor } from '../public/audio/dsp.js';
import { cyrillicRatio } from '../public/text/sentences.js';
import { normalizeStress, stripStress } from '../public/text/stress.js';
import { mapOutsideTags } from '../public/text/tags.js';
import { QWEN_LANGUAGES } from './audiocpp.js';
import { createEnhancer } from './enhancer.js';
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
 * client; prefersGpu(): whether to put Silero and Kokoro on the graphics card; higgsDir: Higgs voices;
 * customVoices: createCustomVoices(); stressModels: createStressModels().
 */
export function createSynth({ catalog, models, runtime, audio, prefersGpu, higgsDir, customVoices, stressModels }) {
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

  // The add-on that enhances the sound of a model (`enhancer` in the catalog); it needs the runtime too.
  async function canEnhance(id) {
    const { enhancer } = model(id);
    return Boolean(enhancer) && (await models.ready(enhancer)) && runtime.ready();
  }
  async function enhancerOf(id) {
    if (!(await canEnhance(id))) throw new SynthError('not_ready', 'Sound enhancement is not downloaded yet');
    const key = `enhancer:${model(id).enhancer}`;
    if (!cache.has(key)) {
      const p = createEnhancer({ ort: (ort ??= await runtime.load()), dir: models.dirOf(model(id).enhancer) });
      cache.set(key, p);
      p.catch(() => cache.delete(key));
    }
    return cache.get(key);
  }

  // Russian text gets stress marks on homographs (U+0301) next to the ones it has, the rest as is.
  async function homographs(source) {
    const text = await mapOutsideTags(source, normalizeStress);
    if (cyrillicRatio(text) < 0.6) return text;
    if (!(await models.ready('silero')) || !(await runtime.ready())) return text;
    const stress = await silero(false);
    return mapOutsideTags(text, async (s) => normalizeStress(await stress.homographs(s)));
  }

  const languageOf = (text) => (cyrillicRatio(text) >= 0.6 ? 'ru' : /\p{Script=Latin}/u.test(text) ? 'en' : null);
  const fileOf = (m) => `${m.dir.slice('audio/'.length)}/${m.files[0][0]}`;

  // Voices given to a model as a recording with its transcript: the included ones and the user's own.
  // trial: { text, file } of a voice that is not saved yet, under the id `trial`.
  async function clonedVoices(id, included = [], trial = null) {
    const custom = await customVoices.list(id);
    const voices = [...included, ...custom.map((v) => ({ id: v.id, text: v.transcript, file: customVoices.file(v.id, 'reference') })), ...(trial ? [{ id: 'trial', ...trial }] : [])];
    return {
      reference(voice) {
        const v = voices.find((x) => x.id === voice);
        if (!v) throw new SynthError('unknown_voice', voice.startsWith('custom-') ? 'This voice was deleted' : `unknown voice ${voice}`);
        return { voice_ref: { type: 'path', path: v.file }, reference_text: v.text };
      },
      // Speed and pitch saved with a custom voice, on top of the ones of the text.
      tuning(voice) {
        const v = custom.find((x) => x.id === voice);
        return v ? { speed: speedFactor(v.speed), pitch: v.pitch } : null;
      },
    };
  }

  return {
    languageOf,
    canEnhance,

    /** Frees the memory of the enhancers; not while a text is being read. */
    async releaseEnhancers() {
      for (const [key, p] of [...cache]) {
        if (!key.startsWith('enhancer:')) continue;
        cache.delete(key);
        await (await p.catch(() => null))?.release();
      }
    },

    /** Voices of a model: [{id, name, gender, language?, custom?}]; the user's own ones come last. */
    async voices(id) {
      const m = model(id);
      if (id === 'silero') {
        if (!(await models.ready(id))) return [];
        const list = JSON.parse(await fs.readFile(path.join(models.dirOf(id), 'voices.json'), 'utf8'));
        return list.map(([vid, , gender]) => ({ id: vid, name: sileroName(vid), gender, language: 'ru' }));
      }
      if (id === 'kokoro') return m.voices.map((vid) => kokoroVoice(vid));
      const own = m.cloning ? (await customVoices.list(id)).map(({ id: vid, name, gender }) => ({ id: vid, name, gender, custom: true })) : [];
      if (id === 'higgs-audio-v3') {
        return [...(await higgsVoices(higgsDir)).map(({ id: vid, name, gender, language }) => ({ id: vid, name, gender, language })), ...own];
      }
      return [...(m.voices ?? []).map((v) => ({ ...v })), ...own];
    },

    /**
     * stress: the text has stress marks. Qwen3-TTS then reads all of it with the variant of the model that
     * follows them, made on the first use (onMake is called); signal stops that. trial: see clonedVoices().
     * enhance: the speech also goes through the enhancer of the model.
     */
    async engine(id, { stress = false, signal: stop, onMake, trial, enhance = false } = {}) {
      const m = model(id);
      await needReady(id);
      if (id === 'silero' || id === 'kokoro') {
        const gpu = await prefersGpu();
        const e = id === 'silero' ? await silero(gpu) : await kokoro();
        const enhancer = enhance ? await enhancerOf(id) : null;
        return {
          nativeSpeed: true,
          prepare: (text, voice) => e.prepare(text, voice),
          async synthesize(prepared, voice, { speed = 1 } = {}, { signal } = {}) {
            const samples = await e.synthesize(prepared, voice, { speed });
            return { rate: SAMPLE_RATE, samples: enhancer ? await enhancer.enhance(samples, voice, { signal }) : samples };
          },
        };
      }
      if (id === 'qwen3-tts' || id === 'qwen3-tts-base') {
        const cloned = m.cloning ? await clonedVoices(id, [], trial) : null;
        const marks = stress && Boolean(stressModels?.has(id));
        const file = marks ? await stressModels.file(id, { signal: stop, onMake }) : fileOf(m);
        return {
          nativeSpeed: false,
          tuning: cloned?.tuning,
          // Homographs are resolved by Silero Stress (the right form, the letter yo). The model itself reads
          // words with stress marks wrongly, so without the variant that knows them they are dropped.
          prepare: async (text) => (marks ? homographs(text) : stripStress(await homographs(text))),
          async synthesize(prepared, voice, _settings, { signal } = {}) {
            // The language as a code, or auto.
            const language = QWEN_LANGUAGES.includes(languageOf(prepared)) ? languageOf(prepared) : 'auto';
            // Base takes a reference recording, CustomVoice one of its presets by options.voice_id.
            if (cloned) return audio.speech(file, prepared, { ...cloned.reference(voice), seed: QWEN_SEED, options: { language } }, { signal });
            if (!m.voices.some((v) => v.id === voice)) throw new SynthError('unknown_voice', `unknown voice ${voice}`);
            return audio.speech(file, prepared, { seed: QWEN_SEED, options: { voice_id: voice, language } }, { signal });
          },
        };
      }
      if (id === 'higgs-audio-v3') {
        const cloned = await clonedVoices(id, await higgsVoices(higgsDir), trial);
        return {
          nativeSpeed: false,
          tuning: cloned.tuning,
          prepare: (text) => homographs(text),
          synthesize: async (prepared, voice, _settings, { signal } = {}) => audio.speech(fileOf(m), prepared, { ...cloned.reference(voice), seed: HIGGS_SEED }, { signal }),
        };
      }
      throw new SynthError('unknown_model', `no engine for ${id}`);
    },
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
