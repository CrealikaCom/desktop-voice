import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hasStress, normalizeStress, stripStress, toggleStress } from '../public/text/stress.js';
import { fromHalf, mergeLora, readGguf, toHalf } from '../src/lora.js';
import { a, adapter, b, cols, dataAt, gguf, rows, weights } from './tiny-model.js';

const A = '\u0301';
// zamok, "castle" and "lock" by the stress.
const ZAMOK = '\u0437\u0430\u043c\u043e\u043a';
const CASTLE = `\u0437\u0430${A}\u043c\u043e\u043a`;
const LOCK = `\u0437\u0430\u043c\u043e${A}\u043a`;

test('stress marks: both notations, one mark in a word, none on yo', () => {
  assert.equal(normalizeStress('\u0437\u0430\u043c+\u043e\u043a'), LOCK);
  assert.equal(normalizeStress(`\u0437+\u0430\u043c\u043e${A}\u043a`), CASTLE);
  assert.equal(normalizeStress(`\u0432\u0441\u0451${A}`), '\u0432\u0441\u0451');
  // Sums, other languages and words without a mark stay.
  for (const s of ['2+\u0430', 'C++', `cafe${A}`, ZAMOK]) assert.equal(normalizeStress(s), s);
  assert.equal(hasStress(`${ZAMOK} 2+2`), false);
  assert.equal(hasStress(`cafe${A}`), false);
  assert.equal(hasStress('\u0437\u0430\u043c+\u043e\u043a'), true);
  assert.equal(stripStress(`${LOCK}, cafe${A}`), `${ZAMOK}, cafe${A}`);
});

test('the stress button puts, moves and takes off the mark of the word at the caret', () => {
  const press = (text, caret) => {
    const r = toggleStress(text, caret);
    return r && [text.slice(0, r.from) + r.value + text.slice(r.to), r.caret];
  };
  assert.deepEqual(press(`x ${ZAMOK}.`, 4), [`x ${CASTLE}.`, 5]);
  // The nearest vowel when the caret is elsewhere in the word.
  assert.deepEqual(press(`x ${ZAMOK}.`, 7), [`x ${LOCK}.`, 7]);
  assert.deepEqual(press(`x ${ZAMOK}.`, 2), [`x ${CASTLE}.`, 5]);
  assert.deepEqual(press(CASTLE, 5), [LOCK, 5]);
  assert.deepEqual(press(LOCK, 5), [ZAMOK, 4]);
  assert.deepEqual(press('\u0437\u0430\u043c+\u043e\u043a', 5), [ZAMOK, 4]);
  assert.equal(press('hello', 2), null);
  assert.equal(press('  ', 1), null);
});

test('half floats: every value survives, the rest go to the nearest', () => {
  for (let h = 0; h < 0x10000; h++) if ((h & 0x7c00) !== 0x7c00) assert.equal(toHalf(fromHalf(h)), h);
  assert.equal(toHalf(1 + 1 / 2048), 0x3c00); // a tie goes to even
  assert.equal(toHalf(1 + 1.5 / 2048), 0x3c01);
  assert.equal(toHalf(1e9), 0x7c00);
});

test('an adapter is merged into a copy of the model; the rest of the file stays', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-lora-'));
  try {
    const args = { base: path.join(dir, 'base.gguf'), adapter: path.join(dir, 'lora.safetensors'), out: path.join(dir, 'out.gguf'), scale: 2, prefix: 'm.' };
    await fs.writeFile(args.base, gguf);
    await fs.writeFile(args.adapter, adapter());
    const shares = [];
    await mergeLora({ ...args, onProgress: (x) => shares.push(x) });
    assert.deepEqual(shares, [1]);
    assert.deepEqual(await fs.readFile(args.base), gguf);
    const merged = await fs.readFile(args.out);
    assert.equal(merged.length, gguf.length);
    assert.deepEqual(merged.subarray(0, dataAt), gguf.subarray(0, dataAt));
    assert.deepEqual(merged.subarray(-8), gguf.subarray(-8));
    const handle = await fs.open(args.out);
    const t = (await readGguf(handle)).get('m.layers.0.q_proj.weight');
    await handle.close();
    assert.deepEqual([t.offset, t.dims], [dataAt, [cols, rows]]);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const block = t.offset + r * 68 + (c >> 5) * 34;
        const value = fromHalf(merged.readUInt16LE(block)) * merged.readInt8(block + 2 + (c & 31));
        assert.ok(Math.abs(value - (weights[r * cols + c] + 2 * b[r] * a[c])) < 0.03, `${r},${c}`);
      }
    }

    // An adapter of another model is refused.
    await fs.writeFile(args.adapter, adapter(32));
    await assert.rejects(mergeLora(args), /does not fit/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
