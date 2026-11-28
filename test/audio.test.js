import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adjust, resample, timeStretch, voiceSettings } from '../public/audio/dsp.js';
import { decodeWav, encodeWav } from '../public/audio/wav.js';
import { cyrillicRatio, paragraphsOf, splitText } from '../public/text/sentences.js';

const RATE = 24000;
const sine = (hz, seconds, rate = RATE) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate));

// The dominant frequency by counting rising zero crossings in the middle of the signal.
function frequency(x, rate = RATE) {
  const from = Math.floor(x.length * 0.25);
  const to = Math.floor(x.length * 0.75);
  let crossings = 0;
  for (let i = from + 1; i < to; i++) if (x[i - 1] < 0 && x[i] >= 0) crossings++;
  return (crossings * rate) / (to - from);
}

test('WAV round trip keeps rate and samples', () => {
  const x = sine(440, 0.1);
  const { rate, samples } = decodeWav(encodeWav(x, RATE));
  assert.equal(rate, RATE);
  assert.equal(samples.length, x.length);
  assert.ok(samples.every((s, i) => Math.abs(s - x[i]) < 1e-4));
});

test('WAV reader mixes stereo float down to mono and rejects other files', () => {
  const frames = 4;
  const bytes = new Uint8Array(44 + frames * 8);
  const v = new DataView(bytes.buffer);
  const text = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  v.setUint32(4, 36 + frames * 8, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, 16000, true);
  v.setUint16(34, 32, true);
  text(36, 'data');
  v.setUint32(40, frames * 8, true);
  for (let f = 0; f < frames; f++) {
    v.setFloat32(44 + f * 8, 0.5, true);
    v.setFloat32(48 + f * 8, -0.1, true);
  }
  const { rate, samples } = decodeWav(bytes);
  assert.equal(rate, 16000);
  assert.ok(samples.every((s) => Math.abs(s - 0.2) < 1e-6));
  assert.throws(() => decodeWav(new TextEncoder().encode('not a wav file at all')), /not a WAV/);
});

test('time stretch changes the duration and keeps the pitch', () => {
  const x = sine(220, 1);
  for (const factor of [0.5, 1.5]) {
    const y = timeStretch(x, factor, RATE);
    assert.equal(y.length, Math.round(x.length * factor));
    assert.ok(Math.abs(frequency(y) - 220) < 8, `${factor}: ${frequency(y)} Hz`);
  }
});

test('resample changes the duration and the pitch together', () => {
  const y = resample(sine(220, 1), 0.5);
  assert.equal(y.length, RATE / 2);
  assert.ok(Math.abs(frequency(y) - 440) < 10);
});

test('pitch shift keeps the duration; speed without native speed changes it', () => {
  const x = sine(200, 1);
  const up = adjust(x, RATE, { pitch: 12, speed: 1 });
  assert.ok(Math.abs(up.length - x.length) <= 2);
  assert.ok(Math.abs(frequency(up) - 400) < 15, `${frequency(up)} Hz`);
  const fast = adjust(x, RATE, { pitch: 0, speed: 2 });
  assert.ok(Math.abs(fast.length - x.length / 2) <= 2);
  assert.ok(Math.abs(frequency(fast) - 200) < 8);
  // The model already applied the speed: only the pitch is left, here none.
  assert.equal(adjust(x, RATE, { pitch: 0, speed: 2, nativeSpeed: true }), x);
});

test('speed and pitch from a request are clamped', () => {
  assert.deepEqual(voiceSettings({ speed: 9, pitch: -20 }), { speed: 2, pitch: -6 });
  assert.deepEqual(voiceSettings({ speed: 'x' }), { speed: 1, pitch: 0 });
});

test('text splits into paragraphs and sentences', () => {
  const ru = '\u041f\u0440\u0438\u0432\u0435\u0442, \u043c\u0438\u0440. \u0415\u0449\u0451 \u0442\u0435\u0441\u0442!';
  const parts = splitText(`Mr. Smith went home. It was late.\n\n${ru}\n\n* * *\n`);
  assert.deepEqual(parts.map((p) => [p.paragraph, p.text]), [
    [0, 'Mr. Smith went home.'], [0, 'It was late.'], [1, '\u041f\u0440\u0438\u0432\u0435\u0442, \u043c\u0438\u0440.'], [1, '\u0415\u0449\u0451 \u0442\u0435\u0441\u0442!'],
  ]);
  assert.deepEqual(paragraphsOf('a\nb\n\n\nc'), ['a b', 'c']);
  assert.ok(cyrillicRatio(ru) > 0.9);
  assert.equal(cyrillicRatio('hello'), 0);
  // A long sentence is split at a comma, not in the middle of a word.
  const long = `${'word '.repeat(70)}tail, ${'more '.repeat(20)}end.`;
  assert.ok(splitText(long).every((p) => p.text.length <= 300));
});
