import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { quietEnd } from '../public/audio/reference.js';
import { matcher } from '../src/collection-readers.js';
import { createCollections, listingDigest } from '../src/collections.js';

const row = (id, more) => JSON.stringify({ id, file_name: `audio/${id}.wav`, gender: 'female', duration_s: 9, transcript: `Words of ${id}.`, source: 'LibriVox', license: 'cc0-1.0', ...more });
const blobs = {
  '.gitattributes': Buffer.from('x'),
  'metadata.jsonl': Buffer.from([
    row('one', { character: 'Alice', book: 'Wonderland', reader: 'Ann', age: 'young', delivery: 'lively', style: ['curious'], description: 'A bright voice' }),
    row('two', { speaker: '12', source: 'VCTK', license: 'cc-by-4.0', gender: 'male', age: 'old' }),
    row('gone', { character: 'Nobody' }),
    '',
  ].join('\n')),
  'audio/one.wav': Buffer.alloc(900, 1),
  'audio/two.wav': Buffer.alloc(700, 2),
  'RU_Female_gurjev_oljga.mp3': Buffer.alloc(500, 3),
  'RU_Female_gurjev_oljga.txt': Buffer.from('First line.\nSecond line.'),
  'RU_Male_smirnov_ivan_(Omsk).mp3': Buffer.alloc(400, 4),
};
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const gitBlob = (b) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
// Audio is kept in LFS (SHA-256), the rest in Git (SHA-1 of the blob).
const entry = (name) => ({
  type: 'file', path: name, size: blobs[name].length, oid: gitBlob(blobs[name]), ...(/\.(wav|mp3)$/.test(name) ? { lfs: { oid: sha256(blobs[name]) } } : {}),
});
const sets = {
  'me/books': ['.gitattributes', 'metadata.jsonl', 'audio/one.wav', 'audio/two.wav'],
  'me/actors': ['RU_Female_gurjev_oljga.mp3', 'RU_Female_gurjev_oljga.txt', 'RU_Male_smirnov_ivan_(Omsk).mp3'],
};
const pinned = (repo) => listingDigest(sets[repo].filter((n) => !n.startsWith('.')).map((n) => [n, entry(n).size, entry(n).lfs?.oid ?? entry(n).oid]));
const sizeOf = (repo) => sets[repo].filter((n) => !n.startsWith('.')).reduce((n, f) => n + blobs[f].length, 0);

let server, host, tmp;
let answer = null; // (name, count) => [status, headers] to refuse, or a promise to hold the answer
let served = {}; // files the host keeps damaged: their bytes
let asked = [];

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const tree = /^\/api\/datasets\/(me\/\w+)\/tree\/rev$/.exec(url.pathname);
    if (tree) {
      // Two pages, as Hugging Face gives long listings.
      const all = sets[tree[1]];
      const second = url.searchParams.has('cursor');
      res.writeHead(200, second ? {} : { link: `<${host}${url.pathname}?recursive=true&cursor=2>; rel="next"` });
      return res.end(JSON.stringify([{ type: 'directory', path: 'audio' }, ...(second ? all.slice(2) : all.slice(0, 2)).map(entry)]));
    }
    const name = decodeURIComponent(/^\/datasets\/me\/\w+\/resolve\/rev\/(.+)$/.exec(url.pathname)?.[1] ?? '');
    asked.push(name);
    const refused = await answer?.(name, asked.filter((x) => x === name).length);
    if (refused) {
      res.writeHead(...refused);
      return res.end();
    }
    res.end(served[name] ?? blobs[name]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  host = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-sets-'));
  answer = null;
  served = {};
  asked = [];
});

const waits = [];
const make = (more = {}) => createCollections({
  catalog: [
    { id: 'books', name: 'Books', format: 'librivox', folder: 'books', repo: 'me/books', revision: 'rev', digest: pinned('me/books'), size: sizeOf('me/books'), count: 2, languages: ['en'], ...more },
    { id: 'actors', name: 'Actors', format: 'actors', folder: 'actors', repo: 'me/actors', revision: 'rev', digest: pinned('me/actors'), size: sizeOf('me/actors'), count: 2, languages: ['ru'] },
  ],
  modelsDir: path.join(tmp, 'models'), dataDir: path.join(tmp, 'data'), host, wait: async (ms) => void waits.push(ms),
});
const stateOf = async (store, id = 'books') => (await store.status()).find((c) => c.id === id);

test('a collection is downloaded, checked, browsed and removed', async () => {
  const store = make();
  assert.deepEqual([(await stateOf(store)).ready, (await stateOf(store)).missingBytes], [false, sizeOf('me/books')]);
  assert.equal((await store.voices('books')).total, 0);
  store.download('books');
  store.download('actors');
  assert.ok((await stateOf(store, 'actors')).download);
  await store.idle();
  const st = await stateOf(store);
  assert.deepEqual([st.ready, st.missingBytes, st.error, st.download], [true, 0, null, null]);
  assert.ok(!asked.includes('.gitattributes'));
  assert.deepEqual(await fs.readFile(path.join(tmp, 'models/voices/books/audio/one.wav')), blobs['audio/one.wav']);

  const { total, items, ages, deliveries } = await store.voices('books');
  assert.equal(total, 2);
  assert.deepEqual([items[0].name, items[0].transcript, items[0].credit], ['Alice', 'Words of one.', 'Wonderland · read by Ann · LibriVox · CC0']);
  assert.deepEqual([items[1].name, items[1].credit], ['VCTK 12', 'VCTK · CC BY 4.0']);
  assert.equal(items[0].file, undefined);
  assert.deepEqual([ages, deliveries], [['young', 'old'], ['lively']]);
  assert.deepEqual((await store.voices('books', { q: 'wonder curious' })).items.map((v) => v.id), ['one']);
  assert.deepEqual((await store.voices('books', { gender: 'male' })).items.map((v) => v.id), ['two']);
  assert.deepEqual((await store.voices('books', { offset: 1, limit: 1 })).items.map((v) => v.id), ['two']);
  assert.equal((await store.clip('books', 'two')).type, 'audio/wav');
  await assert.rejects(store.clip('books', '../../x'), { status: 404 });
  await assert.rejects(store.voices('nothing'), { status: 404 });

  const actors = (await store.voices('actors')).items;
  assert.deepEqual(actors.map((v) => [v.name, v.gender, v.transcript, v.description]), [
    ['Ivan Smirnov (Omsk)', 'male', null, ''], ['Olga Guryev', 'female', null, 'First line. Second line.'],
  ]);
  // Olga in Cyrillic.
  assert.deepEqual((await store.voices('actors', { q: '\u043e\u043b\u044c\u0433\u0430' })).items.map((v) => v.name), ['Olga Guryev']);

  // Another start finds everything in place and asks the host for nothing.
  asked = [];
  const again = make();
  assert.equal((await stateOf(again)).ready, true);
  again.download('books');
  await again.idle();
  assert.deepEqual(asked, []);

  await store.remove('books');
  assert.equal((await stateOf(store)).missingBytes, sizeOf('me/books'));
  await assert.rejects(fs.stat(path.join(tmp, 'models/voices/books')));
  assert.equal((await stateOf(store, 'actors')).ready, true);
});

test('a stopped download goes on with what is missing; what has arrived can be browsed', async () => {
  const store = make();
  let release;
  const held = new Promise((r) => { release = r; });
  answer = (name) => (name === 'audio/two.wav' ? held : null);
  store.download('books');
  // Asked all the time, also while the listing arrives: the collection must not pass for a whole one.
  while (!(await store.voices('books')).total) {
    assert.equal((await stateOf(store)).ready, false);
    await new Promise(setImmediate);
  }
  assert.deepEqual((await store.voices('books')).items.map((v) => v.id), ['one']);
  await assert.rejects(store.remove('books'), { code: 'busy' });
  await store.cancel('books');
  release();
  const st = await stateOf(store);
  assert.deepEqual([st.download, st.error, st.ready, st.missingBytes], [null, null, false, 700]);
  answer = null;
  asked = [];
  store.download('books');
  await store.idle();
  assert.deepEqual(asked, ['audio/two.wav']);
  assert.equal((await store.voices('books')).total, 2);
});

test('limits of the host are waited out, a damaged index and changed sets are refused', async () => {
  const store = make();
  waits.length = 0;
  answer = (name, count) => (name === 'metadata.jsonl' && count === 1 ? [429, { ratelimit: '"resolvers";r=0;t=30' }] : name === 'audio/one.wav' && count === 1 ? [503] : null);
  store.download('books');
  await store.idle();
  assert.equal((await stateOf(store)).ready, true);
  assert.deepEqual(waits.sort((a, b) => a - b), [1000, 31000]);

  await store.remove('books');
  served = { 'metadata.jsonl': Buffer.from('{}') };
  store.download('books');
  await store.idle();
  assert.match((await stateOf(store)).error, /metadata\.jsonl arrived damaged/);
  assert.equal((await stateOf(store)).ready, false);

  const other = createCollections({
    catalog: [{ id: 'books', format: 'librivox', folder: 'other', repo: 'me/books', revision: 'rev', digest: '0'.repeat(64), size: 1 }],
    modelsDir: path.join(tmp, 'models'), dataDir: path.join(tmp, 'data2'), host,
  });
  asked = [];
  other.download('books');
  await other.idle();
  assert.match((await stateOf(other)).error, /differs/);
  assert.deepEqual(asked, []);
});

test('a file that is damaged at the host is left out, and the rest is downloaded', async () => {
  const store = make();
  served = { 'audio/one.wav': Buffer.alloc(900, 9) };
  store.download('books');
  await store.idle();
  const st = await stateOf(store);
  assert.deepEqual([st.ready, st.damaged, st.missingBytes, st.error], [true, 1, 0, null]);
  assert.equal(asked.filter((n) => n === 'audio/one.wav').length, 2);
  await assert.rejects(fs.stat(path.join(tmp, 'models/voices/books/audio/one.wav')));
  assert.deepEqual((await store.voices('books')).items.map((v) => v.id), ['two']);

  // Known after a restart too, and not asked for again.
  asked = [];
  const again = make();
  assert.deepEqual([(await stateOf(again)).ready, (await stateOf(again)).damaged], [true, 1]);
  assert.deepEqual((await again.voices('books')).items.map((v) => v.id), ['two']);
  again.download('books');
  await again.idle();
  assert.deepEqual(asked, []);

  // After a removal it is tried again.
  await again.remove('books');
  assert.equal((await stateOf(again)).damaged, 0);
  served = {};
  again.download('books');
  await again.idle();
  assert.deepEqual([(await stateOf(again)).damaged, (await again.voices('books')).total], [0, 2]);

  // Damaged on the way once: the second answer counts.
  await again.remove('books');
  served = { 'audio/two.wav': Buffer.alloc(700, 9) };
  answer = (name) => { if (name === 'audio/two.wav' && asked.filter((x) => x === name).length > 1) served = {}; };
  asked = [];
  again.download('books');
  await again.idle();
  assert.deepEqual([(await stateOf(again)).ready, (await stateOf(again)).damaged], [true, 0]);
});

test('many damaged files stop the download and are not taken for bad ones', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `RU_Male_a_n${i}.mp3`);
  names.forEach((n, i) => { blobs[n] = Buffer.alloc(100 + i, i); served[n] = Buffer.from('<html>'); });
  sets['me/many'] = names;
  const store = createCollections({
    catalog: [{ id: 'many', format: 'actors', folder: 'many', repo: 'me/many', revision: 'rev', digest: pinned('me/many'), size: sizeOf('me/many') }],
    modelsDir: path.join(tmp, 'models'), dataDir: path.join(tmp, 'data'), host,
  });
  store.download('many');
  await store.idle();
  const st = await stateOf(store, 'many');
  assert.match(st.error, /Many files arrived damaged/);
  assert.deepEqual([st.ready, st.damaged, st.missingBytes], [false, 0, sizeOf('me/many')]);
  served = {};
  store.download('many');
  await store.idle();
  assert.deepEqual([(await stateOf(store, 'many')).ready, (await store.voices('many')).total], [true, 30]);
});

test('search words in any order; a part of a long clip ends at a pause', () => {
  assert.ok(matcher('')('anything'));
  assert.ok(matcher('Guryev OLGA')('olga guryev'));
  assert.ok(!matcher('olga ivan')('olga guryev'));
  const rate = 1000;
  // Sound with a pause at 9.0-9.5 s.
  const samples = Float32Array.from({ length: 30 * rate }, (_, i) => (i >= 9000 && i < 9500 ? 0 : 0.3 * Math.sin(i)));
  const end = quietEnd(samples, rate);
  assert.ok(end > 9 && end < 9.6, String(end));
  // Short recordings are taken whole.
  assert.equal(quietEnd(samples.subarray(0, 4 * rate), rate), 4);
});
