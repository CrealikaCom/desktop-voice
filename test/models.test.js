import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createModels, validateCatalog } from '../src/models.js';
import { higgsVoices, kokoroVoice, sileroName } from '../src/synth.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const blobs = { 'a.bin': Buffer.alloc(3000, 1), 'b/c.json': Buffer.from('{"x":1}'), 'd.bin': Buffer.alloc(5000, 7) };
let server;
let base;
let tmp;
let rangeRequests = 0;

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-models-'));
  server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    const body = blobs[name];
    if (!body) {
      res.writeHead(404);
      return res.end();
    }
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    if (range) {
      rangeRequests++;
      res.writeHead(206, { 'content-length': body.length - Number(range[1]) });
      return res.end(body.subarray(Number(range[1])));
    }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
});
after(async () => {
  server.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const catalog = () => ({
  models: [
    { id: 'one', kind: 'tts', runs: 'onnx', dir: 'one/v1', base, files: [['a.bin', 3000, sha(blobs['a.bin'])], ['b/c.json', 7, sha(blobs['b/c.json'])]] },
    { id: 'two', kind: 'asr', runs: 'whisper', dir: 'whisper', base, files: [['d.bin', 5000, sha(blobs['d.bin'])]] },
  ],
});

test('the shipped catalog is valid and pins every file', async () => {
  const c = validateCatalog(JSON.parse(await fs.readFile(path.join(root, 'models.json'), 'utf8')));
  const ids = c.models.map((m) => m.id);
  for (const id of ['silero', 'kokoro', 'qwen3-tts', 'qwen3-tts-base', 'higgs-audio-v3', 'whisper-base']) assert.ok(ids.includes(id), id);
  assert.ok(c.models.filter((m) => m.bundled).every((m) => m.runs === 'onnx'));
  assert.ok(c.models.find((m) => m.id === 'kokoro').files.some(([f]) => f === 'models/model_q8.onnx'));
  assert.ok(c.runtime.files.every(([f]) => f.endsWith('.tgz')));
});

test('a bad catalog is refused', () => {
  const c = catalog();
  c.models[0].files[0][2] = 'nope';
  assert.throws(() => validateCatalog(c), /sha256/);
  const d = catalog();
  d.models[0].dir = '../out';
  assert.throws(() => validateCatalog(d), /dir/);
  const e = catalog();
  e.models[0].base = 'http://example.com/';
  assert.throws(() => validateCatalog(e), /https/);
});

test('downloads in turn, checks and remembers files, even while status is polled', async () => {
  const dir = path.join(tmp, 'a');
  const models = createModels({ catalog: catalog(), roots: { models: dir, runtime: path.join(dir, 'rt') }, stateFile: path.join(dir, 'state.json') });
  const ready = [];
  models.onReady((id) => ready.push(id));
  assert.equal(await models.ready('one'), false);
  models.download('one');
  models.download('two');
  // Status reads the record while downloads write it (this used to lose records).
  const polling = (async () => {
    for (let i = 0; i < 50; i++) await models.status();
  })();
  await models.idle();
  await polling;
  assert.deepEqual(ready, ['one', 'two']);
  assert.equal(await models.ready('one'), true);
  assert.equal(await models.ready('two'), true);
  const state = JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(Object.keys(state).length, 3);
  // A fresh store trusts the record: nothing is downloaded again.
  const again = createModels({ catalog: catalog(), roots: { models: dir, runtime: dir }, stateFile: path.join(dir, 'state.json') });
  assert.equal(await again.ready('one'), true);
  // A changed file is not ready.
  await fs.writeFile(path.join(dir, 'whisper', 'd.bin'), Buffer.alloc(5000, 8));
  assert.equal(await again.ready('two'), false);
  await again.remove('two');
  assert.equal((await again.status()).items.find((x) => x.id === 'two').missingBytes, 5000);
});

test('a file put in place by hand is hashed instead of downloaded; a .part file resumes', async () => {
  const dir = path.join(tmp, 'b');
  await fs.mkdir(path.join(dir, 'one', 'v1'), { recursive: true });
  await fs.writeFile(path.join(dir, 'one', 'v1', 'a.bin'), blobs['a.bin']);
  await fs.mkdir(path.join(dir, 'one', 'v1', 'b'), { recursive: true });
  await fs.writeFile(path.join(dir, 'one', 'v1', 'b', 'c.json.part'), blobs['b/c.json'].subarray(0, 3));
  const before = rangeRequests;
  const models = createModels({ catalog: catalog(), roots: { models: dir, runtime: dir }, stateFile: path.join(dir, 'state.json') });
  models.download('one');
  await models.idle();
  assert.equal(await models.ready('one'), true);
  assert.equal(rangeRequests, before + 1);
});

test('an enhancer of a model must be in the catalog', () => {
  const c = catalog();
  c.models[0].enhancer = 'two';
  assert.ok(validateCatalog(c));
  c.models[0].enhancer = 'three';
  assert.throws(() => validateCatalog(c), /enhancer/);
});

test('a wrong checksum is an error and the file is not used', async () => {
  const dir = path.join(tmp, 'c');
  const c = catalog();
  c.models[1].files[0][2] = sha(Buffer.from('other'));
  const models = createModels({ catalog: c, roots: { models: dir, runtime: dir }, stateFile: path.join(dir, 'state.json') });
  models.download('two');
  await models.idle();
  const st = (await models.status()).items.find((x) => x.id === 'two');
  assert.equal(st.ready, false);
  assert.match(st.error, /SHA-256/);
});

test('voice names and the Higgs voices of the repository', async () => {
  assert.equal(sileroName('ru_alfia2'), 'Alfia 2');
  assert.deepEqual(kokoroVoice('bm_george'), { id: 'bm_george', name: 'George', gender: 'male', language: 'en-GB' });
  const voices = await higgsVoices(path.join(root, 'voices', 'higgs'));
  assert.ok(voices.length >= 2);
  for (const v of voices) {
    assert.ok(v.text.length > 20, v.id);
    assert.ok((await fs.stat(v.file)).size > 100000, v.id);
  }
});
