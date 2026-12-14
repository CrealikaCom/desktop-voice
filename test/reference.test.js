import assert from 'node:assert/strict';
import { test } from 'node:test';
import { speedFactor } from '../public/audio/dsp.js';
import { cutReference, fitSelection, loudness, normalizeGain, peak } from '../public/audio/reference.js';

const sine = (hz, seconds, amplitude, rate) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / rate));

test('loudness follows BS.1770: a full-scale 997 Hz sine is at -3.01 LUFS at any rate', () => {
  for (const rate of [24000, 48000]) assert.ok(Math.abs(loudness(sine(997, 3, 1, rate), rate) + 3.01) < 0.1, String(loudness(sine(997, 3, 1, rate), rate)));
  assert.equal(loudness(new Float32Array(24000), 24000), -Infinity);
  // Silence around the speech does not count.
  const padded = new Float32Array(24000 * 8);
  padded.set(sine(997, 3, 0.1, 24000), 48000);
  assert.ok(Math.abs(loudness(padded, 24000) + 23.01) < 0.5);
});

test('normalizing reaches the target, or stops where the peaks would clip', () => {
  const x = sine(997, 2, 0.05, 24000);
  const measured = { loudness: loudness(x, 24000), peak: peak(x) };
  const { gain, limited } = normalizeGain(measured, -20);
  assert.equal(limited, false);
  assert.ok(Math.abs(loudness(x.map((s) => s * gain), 24000) + 20) < 0.1);
  assert.deepEqual(normalizeGain(measured, null), { gain: 1, limited: false });
  const sharp = normalizeGain({ loudness: -40, peak: 0.5 }, -10);
  assert.equal(sharp.limited, true);
  assert.ok(sharp.gain * 0.5 < 0.9);
});

test('the reference is the chosen part with quiet edges', () => {
  const out = cutReference(new Float32Array(24000 * 4).fill(0.25), 24000, { start: 1, end: 3, gain: 2 });
  assert.equal(out.length, 48000);
  assert.equal(out[0], 0);
  assert.equal(out[24000], 0.5);
});

test('a selection stays inside the recording and between 1 and 30 seconds', () => {
  assert.deepEqual(fitSelection({ start: 5, end: 80 }, 100, 'end'), { start: 50, end: 80 });
  assert.deepEqual(fitSelection({ start: 10, end: 80 }, 100, 'start'), { start: 10, end: 40 });
  assert.deepEqual(fitSelection({ start: 9.9, end: 10 }, 10, 'start'), { start: 9, end: 10 });
  assert.deepEqual(fitSelection({ start: -5, end: 5 }, 100, 'both'), { start: 0, end: 10 });
  assert.deepEqual(fitSelection({ start: 95, end: 105 }, 100, 'both'), { start: 90, end: 100 });
  const once = fitSelection({ start: 0, end: 11.360041 }, 11.360041);
  assert.deepEqual(fitSelection(once, 11.360041), once);
});

test('the speed scale of a voice: 1.5 times either way', () => {
  assert.equal(speedFactor(0), 1);
  assert.equal(speedFactor(1.5), 1.5);
  assert.ok(Math.abs(speedFactor(-1.5) - 1 / 1.5) < 1e-9);
});
