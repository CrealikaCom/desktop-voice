// The reference recording of a custom voice: loudness, the chosen part, the WAV the model hears.
// Shared by the page (waveform, listening) and the backend (the file it keeps).

/** Rate of the kept recording (the codec of Higgs works at 24 kHz) and limits, seconds. */
export const REFERENCE = Object.freeze({ rate: 24000, maxRecording: 600, min: 1, max: 30 });
/** Target loudness, LUFS. */
export const LOUDNESS = Object.freeze({ min: -36, max: -10, step: 1, default: -20 });
const PEAK_CEILING = 10 ** (-1 / 20);

function biquad(x, [b0, b1, b2, a1, a2]) {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v;
    y[i] = v;
  }
  return y;
}

// K-weighting of ITU-R BS.1770 for any sample rate: a high shelf, then a high pass.
function kWeight(x, rate) {
  let k = Math.tan((Math.PI * 1681.974450955533) / rate);
  let q = 0.7071752369554196;
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  let a0 = 1 + k / q + k * k;
  const shelf = [(vh + (vb * k) / q + k * k) / a0, (2 * (k * k - vh)) / a0, (vh - (vb * k) / q + k * k) / a0, (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0];
  k = Math.tan((Math.PI * 38.13547087602444) / rate);
  q = 0.5003270373238773;
  a0 = 1 + k / q + k * k;
  return biquad(biquad(x, shelf), [1, -2, 1, (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0]);
}

/** Integrated loudness in LUFS (BS.1770: 400 ms blocks, gates at -70 and -10 relative); -Infinity for silence. */
export function loudness(samples, rate) {
  if (!samples.length) return -Infinity;
  const y = kWeight(samples, rate);
  const block = Math.min(y.length, Math.round(0.4 * rate));
  const hop = Math.max(1, Math.round(0.1 * rate));
  const powers = [];
  for (let at = 0; at + block <= y.length; at += hop) {
    let sum = 0;
    for (let i = at; i < at + block; i++) sum += y[i] * y[i];
    powers.push(sum / block);
  }
  const lufs = (p) => -0.691 + 10 * Math.log10(p);
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  const loud = powers.filter((p) => lufs(p) > -70);
  if (!loud.length) return -Infinity;
  const gate = lufs(mean(loud)) - 10;
  return lufs(mean(loud.filter((p) => lufs(p) > gate)));
}

export function peak(samples) {
  let max = 0;
  for (const s of samples) max = Math.max(max, Math.abs(s));
  return max;
}

/**
 * Gain that brings a recording to the target loudness. Its peaks stay under -1 dBFS, so a recording with
 * sharp peaks may end up quieter (limited). measured: { loudness, peak } of the whole recording.
 */
export function normalizeGain(measured, target) {
  if (target === null || !Number.isFinite(measured.loudness)) return { gain: 1, limited: false };
  const wanted = 10 ** ((target - measured.loudness) / 20);
  const most = PEAK_CEILING / measured.peak;
  return { gain: Math.min(wanted, most), limited: wanted > most };
}

/** The part from start to end (seconds) with the gain, and 5 ms fades so that the cuts do not click. */
export function cutReference(samples, rate, { start, end, gain = 1 }) {
  const out = Float32Array.from(samples.subarray(Math.round(start * rate), Math.round(end * rate)), (s) => s * gain);
  const fade = Math.min(Math.round(0.005 * rate), out.length >> 1);
  for (let i = 0; i < fade; i++) {
    out[i] *= i / fade;
    out[out.length - 1 - i] *= i / fade;
  }
  return out;
}

/**
 * Where to end a part that starts at 0 so that no word is cut: the middle of the quietest moment between
 * `from` and `to` seconds, or the end of a recording that is not longer than `to`.
 */
export function quietEnd(samples, rate, { from = 6, to = 14 } = {}) {
  if (samples.length <= to * rate) return samples.length / rate;
  const step = Math.round(rate * 0.02);
  const span = 12; // 240 ms: a pause between phrases, not inside a word
  const power = [];
  for (let i = Math.round(from * rate); i + step <= to * rate; i += step) {
    let e = 0;
    for (let j = i; j < i + step; j++) e += samples[j] * samples[j];
    power.push(e);
  }
  let best = 0;
  let least = Infinity;
  for (let i = 0; i + span <= power.length; i++) {
    let e = 0;
    for (let j = i; j < i + span; j++) e += power[j];
    // Of equally quiet moments the last one: a longer part says more about the voice.
    if (e <= least) {
      least = e;
      best = i;
    }
  }
  return Math.round((from + (best + span / 2) * 0.02) * 1000) / 1000;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Keeps a selection valid after a change: inside the recording, REFERENCE.min to REFERENCE.max long.
 * moved: 'start' or 'end' (the other edge follows when it must), 'both' moves the part as a whole.
 */
export function fitSelection({ start, end }, duration, moved = 'end') {
  const { min, max } = REFERENCE;
  // Milliseconds are enough, and a saved selection comes back the same.
  const ms = (a, b) => ({ start: Math.round(a * 1000) / 1000, end: Math.round(b * 1000) / 1000 });
  if (moved === 'both') {
    const length = clamp(end - start, min, Math.min(max, duration));
    const from = clamp(start, 0, duration - length);
    return ms(from, from + length);
  }
  if (moved === 'start') {
    const from = clamp(start, 0, duration - min);
    return ms(from, clamp(end, from + min, Math.min(duration, from + max)));
  }
  const to = clamp(end, min, duration);
  return ms(clamp(start, Math.max(0, to - max), to - min), to);
}
