// Speed and pitch of synthesized speech, for models that cannot change them themselves.
// Shared by the page and the backend; mono float32 samples in, mono float32 samples out.
//
// - timeStretch: WSOLA (waveform-similarity overlap-add): the duration changes, the pitch does not;
// - resample: windowed-sinc interpolation, which changes duration and pitch together;
// - adjust(samples, rate, { speed, pitch }): the pitch in semitones is a stretch by the pitch ratio
//   followed by a resample back to the original duration; speed is folded into the same stretch.

const FRAME_MS = 40;
const SEARCH_MS = 12;

/** Hann window of n points. */
function hann(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/**
 * Changes the duration by factor (2 = twice as long) without changing the pitch.
 * @param {Float32Array} x @param {number} factor @param {number} rate sample rate
 */
export function timeStretch(x, factor, rate) {
  if (!(factor > 0)) throw new RangeError('factor must be positive');
  if (Math.abs(factor - 1) < 1e-3 || x.length === 0) return Float32Array.from(x);
  const frame = Math.max(64, Math.round((rate * FRAME_MS) / 1000) & ~1);
  const hop = frame / 2;
  const search = Math.round((rate * SEARCH_MS) / 1000);
  const window = hann(frame);
  const outLength = Math.round(x.length * factor);
  const out = new Float32Array(outLength + frame);
  const norm = new Float32Array(outLength + frame);
  // Input position for each output hop; the best match within ±search continues the previous frame.
  let prevIn = 0;
  for (let outPos = 0, k = 0; outPos < outLength; outPos += hop, k++) {
    const nominal = Math.round(outPos / factor);
    let best = nominal;
    if (k > 0) {
      // The natural continuation of the previous frame, compared with the candidates around nominal.
      const target = prevIn + hop;
      let bestScore = -Infinity;
      const from = Math.max(0, nominal - search);
      const to = Math.min(x.length - frame, nominal + search);
      for (let c = from; c <= to; c += 2) {
        let score = 0;
        for (let i = 0; i < hop; i += 4) {
          const a = target + i < x.length ? x[target + i] : 0;
          score += a * x[c + i];
        }
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
    }
    best = Math.max(0, Math.min(best, Math.max(0, x.length - 1)));
    for (let i = 0; i < frame; i++) {
      const s = best + i < x.length ? x[best + i] : 0;
      out[outPos + i] += s * window[i];
      norm[outPos + i] += window[i];
    }
    prevIn = best;
  }
  const y = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) y[i] = norm[i] > 1e-3 ? out[i] / norm[i] : out[i];
  return y;
}

/**
 * Resamples by ratio (output length = input length * ratio) with a Lanczos-windowed sinc.
 * @param {Float32Array} x @param {number} ratio
 */
export function resample(x, ratio) {
  if (!(ratio > 0)) throw new RangeError('ratio must be positive');
  if (Math.abs(ratio - 1) < 1e-6) return Float32Array.from(x);
  const n = Math.max(1, Math.round(x.length * ratio));
  const y = new Float32Array(n);
  const A = 8;
  // Lower the cut-off when shortening, so the new top octave does not alias.
  const cutoff = Math.min(1, ratio);
  for (let j = 0; j < n; j++) {
    const t = j / ratio;
    const center = Math.floor(t);
    let sum = 0;
    let wsum = 0;
    for (let i = center - A + 1; i <= center + A; i++) {
      if (i < 0 || i >= x.length) continue;
      const d = (t - i) * cutoff;
      const sinc = d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d);
      const lanczos = Math.abs(d) < A ? (d === 0 ? 1 : Math.sin((Math.PI * d) / A) / ((Math.PI * d) / A)) : 0;
      const w = sinc * lanczos;
      sum += x[i] * w;
      wsum += w;
    }
    y[j] = wsum ? sum / wsum : 0;
  }
  return y;
}

export const SPEED = Object.freeze({ min: 0.5, max: 2, step: 0.05 });
export const PITCH = Object.freeze({ min: -6, max: 6, step: 0.5 });

// Fine tuning saved with a custom voice. Its speed is a scale around 0: +1.5 is 1.5 times faster, -1.5 is
// 1.5 times slower. Independent of the pitch, and applied on top of the speed and pitch of a text.
export const VOICE_SPEED = Object.freeze({ min: -1.5, max: 1.5, step: 0.05 });
export const VOICE_PITCH = Object.freeze({ min: -6, max: 6, step: 0.1 });
export const speedFactor = (v) => 1.5 ** (v / 1.5);

/** Valid speed (0.5 to 2) and pitch (-6 to +6 semitones) from a request, or the defaults. */
export function voiceSettings({ speed, pitch } = {}) {
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    speed: Math.min(SPEED.max, Math.max(SPEED.min, num(speed, 1))),
    pitch: Math.min(PITCH.max, Math.max(PITCH.min, num(pitch, 0))),
  };
}

/**
 * Applies speed (1 = as synthesized) and pitch (semitones) to the samples.
 * nativeSpeed: the model already applied the speed, only the pitch is left.
 */
export function adjust(x, rate, { speed = 1, pitch = 0, nativeSpeed = false } = {}) {
  const ratio = 2 ** (pitch / 12);
  const s = nativeSpeed ? 1 : speed;
  if (Math.abs(ratio - 1) < 1e-4 && Math.abs(s - 1) < 1e-4) return x;
  // Stretch by ratio / s, then resample by 1 / ratio: the pitch rises by ratio, the duration is 1 / s.
  const stretched = timeStretch(x, ratio / s, rate);
  return Math.abs(ratio - 1) < 1e-4 ? stretched : resample(stretched, 1 / ratio);
}
