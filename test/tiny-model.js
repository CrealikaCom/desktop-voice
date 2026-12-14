// A GGUF model with one Q8_0 matrix (m.layers.0.q_proj.weight) and an adapter for it, for the tests.
import { addToQ8 } from '../src/lora.js';

export const rows = 4;
export const cols = 64;
export const weights = Float32Array.from({ length: rows * cols }, (_, i) => Math.sin(i * 1.7));
export const a = Float32Array.from({ length: cols }, (_, i) => Math.cos(i));
export const b = Float32Array.from({ length: rows }, (_, i) => 0.25 * (i + 1));

const u32 = (n) => Buffer.from(new Uint32Array([n]).buffer);
const u64 = (n) => Buffer.from(new BigUint64Array([BigInt(n)]).buffer);
const str = (s) => Buffer.concat([u64(s.length), Buffer.from(s)]);

const packed = new Uint8Array((rows * cols * 34) / 32);
// Quantized by adding the weights to an empty matrix, row by row.
for (let r = 0; r < rows; r++) addToQ8(packed.subarray(r * 68, (r + 1) * 68), 1, cols, weights.subarray(r * cols, (r + 1) * cols), new Float32Array([1]), 1, 1);

const head = Buffer.concat([
  Buffer.from('GGUF'), u32(3), u64(2), u64(3),
  str('general.name'), u32(8), str('test'),
  str('list'), u32(9), u32(8), u64(2), str('x'), str('yy'),
  str('numbers'), u32(9), u32(5), u64(3), u32(1), u32(2), u32(3),
  str('m.layers.0.q_proj.weight'), u32(2), u64(cols), u64(rows), u32(8), u64(0),
  str('m.norm.weight'), u32(1), u64(2), u32(0), u64(288),
]);
/** Where the matrix starts; what is before it and the 8 bytes at the end are not changed by a merge. */
export const dataAt = Math.ceil(head.length / 32) * 32;
export const gguf = Buffer.concat([head, Buffer.alloc(dataAt - head.length), packed, Buffer.alloc(288 - packed.length), Buffer.from(new Float32Array([1, 2]).buffer)]);

export function adapter(colsOfA = cols) {
  const parts = [['layers.0.q_proj.lora_A.weight', [1, colsOfA], a.slice(0, colsOfA)], ['layers.0.q_proj.lora_B.weight', [rows, 1], b]];
  const meta = {};
  let at = 0;
  for (const [k, shape, data] of parts) {
    meta[k] = { dtype: 'F32', shape, data_offsets: [at, at + data.byteLength] };
    at += data.byteLength;
  }
  const json = Buffer.from(JSON.stringify(meta));
  return Buffer.concat([u64(json.length), json, ...parts.map((p) => Buffer.from(p[2].buffer))]);
}
