// The enhancer with a stand-in for ONNX Runtime: cutting and joining, and its place in a generation.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { enhanceStatus } from '../public/enhance.js';
import { decodeWav } from '../public/audio/wav.js';
import { createEnhancer, cuts } from '../src/enhancer.js';
import { createGenerations, createRunner } from '../src/generations.js';
import { createSynth } from '../src/synth.js';

const RATE = 24000;
const speech = (seconds) => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => 0.3 * Math.sin(i / 8) * (0.6 + 0.4 * Math.sin(i / 5000)));
const rms = (x) => Math.sqrt(x.reduce((n, v) => n + v * v, 0) / x.length);

let tmp;
const runs = [];
let released = 0;
let change = (x) => x;
class Tensor {
  constructor(type, data, dims) {
    assert.equal(data.length, dims.reduce((a, b) => a * b, 1));
    Object.assign(this, { type, data, dims });
  }
}
const ort = {
  Tensor,
  InferenceSession: {
    async create(file, options) {
      return {
        file,
        options,
        async run(feeds) {
          runs.push(feeds);
          return { enhanced: { data: change(Float32Array.from(feeds.audio.data)) } };
        },
        async release() { released++; },
      };
    },
  },
};

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-enhancer-'));
  await fs.mkdir(path.join(tmp, 'enhancer'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'enhancer', 'speakers.json'), JSON.stringify({ ru_aigul: Array(512).fill(0.1) }));
});
after(() => fs.rm(tmp, { recursive: true, force: true }));

test('long audio is cut at quiet places, pieces are at most 14 s', () => {
  const x = speech(31);
  x.fill(0, 11 * RATE, 11.2 * RATE);
  const at = cuts(x);
  assert.equal(at[0], 0);
  assert.equal(at.at(-1), x.length);
  assert.ok(at[1] > 11 * RATE && at[1] < 11.2 * RATE, String(at[1] / RATE));
  for (let i = 1; i < at.length; i++) assert.ok(at[i] > at[i - 1] && at[i] - at[i - 1] <= 14 * RATE);
  assert.deepEqual(cuts(speech(3)), [0, 3 * RATE]);
});

test('the pieces join into the same audio, at the same loudness', async () => {
  const enhancer = await createEnhancer({ ort, dir: path.join(tmp, 'enhancer') });
  for (const seconds of [0.1, 1, 5.3, 14, 31]) {
    runs.length = 0;
    change = (x) => x.map((v) => v * 0.5);
    const x = speech(seconds);
    const y = await enhancer.enhance(x, 'ru_aigul');
    assert.equal(y.length, x.length);
    assert.ok(x.every((v, i) => Math.abs(v - y[i]) < 1e-3), `${seconds} s`);
    for (const { audio, noise, speaker, latent } of runs) {
      const frames = audio.data.length / 256 + 1;
      assert.ok(frames >= 96 && frames % 2 === 0);
      assert.deepEqual(noise.dims, [1, 100, frames]);
      assert.deepEqual(speaker.dims, [1, 512]);
      assert.ok([192, 256, 384, 512, 640].includes(latent.data.length));
    }
  }
  assert.equal(runs.length, 3);
  // The peak stays in range even when the model makes it sharper.
  change = (x) => x.map((v, i) => (i % 2000 === 0 ? 1 : v * 0.1));
  assert.ok((await enhancer.enhance(speech(2), 'ru_aigul')).every((v) => Math.abs(v) <= 0.991));
  change = (x) => x;

  runs.length = 0;
  assert.equal((await enhancer.enhance(new Float32Array(0), 'ru_aigul')).length, 0);
  assert.ok((await enhancer.enhance(new Float32Array(RATE), 'ru_aigul')).every((v) => v === 0));
  assert.equal(runs.length, 0);
  await assert.rejects(enhancer.enhance(speech(1), 'nobody'), /nobody/);
  await assert.rejects(enhancer.enhance(speech(1), 'ru_aigul', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

// A Silero set whose libraries say a second of a tone for any text.
async function sileroSet(dir) {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'models'), { recursive: true });
  const files = {
    'src/numbers.js': '',
    'src/text.js': 'globalThis.SileroText = { normalizeForSilero: (t) => t, cyrillicRatio: () => 1, keepSourceStress: (a, b) => b };',
    'src/stress.js': 'globalThis.SileroStressLib = { readWeights: () => null, UNSTRESSED_WORDS: new Set(), SileroStress: class { async stress(t) { return t; } } };',
    'src/tts.js': 'globalThis.SileroTTSLib = { SileroTTS: class { async synthesize() { return Float32Array.from({ length: 24000 }, (_, i) => 0.3 * Math.sin(i / 8)); } } };',
    'models/stress.json': '{}', 'models/stress.bin': 'x', 'models/tts-meta.json': '{}', 'voices.json': '[["ru_aigul","Aigul","female"]]',
  };
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text);
}

test('a generation is enhanced only when asked for, and not without the download', async () => {
  await sileroSet(path.join(tmp, 'silero'));
  const ready = new Set(['silero']);
  const synth = createSynth({
    catalog: { models: [{ id: 'silero', name: 'Silero', kind: 'tts', enhancer: 'plus' }, { id: 'plus', kind: 'addon' }] },
    models: { ready: async (id) => ready.has(id), has: () => true, dirOf: (id) => path.join(tmp, id === 'plus' ? 'enhancer' : id) },
    runtime: { load: async () => ort, ready: async () => true },
    prefersGpu: async () => false,
  });
  const generations = createGenerations({ dataDir: path.join(tmp, 'data'), outputDir: path.join(tmp, 'output') });
  const runner = createRunner({ synth, generations, onError: () => {} });
  const read = async (enhanced) => {
    const g = await generations.create({ text: 'Привет. Пока.', model: 'silero', modelName: 'Silero', voice: 'ru_aigul', voiceName: 'Aigul', speed: 1, pitch: 0, where: 'server', enhanced });
    await runner.start(g.id);
    return generations.get(g.id);
  };
  runs.length = 0;
  released = 0;
  assert.equal(await synth.canEnhance('silero'), false);
  const early = await read(true);
  assert.equal(early.status, 'failed');
  assert.match(early.error, /not downloaded/);

  ready.add('plus');
  assert.equal(await synth.canEnhance('silero'), true);
  assert.equal((await read(false)).status, 'done');
  assert.equal(runs.length, 0);

  change = (x) => x.map((v) => (v > 0 ? 0.3 : -0.3));
  const g = await read(true);
  change = (x) => x;
  assert.equal(g.status, 'done', g.error);
  assert.equal(g.enhanced, true);
  assert.equal(runs.length, 2);
  const { samples } = decodeWav(await fs.readFile(generations.sentenceFile(g.id, 0)));
  assert.equal(samples.length, RATE);
  assert.ok(Math.abs(rms(samples) - 0.3 / Math.SQRT2) < 0.01);
  assert.ok(Math.max(...samples) < 0.25); // the square wave, not the tone of Silero

  await synth.releaseEnhancers();
  assert.equal(released, 1);
  assert.equal((await read(true)).status, 'done');
});

test('progress is saved while the page keeps reading it', async () => {
  const generations = createGenerations({ dataDir: path.join(tmp, 'busy'), outputDir: path.join(tmp, 'output') });
  const g = await generations.create({ text: 'One. '.repeat(80), model: 'silero', modelName: 'Silero', voice: 'ru_aigul', voiceName: 'Aigul', speed: 1, pitch: 0, where: 'server' });
  let reading = true;
  const readers = Array.from({ length: 8 }, async () => {
    while (reading) await generations.get(g.id);
  });
  try {
    for (let i = 0; i < g.sentences.length; i++) await generations.saveSamples(g.id, i, new Float32Array(10));
  } finally {
    reading = false;
    await Promise.all(readers);
  }
  assert.equal((await generations.get(g.id)).done, g.sentences.length);
});

test('the checkbox: terms, download, ready', () => {
  const silero = { id: 'silero', ready: true, enhancer: 'plus' };
  const plus = { id: 'plus', ready: false, missingBytes: 200, error: null };
  const runtime = { id: 'onnxruntime', ready: false, missingBytes: 100, error: null };
  const state = (more) => ({ models: [silero, plus], runtime, queue: [], download: null, ...more });
  const pick = (s, on, model = silero) => {
    const { available, ready, active, ask } = enhanceStatus(s, model, on);
    return [available, ready, active, ask];
  };
  assert.deepEqual(pick(state(), false), [true, false, false, false]);
  assert.deepEqual(pick(state(), true), [true, false, false, true]);
  assert.equal(enhanceStatus(state(), silero, true).bytes, 300);
  assert.deepEqual(pick(state({ download: { id: 'plus', received: 1, total: 2 } }), true), [true, false, true, false]);
  assert.deepEqual(pick(state({ queue: ['onnxruntime'] }), true), [true, false, true, false]);
  assert.equal(enhanceStatus(state({ runtime: { ...runtime, error: 'HTTP 404' } }), silero, true).error, 'HTTP 404');
  const done = state({ models: [silero, { ...plus, ready: true }], runtime: { ...runtime, ready: true } });
  assert.deepEqual(pick(done, true), [true, true, false, false]);
  assert.equal(pick(done, true, { id: 'kokoro', ready: true, enhancer: null })[0], false);
});
