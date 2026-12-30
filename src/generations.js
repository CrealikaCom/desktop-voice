// Generations: text -> sentences -> one WAV per sentence -> the full WAV with pauses.
//
// <data>/generations/<id>/generation.json  settings, sentences and progress
// <data>/generations/<id>/s00001.wav ...     one file per sentence (mono, 16-bit)
// <output>/<id>.wav                          the full result, visible to the user
//
// Sentences are synthesized either here (createRunner: Silero and Kokoro on the graphics card, Qwen and
// Higgs on audio.cpp) or by the page (Silero and Kokoro without a graphics card), which uploads each
// sentence. One generation runs at a time on the backend.
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { adjust, resample, voiceSettings } from '../public/audio/dsp.js';
import { decodeWav, encodeWav } from '../public/audio/wav.js';
import { splitText } from '../public/text/sentences.js';
import { hasStress } from '../public/text/stress.js';
import { stripTags } from '../public/text/tags.js';

export const LIMITS = Object.freeze({ textChars: 200_000, sentences: 5000, sentenceBytes: 64 << 20 });
// Pauses in the full file, seconds.
export const PAUSES = Object.freeze({ sentence: 0.15, paragraph: 0.7 });
const ID_RE = /^[0-9a-f]{16}$/;

export class GenerationError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// On Windows a file cannot be replaced while another program (an antivirus) reads it.
async function replace(from, to) {
  for (let left = 40; ; left--) {
    try {
      return await fs.rename(from, to);
    } catch (err) {
      if (!left || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}

const sentenceFile = (i) => `s${String(i + 1).padStart(5, '0')}.wav`;

export function createGenerations({ dataDir, outputDir, now = () => new Date() }) {
  const root = path.join(dataDir, 'generations');
  const dirOf = (id) => {
    if (!ID_RE.test(id)) throw new GenerationError(404, 'not_found', 'no such generation');
    return path.join(root, id);
  };
  const metaFile = (id) => path.join(dirOf(id), 'generation.json');
  // Reads and writes of one generation's file go one after another: the page asks for the progress while it
  // is being saved, and Windows does not replace a file that is open.
  const locks = new Map();
  async function inTurn(id, fn) {
    const prev = locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(id, next);
    try {
      return await next;
    } finally {
      if (locks.get(id) === next) locks.delete(id);
    }
  }

  const read = (id) => inTurn(id, () => load(id));

  async function load(id) {
    try {
      return JSON.parse(await fs.readFile(metaFile(id), 'utf8'));
    } catch (err) {
      if (err instanceof GenerationError) throw err;
      throw new GenerationError(404, 'not_found', 'no such generation');
    }
  }

  async function write(g) {
    const file = metaFile(g.id);
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(g, null, 2));
    await replace(tmp, file);
    return g;
  }

  function update(id, change) {
    return inTurn(id, async () => {
      const g = await load(id);
      change(g);
      return write(g);
    });
  }

  // Joins the sentence files into the full WAV: a pause between sentences, a longer one between paragraphs.
  async function assemble(g) {
    const rate = g.rate;
    const pause = (s) => new Uint8Array(Math.round(s * rate) * 2);
    const parts = [];
    let bytes = 0;
    for (let i = 0; i < g.sentences.length; i++) {
      const file = path.join(dirOf(g.id), sentenceFile(i));
      const st = await fs.stat(file).catch(() => null);
      if (!st) throw new GenerationError(409, 'incomplete', `sentence ${i + 1} is missing`);
      parts.push({ file, size: st.size - 44 });
      bytes += st.size - 44;
      if (i < g.sentences.length - 1) {
        const gap = g.sentences[i + 1].paragraph !== g.sentences[i].paragraph ? PAUSES.paragraph : PAUSES.sentence;
        parts.push({ silence: pause(gap) });
        bytes += pause(gap).length;
      }
    }
    await fs.mkdir(outputDir, { recursive: true });
    const out = path.join(outputDir, `${g.id}.wav`);
    const tmp = `${out}.part`;
    const header = encodeWav(new Float32Array(0), rate);
    const v = new DataView(header.buffer);
    v.setUint32(4, 36 + bytes, true);
    v.setUint32(40, bytes, true);
    const stream = createWriteStream(tmp);
    stream.write(header);
    for (const p of parts) {
      if (p.silence) stream.write(p.silence);
      else await pipeline(createReadStream(p.file, { start: 44 }), stream, { end: false });
    }
    await new Promise((resolve, reject) => stream.end((err) => (err ? reject(err) : resolve())));
    await fs.rename(tmp, out);
    return { file: out, duration: bytes / 2 / rate };
  }

  const store = {
    dirOf,

    /**
     * New generation from the form; sentences are cut here, for both the page and the backend.
     * enhanced: the sound is enhanced after synthesis (enhancer.js).
     * controlTags: the model understands <|...|> tags; for the others they are left out of the sentences.
     */
    async create({ text, model, modelName, voice, voiceName, speed, pitch, where, rate = 24000, controlTags = false, enhanced = false }) {
      const clean = String(text ?? '').trim();
      if (!clean) throw new GenerationError(400, 'empty', 'Type or paste the text to read');
      if (clean.length > LIMITS.textChars) throw new GenerationError(400, 'too_long', `The text is longer than ${LIMITS.textChars.toLocaleString('en')} characters`);
      const sentences = splitText(controlTags ? clean : stripTags(clean));
      if (!sentences.length) throw new GenerationError(400, 'empty', 'The text has nothing to read');
      if (sentences.length > LIMITS.sentences) throw new GenerationError(400, 'too_long', `The text has more than ${LIMITS.sentences} sentences`);
      const id = randomBytes(8).toString('hex');
      await fs.mkdir(dirOf(id), { recursive: true });
      const g = {
        id,
        createdAt: now().toISOString(),
        title: stripTags(clean).replace(/\s+/g, ' ').trim().slice(0, 80),
        text: clean,
        model, modelName, voice, voiceName,
        ...voiceSettings({ speed, pitch }),
        enhanced,
        where,
        rate,
        status: 'synthesizing',
        sentences: sentences.map((s) => ({ ...s, done: false, duration: 0 })),
        done: 0,
        duration: 0,
        error: null,
        media: null,
      };
      return write(g);
    },

    get: read,

    async list({ offset = 0, limit = 30 } = {}) {
      const ids = (await fs.readdir(root).catch(() => [])).filter((n) => ID_RE.test(n));
      const all = [];
      for (const id of ids) {
        const g = await read(id).catch(() => null);
        if (g) all.push(summary(g));
      }
      all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { total: all.length, items: all.slice(offset, offset + limit) };
    },

    /** Stores the WAV of sentence i; bytes is a WAV file in any PCM format, converted to 16-bit mono. */
    async putSentence(id, i, bytes, { prepared } = {}) {
      const g = await read(id);
      if (g.status !== 'synthesizing') throw new GenerationError(409, 'not_running', 'the generation is not running');
      if (!Number.isInteger(i) || i < 0 || i >= g.sentences.length) throw new GenerationError(400, 'bad_sentence', 'no such sentence');
      let wav;
      try {
        wav = decodeWav(bytes);
      } catch (err) {
        throw new GenerationError(400, 'bad_audio', String(err.message ?? err));
      }
      if (wav.rate !== g.rate) throw new GenerationError(400, 'bad_audio', `expected ${g.rate} Hz, got ${wav.rate} Hz`);
      return store.saveSamples(id, i, wav.samples, { prepared });
    },

    async saveSamples(id, i, samples, { prepared } = {}) {
      const g0 = await read(id);
      await fs.writeFile(path.join(dirOf(id), sentenceFile(i)), encodeWav(samples, g0.rate));
      return update(id, (g) => {
        const s = g.sentences[i];
        if (!s.done) g.done++;
        g.duration += samples.length / g.rate - s.duration;
        s.done = true;
        s.duration = samples.length / g.rate;
        if (typeof prepared === 'string') s.prepared = prepared.slice(0, 4000);
      });
    },

    /** All sentences are there: the full file. */
    async finish(id) {
      const g = await read(id);
      if (g.status === 'done') return g;
      if (g.done < g.sentences.length) throw new GenerationError(409, 'incomplete', `${g.sentences.length - g.done} sentences are not ready`);
      const { duration } = await assemble(g);
      return update(id, (x) => {
        x.status = 'done';
        x.duration = duration;
        x.finishedAt = now().toISOString();
      });
    },

    async fail(id, message, status = 'failed') {
      return update(id, (g) => {
        if (g.status === 'synthesizing') {
          g.status = status;
          g.error = message;
        }
      });
    },

    async setMedia(id, media) {
      return update(id, (g) => {
        g.media = media;
      });
    },

    fullFile(id) {
      dirOf(id);
      return path.join(outputDir, `${id}.wav`);
    },
    sentenceFile: (id, i) => path.join(dirOf(id), sentenceFile(i)),

    async remove(id) {
      await read(id);
      await fs.rm(dirOf(id), { recursive: true, force: true });
      await fs.rm(path.join(outputDir, `${id}.wav`), { force: true });
    },

    // Generations left running by a closed service: the page path cannot continue, the backend path can.
    async interrupted() {
      const ids = (await fs.readdir(root).catch(() => [])).filter((n) => ID_RE.test(n));
      const out = [];
      for (const id of ids) {
        const g = await read(id).catch(() => null);
        if (g?.status === 'synthesizing') out.push(g);
      }
      return out;
    },
  };
  return store;
}

/** What the History list needs: everything but the text and the sentences. */
export function summary(g) {
  const { text, sentences, ...rest } = g;
  return { ...rest, total: sentences.length };
}

/**
 * The backend path: synthesizes the missing sentences of a generation, one generation at a time.
 * A task (the demo of a custom voice) takes the same turn: two models would push each other out of the
 * graphics memory. synth: createSynth(); generations: createGenerations().
 */
export function createRunner({ synth, generations, onError = console.error }) {
  let current = null;

  async function run(id, signal) {
    const g = await generations.get(id);
    const engine = await synth.engine(g.model, { stress: hasStress(g.text), signal, enhance: Boolean(g.enhanced), onMake: () => { current.making = true; } });
    if (current?.id === id) current.making = false;
    const tuning = engine.tuning?.(g.voice) ?? { speed: 1, pitch: 0 };
    for (let i = 0; i < g.sentences.length; i++) {
      if (signal.aborted) return;
      if (g.sentences[i].done) continue;
      const prepared = await engine.prepare(g.sentences[i].text, g.voice);
      const { rate, samples } = await engine.synthesize(prepared, g.voice, { speed: g.speed }, { signal });
      if (signal.aborted) return;
      let out = adjust(samples, rate, { speed: g.speed * tuning.speed, pitch: g.pitch + tuning.pitch, nativeSpeed: engine.nativeSpeed });
      // audio.cpp answers at the model's rate; the generation keeps one rate.
      if (rate !== g.rate) out = resample(out, g.rate / rate);
      await generations.saveSamples(id, i, out, { prepared });
    }
    await generations.finish(id);
  }

  const runner = {
    /** The generation being read, or null. */
    current: () => (current && !current.task ? current.id : null),
    /** The task being done, or null. */
    task: () => (current?.task ? current.id : null),
    busy: () => Boolean(current),
    /** The model that follows stress marks is being made for the generation. */
    making: () => Boolean(current?.making),

    needFree() {
      if (current?.task) throw new GenerationError(409, 'busy', 'A voice demo is being made; try again in a moment');
      if (current) throw new GenerationError(409, 'busy', 'Another text is being read; wait for it or stop it');
    },

    start(id) {
      runner.needFree();
      const controller = new AbortController();
      current = { id, controller };
      current.done = run(id, controller.signal)
        .catch(async (err) => {
          if (controller.signal.aborted) return;
          onError(err);
          await generations.fail(id, String(err.message ?? err)).catch(() => {});
        })
        .finally(() => {
          if (current?.id === id) current = null;
        });
      return current.done;
    },

    /** Runs fn(signal) as a task under a name; its errors are the caller's. */
    runTask(id, fn) {
      runner.needFree();
      const controller = new AbortController();
      const mine = { id, controller, task: true };
      current = mine;
      const result = Promise.resolve().then(() => fn(controller.signal)).finally(() => {
        if (current === mine) current = null;
      });
      mine.done = result.catch(() => {});
      return result;
    },

    async stopTask(id) {
      if (runner.task() !== id) return;
      const { done } = current;
      current.controller.abort();
      await done;
    },

    async cancel(id) {
      if (current?.id === id) {
        const { done } = current;
        current.controller.abort();
        await done;
      }
      await generations.fail(id, null, 'stopped');
    },

    async idle() {
      await current?.done;
    },
  };
  return runner;
}
