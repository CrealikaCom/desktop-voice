// WAV files: 16-bit PCM mono in and out. Shared by the page and the backend (Uint8Array, no Buffer).

/** Float samples -> 16-bit PCM mono WAV bytes. */
export function encodeWav(samples, rate) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(bytes.buffer);
  const text = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, Math.round(s < 0 ? s * 32768 : s * 32767), true);
  }
  return bytes;
}

/**
 * WAV bytes -> { rate, samples } (mono float). Reads 16-bit, 24-bit and 32-bit PCM and 32-bit float;
 * several channels are mixed down. Throws on anything else.
 */
export function decodeWav(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let fmt = null;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = v.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ') {
      fmt = {
        format: v.getUint16(body, true), channels: v.getUint16(body + 2, true),
        rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true),
      };
      // WAVE_FORMAT_EXTENSIBLE: the real format is in the sub-format GUID.
      if (fmt.format === 0xfffe && size >= 26) fmt.format = v.getUint16(body + 24, true);
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data before its format');
      const width = fmt.bits / 8;
      const end = Math.min(bytes.length, body + (size === 0xffffffff ? bytes.length : size));
      const frames = Math.floor((end - body) / (width * fmt.channels));
      const samples = new Float32Array(frames);
      const read = {
        '1:16': (p) => v.getInt16(p, true) / 32768,
        '1:24': (p) => ((bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16)) << 8 >> 8) / 8388608,
        '1:32': (p) => v.getInt32(p, true) / 2147483648,
        '3:32': (p) => v.getFloat32(p, true),
      }[`${fmt.format}:${fmt.bits}`];
      if (!read) throw new Error(`unsupported WAV format ${fmt.format}/${fmt.bits}`);
      for (let f = 0; f < frames; f++) {
        let s = 0;
        for (let c = 0; c < fmt.channels; c++) s += read(body + (f * fmt.channels + c) * width);
        samples[f] = s / fmt.channels;
      }
      return { rate: fmt.rate, samples };
    }
    at = body + size + (size & 1);
  }
  throw new Error('WAV without data');
}
