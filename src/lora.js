// Merges a LoRA adapter (safetensors) into a copy of a GGUF model: W += scale * B x A for every matrix the
// adapter has. The audio.cpp engine is started with one model file and cannot be given an adapter, so a
// small adapter becomes a model file here instead of another download of the whole model.
//
// Matrices are Q8_0 in the model (blocks of 32 values: a 16-bit float scale and 32 signed bytes) and are
// requantized in place, so the copy has the layout of the original. The result is the same on every computer,
// byte for byte, and the catalog pins its SHA-256. The work is split between a few threads.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const Q8_0 = 8;
const BLOCK = 32;
const BLOCK_BYTES = 34;
const VALUE_BYTES = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
const STRING = 8;
const ARRAY = 9;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

export function fromHalf(h) {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >> 10) & 31;
  const frac = h & 1023;
  if (exp === 0) return sign * frac * 2 ** -24;
  if (exp === 31) return frac ? NaN : sign * Infinity;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

// To the nearest 16-bit float, ties to even.
export function toHalf(value) {
  f32[0] = value;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 255) - 112;
  let frac = x & 0x7fffff;
  if (exp >= 31) return sign | 0x7c00;
  let shift = 13;
  if (exp <= 0) {
    if (exp < -10) return sign;
    frac |= 0x800000;
    shift = 14 - exp;
  }
  const half = 1 << (shift - 1);
  const rest = frac & ((1 << shift) - 1);
  let out = (exp > 0 ? exp << 10 : 0) + (frac >>> shift);
  if (rest > half || (rest === half && out & 1)) out++;
  return sign | out;
}

/** name -> { type, dims (the row length first), offset in the file } */
export async function readGguf(handle) {
  let buf = Buffer.alloc(0);
  let at = 0;
  // The header is read as it is needed: its size is not written anywhere.
  async function need(n) {
    if (at + n <= buf.length) return;
    const size = Math.max(at + n, buf.length * 2, 1 << 22);
    const next = Buffer.alloc(size);
    const { bytesRead } = await handle.read(next, 0, size, 0);
    if (bytesRead < at + n) throw new Error('the model file is cut off');
    buf = next.subarray(0, bytesRead);
  }
  const u32le = async () => {
    await need(4);
    at += 4;
    return buf.readUInt32LE(at - 4);
  };
  const u64le = async () => {
    await need(8);
    at += 8;
    return Number(buf.readBigUInt64LE(at - 8));
  };
  const string = async () => {
    const n = await u64le();
    await need(n);
    at += n;
    return buf.toString('utf8', at - n, at);
  };
  async function skip(type) {
    if (type === STRING) return void (await string());
    if (type === ARRAY) {
      const of = await u32le();
      const n = await u64le();
      if (of !== STRING && of !== ARRAY) {
        await need(n * VALUE_BYTES[of]);
        at += n * VALUE_BYTES[of];
      } else for (let i = 0; i < n; i++) await skip(of);
      return;
    }
    if (!VALUE_BYTES[type]) throw new Error(`unknown GGUF value type ${type}`);
    await need(VALUE_BYTES[type]);
    at += VALUE_BYTES[type];
  }
  if ((await u32le()) !== 0x46554747) throw new Error('not a GGUF file');
  await u32le(); // version
  const tensors = await u64le();
  const keys = await u64le();
  let align = 32;
  for (let i = 0; i < keys; i++) {
    const key = await string();
    const type = await u32le();
    if (key === 'general.alignment') align = await u32le();
    else await skip(type);
  }
  const out = new Map();
  for (let i = 0; i < tensors; i++) {
    const name = await string();
    const dims = [];
    for (let n = await u32le(); n > 0; n--) dims.push(await u64le());
    const type = await u32le();
    out.set(name, { type, dims, offset: await u64le() });
  }
  const data = Math.ceil(at / align) * align;
  for (const t of out.values()) t.offset += data;
  return out;
}

/** name -> { dtype, shape, offset, bytes } */
export async function readSafetensors(handle) {
  const size = Buffer.alloc(8);
  await handle.read(size, 0, 8, 0);
  const n = Number(size.readBigUInt64LE());
  if (n > 1 << 26) throw new Error('not a safetensors file');
  const head = Buffer.alloc(n);
  await handle.read(head, 0, n, 8);
  return new Map(Object.entries(JSON.parse(head)).filter(([k]) => k !== '__metadata__')
    .map(([k, v]) => [k, { dtype: v.dtype, shape: v.shape, offset: 8 + n + v.data_offsets[0], bytes: v.data_offsets[1] - v.data_offsets[0] }]));
}

async function readMatrix(handle, t) {
  const bytes = Buffer.alloc(t.bytes);
  await handle.read(bytes, 0, t.bytes, t.offset);
  const out = new Float32Array(t.shape[0] * t.shape[1]);
  if (t.dtype === 'F32') for (let i = 0; i < out.length; i++) out[i] = bytes.readFloatLE(i * 4);
  else if (t.dtype === 'BF16') {
    const bits = new Uint32Array(out.buffer);
    for (let i = 0; i < out.length; i++) bits[i] = bytes.readUInt16LE(i * 2) << 16;
  } else throw new Error(`the adapter has ${t.dtype} values`);
  return out;
}

/** Adds scale * B x A to the Q8_0 rows in `data` (Uint8Array); b: rows x rank, a: rank x cols. */
export function addToQ8(data, rows, cols, a, b, rank, scale) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const q = new Int8Array(data.buffer, data.byteOffset, data.byteLength);
  const row = new Float32Array(cols);
  let at = 0;
  for (let i = 0; i < rows; i++) {
    row.fill(0);
    for (let r = 0; r < rank; r++) {
      const c = scale * b[i * rank + r];
      for (let j = 0, k = r * cols; j < cols; j++, k++) row[j] += c * a[k];
    }
    for (let j = 0; j < cols; j += BLOCK, at += BLOCK_BYTES) {
      const d = fromHalf(view.getUint16(at, true));
      let max = 0;
      for (let k = 0; k < BLOCK; k++) {
        row[j + k] += d * q[at + 2 + k];
        const v = Math.abs(row[j + k]);
        if (v > max) max = v;
      }
      const step = max / 127;
      view.setUint16(at, toHalf(step), true);
      for (let k = 0; k < BLOCK; k++) {
        const v = step ? row[j + k] / step : 0;
        // Halves go away from zero, as in ggml.
        q[at + 2 + k] = v < 0 ? -Math.round(-v) : Math.round(v);
      }
    }
  }
}

async function mergeAll({ out, adapter, scale, work }, onDone) {
  const model = await fs.open(out, 'r+');
  const lora = await fs.open(adapter, 'r');
  try {
    for (const { target, a, b } of work) {
      const [cols, rows] = target.dims;
      const bytes = Buffer.alloc((rows * cols * BLOCK_BYTES) / BLOCK);
      await model.read(bytes, 0, bytes.length, target.offset);
      addToQ8(bytes, rows, cols, await readMatrix(lora, a), await readMatrix(lora, b), a.shape[0], scale);
      await model.write(bytes, 0, bytes.length, target.offset);
      onDone();
    }
  } finally {
    await Promise.all([model.close(), lora.close()]);
  }
}

/**
 * Writes `out`: a copy of the GGUF model `base` with the adapter in it. Adapter tensors are named
 * <module>.lora_A.weight and <module>.lora_B.weight; prefix + <module>.weight is the matrix in the model.
 * onProgress(share from 0 to 1).
 */
export async function mergeLora({ base, adapter, out, scale, prefix = '', signal, onProgress, threads = Math.min(4, Math.max(1, os.availableParallelism() >> 1)) }) {
  const [model, lora] = await Promise.all([fs.open(base, 'r'), fs.open(adapter, 'r')]);
  const work = [];
  try {
    const [tensors, parts] = await Promise.all([readGguf(model), readSafetensors(lora)]);
    for (const [name, a] of parts) {
      const m = /^(.+)\.lora_A\.weight$/.exec(name);
      if (!m) {
        if (!/\.lora_B\.weight$/.test(name)) throw new Error(`the adapter has an unknown part ${name}`);
        continue;
      }
      const b = parts.get(`${m[1]}.lora_B.weight`);
      const target = tensors.get(`${prefix}${m[1]}.weight`);
      if (!b || target?.type !== Q8_0 || target.dims.length !== 2 || a.shape[1] !== target.dims[0] || b.shape[0] !== target.dims[1] || a.shape[0] !== b.shape[1]) {
        throw new Error(`the adapter does not fit the model: ${m[1]}`);
      }
      work.push({ target, a, b });
    }
    if (!work.length) throw new Error('the adapter is empty');
  } finally {
    await Promise.all([model.close(), lora.close()]);
  }
  signal?.throwIfAborted();
  // A copy-on-write clone where the disk can make one.
  await fs.copyFile(base, out, constants.COPYFILE_FICLONE);
  signal?.throwIfAborted();
  let done = 0;
  const workers = [];
  const stop = () => workers.forEach((w) => w.terminate());
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await Promise.all(Array.from({ length: Math.min(threads, work.length) }, (_, n) => new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: { mergeLora: true, out, adapter, scale, work: work.filter((x, i) => i % Math.min(threads, work.length) === n) } });
      workers.push(w);
      w.on('message', () => onProgress?.(++done / work.length));
      w.on('error', reject);
      w.on('exit', (code) => (code ? reject(signal?.aborted ? signal.reason : new Error('merging the adapter stopped')) : resolve()));
    })));
  } finally {
    stop();
    signal?.removeEventListener('abort', stop);
  }
}

if (!isMainThread && workerData?.mergeLora) await mergeAll(workerData, () => parentPort.postMessage(null));
