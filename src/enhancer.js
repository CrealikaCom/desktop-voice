// Sound enhancement for Silero: speech goes through the codec, the flow-matching decoder (one step) and the
// vocoder of Mat-TTS v3, joined into one ONNX graph. The words, the timing and the melody stay, the
// radio-like sound of Silero goes away.
//
// The graph takes 24 kHz audio, noise for the decoder, the vector of the voice and `latent`, of which only
// the length counts: the decoder works at a few fixed lengths, up to about 15 s. Longer audio is cut at quiet
// places and the pieces are joined with a crossfade.
import fs from 'node:fs/promises';
import path from 'node:path';
import { NO_SPINNING } from './runtime.js';

const RATE = 24000;
const HOP = 256;
const MELS = 100;
const MIN_FRAMES = 94; // about a second: shorter audio is padded with silence
const MIN_PIECE = 8 * RATE;
const MAX_PIECE = 14 * RATE;
const CONTEXT = RATE / 4; // heard by the model on both sides of a piece, then dropped
const FADE = RATE / 50; // half of the crossfade
const QUIET = RATE / 25; // the window a cut is looked for with
const SEED = 42;
const MAX_PEAK = 0.99;

function latentLength(frames) {
  const n = Math.ceil(frames / 2);
  if (n <= 212) return 192;
  if (n <= 284) return 256;
  if (n <= 424) return 384;
  return n <= 564 ? 512 : 640;
}

// Normal noise from a fixed seed: the same text always sounds the same.
function noise(length, seed) {
  let a = seed >>> 0;
  const uniform = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 2) {
    const r = Math.sqrt(-2 * Math.log(1 - uniform()));
    const angle = 2 * Math.PI * uniform();
    out[i] = r * Math.cos(angle);
    if (i + 1 < length) out[i + 1] = r * Math.sin(angle);
  }
  return out;
}

function rms(x) {
  let sum = 0;
  for (const v of x) sum += v * v;
  return Math.sqrt(sum / Math.max(1, x.length));
}

/** Where to cut audio into pieces of at most 14 s: [0, ..., length], each cut at the quietest place. */
export function cuts(x) {
  const out = [0];
  while (x.length - out.at(-1) > MAX_PIECE) {
    const from = out.at(-1);
    let quietest = Infinity;
    let at = from + MAX_PIECE;
    for (let p = from + MIN_PIECE; p + QUIET <= from + MAX_PIECE; p += QUIET / 4) {
      let energy = 0;
      for (let i = p; i < p + QUIET; i++) energy += x[i] * x[i];
      if (energy < quietest) {
        quietest = energy;
        at = p + QUIET / 2;
      }
    }
    out.push(at);
  }
  out.push(x.length);
  return out;
}

/**
 * dir: the enhancer set (model.onnx, speakers.json). Returns { enhance(samples, voice, { signal }), release }.
 * Runs on the processor, which is faster than real time; DirectML did not finish this graph in our test.
 */
export async function createEnhancer({ ort, dir }) {
  const speakers = JSON.parse(await fs.readFile(path.join(dir, 'speakers.json'), 'utf8'));
  const session = await ort.InferenceSession.create(path.join(dir, 'model.onnx'), {
    executionProviders: ['cpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, extra: NO_SPINNING,
  });
  const tensor = (data, dims) => new ort.Tensor('float32', data, dims);

  async function run(x, speaker) {
    let hops = Math.max(MIN_FRAMES, Math.ceil(x.length / HOP));
    if (hops % 2 === 0) hops++; // the graph needs an even number of frames, hops + 1
    const frames = hops + 1;
    const audio = new Float32Array(hops * HOP);
    audio.set(x);
    const latent = latentLength(frames);
    const { enhanced } = await session.run({
      audio: tensor(audio, [1, audio.length]),
      noise: tensor(noise(MELS * frames, SEED), [1, MELS, frames]),
      speaker: tensor(speaker, [1, speaker.length]),
      latent: tensor(new Float32Array(latent), [latent]),
    });
    return enhanced.data;
  }

  return {
    /** 24 kHz mono samples -> as many samples, at the same loudness. */
    async enhance(x, voice, { signal } = {}) {
      if (!Object.hasOwn(speakers, voice)) throw new Error(`the enhancer does not know the voice ${voice}`);
      const loudness = rms(x);
      if (x.length < 2 * HOP || loudness < 1e-4) return x;
      const speaker = Float32Array.from(speakers[voice]);
      const at = cuts(x);
      const out = new Float32Array(x.length);
      for (let i = 0; i + 1 < at.length; i++) {
        signal?.throwIfAborted();
        const first = i === 0;
        const last = i + 2 === at.length;
        const from = Math.max(0, at[i] - CONTEXT);
        const piece = await run(x.subarray(from, Math.min(x.length, at[i + 1] + CONTEXT)), speaker);
        const start = first ? 0 : at[i] - FADE;
        const end = last ? x.length : at[i + 1] + FADE;
        for (let p = start; p < end; p++) {
          let gain = 1;
          if (!first && p < at[i] + FADE) gain = (p - start) / (2 * FADE);
          else if (!last && p >= at[i + 1] - FADE) gain = (end - p) / (2 * FADE);
          out[p] += piece[p - from] * gain;
        }
      }
      let peak = 0;
      for (const v of out) peak = Math.max(peak, Math.abs(v));
      const gain = Math.min(loudness / Math.max(1e-6, rms(out)), MAX_PEAK / Math.max(1e-6, peak));
      return out.map((v) => v * gain);
    },
    release: () => session.release(),
  };
}
