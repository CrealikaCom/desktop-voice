// Starts the service the way the host does: CREALIKA_* environment and the readiness line on stdout.
// The host API, audio.cpp, whisper.cpp and the media library are fakes; the models are small blobs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav } from '../public/audio/wav.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secret = 'test-secret-0123456789';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const tone = (seconds, rate = 24000) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => 0.3 * Math.sin(i / 8));
const blobs = {
  'voices.json': Buffer.from(JSON.stringify([['ru_aigul', 'Aigul', 'female'], ['ru_eugene', 'Eugene', 'male']])),
  'model.bin': Buffer.alloc(2000, 5),
  'ggml-tiny.bin': Buffer.alloc(1500, 9),
};

let tmp, fakes, host, child, base, cookie;
const speech = [];
const acquired = [];
const released = [];
const inference = [];
const media = [];
let signedIn = false;

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-test-'));
  for (const d of ['data', 'output', 'models']) await fs.mkdir(path.join(tmp, d), { recursive: true });

  // One server for the model files, audio.cpp, whisper.cpp and the media library.
  fakes = http.createServer(async (req, res) => {
    const json = (status, b) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    const name = req.url.startsWith('/files/') ? req.url.slice('/files/'.length) : null;
    if (name && blobs[name]) return res.end(blobs[name]);
    if (req.url.startsWith('/audio/')) {
      if (req.headers.authorization !== 'Bearer audio-key') return json(401, {});
      if (req.url === '/audio/v1/models') return json(200, { data: [{ id: 'qwen', loaded: true }] });
      if (req.url === '/audio/v1/audio/speech') {
        speech.push(JSON.parse(await body(req)));
        res.writeHead(200, { 'content-type': 'audio/wav' });
        return res.end(encodeWav(tone(0.5), 24000));
      }
    }
    if (req.url === '/whisper/inference' && req.method === 'POST') {
      const raw = await body(req);
      inference.push({ auth: req.headers.authorization, size: raw.length, verbose: raw.includes('verbose_json') });
      return json(200, { text: ' Hello there.', language: 'english', segments: [{ start: 0, end: 1.2, text: ' Hello there.' }] });
    }
    if (req.url === '/api/v1/uploads' && req.method === 'POST') {
      media.push({ step: 'start', auth: req.headers.authorization, body: JSON.parse(await body(req)) });
      return json(201, { uploadId: 'u1', chunkSize: 1 << 20, chunks: 1, chunkPath: '/upload/u1/{index}' });
    }
    if (req.url === '/upload/u1/0' && req.method === 'PUT') {
      media.push({ step: 'part', size: (await body(req)).length });
      return json(200, {});
    }
    if (req.url === '/api/v1/uploads/u1/complete' && req.method === 'POST') {
      media.push({ step: 'complete', body: JSON.parse(await body(req)) });
      return json(201, { id: 'asset-1' });
    }
    res.writeHead(404);
    res.end();
  });
  const fakesUrl = await listen(fakes);
  // The media library is at the root of its address, like the real one.
  const mediaUrl = fakesUrl;

  const file = (name) => [name, blobs[name].length, sha(blobs[name])];
  const catalog = {
    models: [
      { id: 'silero', name: 'Silero', kind: 'tts', bundled: true, runs: 'onnx', languages: ['ru'], summary: 's', license: 'MIT', source: 'https://example.com/', dir: 'silero/t', base: `${fakesUrl}/files/`, files: [file('voices.json')] },
      {
        id: 'qwen3-tts', name: 'Qwen3-TTS', kind: 'tts', runs: 'audio', languages: ['ru', 'en'], summary: 'q', license: 'Apache-2.0', source: 'https://example.com/',
        dir: 'audio/Qwen', base: `${fakesUrl}/files/`, files: [file('model.bin')], voices: [{ id: 'ryan', name: 'Ryan', gender: 'male' }],
      },
      { id: 'whisper-base', name: 'Whisper', kind: 'asr', runs: 'whisper', summary: 'w', license: 'MIT', source: 'https://example.com/', dir: 'whisper', base: `${fakesUrl}/files/`, files: [file('ggml-tiny.bin')] },
    ],
  };
  await fs.writeFile(path.join(tmp, 'models.json'), JSON.stringify(catalog));

  const token = 'host-token';
  host = http.createServer(async (req, res) => {
    const json = (status, b) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, {});
    const url = new URL(req.url, 'http://h');
    if (url.pathname === '/v1/session') {
      return json(200, signedIn
        ? { mode: 'signed-in', issuer: 'http://127.0.0.1/auth', user: { sub: 'u1', username: 'tester' }, resources: [mediaUrl] }
        : { mode: 'guest', user: null, resources: [] });
    }
    if (url.pathname === '/v1/token') return json(200, { access_token: 'media-token', expires_at: Date.now() + 60000 });
    if (url.pathname === '/v1/preferences') return json(200, { locale: 'en', theme: 'dark' });
    if (url.pathname === '/v1/services') return json(200, { services: [] });
    if (url.pathname === '/v1/engines') {
      return json(200, { engines: [
        { id: 'audio', installed: true, version: 't', accel: 'vulkan', running: false },
        { id: 'whisper', installed: true, version: 't', accel: 'cpu', running: false },
      ] });
    }
    const m = /^\/v1\/engines\/(audio|whisper)\/acquire$/.exec(url.pathname);
    if (m) {
      acquired.push({ engine: m[1], ...JSON.parse(await body(req)) });
      return json(200, m[1] === 'audio' ? { url: `${fakesUrl}/audio/`, apiKey: 'audio-key' } : { url: `${fakesUrl}/whisper/`, apiKey: 'whisper-key' });
    }
    const rel = /^\/v1\/engines\/(audio|whisper)\/release$/.exec(url.pathname);
    if (rel) {
      released.push({ engine: rel[1], ...JSON.parse((await body(req)) || '{}') });
      return json(200, { ok: true });
    }
    return json(404, {});
  });
  const hostUrl = await listen(host);

  child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      CREALIKA_SERVICE_ID: 'voice', CREALIKA_HOME: tmp,
      CREALIKA_DATA_DIR: path.join(tmp, 'data'), CREALIKA_OUTPUT_DIR: path.join(tmp, 'output'), CREALIKA_MODELS_DIR: path.join(tmp, 'models'),
      CREALIKA_LAUNCHER_URL: hostUrl, CREALIKA_LAUNCHER_TOKEN: token, CREALIKA_SERVICE_SECRET: secret,
      CREALIKA_VOICE_CATALOG: path.join(tmp, 'models.json'), CREALIKA_MEDIA_URL: mediaUrl, CREALIKA_VOICE_ENGINE_IDLE_MS: '300',
    },
  });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => {
      const m = /CREALIKA_READY (\{.*\})/.exec(String(c));
      if (m) resolve(JSON.parse(m[1]).port);
    });
    child.on('exit', (code) => reject(new Error(`exited ${code}`)));
  });
  base = `http://127.0.0.1:${port}`;
  const launch = await fetch(`${base}/crealika/launch?secret=${secret}`, { redirect: 'manual' });
  cookie = launch.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  child?.kill('SIGTERM');
  for (const s of [fakes, host]) {
    s?.closeAllConnections();
    s?.close();
  }
  await fs.rm(tmp, { recursive: true, force: true });
});

const call = async (pathname, { method = 'GET', json, raw } = {}) => {
  const res = await fetch(base + pathname, {
    method,
    headers: { cookie, origin: base, ...(json ? { 'content-type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : raw,
  });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};

async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
}

test('only the window gets in; the page is cross-origin isolated', async () => {
  assert.equal((await fetch(`${base}/`)).status, 403);
  const page = await call('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.match(page.headers.get('content-security-policy'), /'wasm-unsafe-eval'/);
  assert.match(String(page.body), /crealika-preferences/);
  assert.equal((await call('/../server.js')).status, 404);
});

test('the bundled model downloads by itself; its files are served to the page', async () => {
  const state = await until(async () => {
    const s = (await call('/api/state')).body;
    return s.models.find((m) => m.id === 'silero').ready && s;
  });
  assert.equal(state.models.find((m) => m.id === 'qwen3-tts').ready, false);
  assert.ok(state.engines.audio.installed);
  const voices = await call('/models/silero/voices.json');
  assert.equal(voices.status, 200);
  assert.equal(voices.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal((await call('/models/silero/other.json')).status, 404);
  assert.equal((await call('/models/qwen3-tts/model.bin')).status, 404);
});

test('page path: sentences come from the page and are joined with pauses', async () => {
  assert.equal((await call('/api/settings', { method: 'PUT', json: { runOn: 'window' } })).status, 200);
  assert.equal((await call('/api/generations', { method: 'POST', json: { text: '  ', model: 'silero', voice: 'ru_aigul' } })).status, 400);
  assert.equal((await call('/api/generations', { method: 'POST', json: { text: 'x', model: 'silero', voice: 'nobody' } })).status, 400);
  const { status, body } = await call('/api/generations', {
    method: 'POST', json: { text: 'First one. Second one.\n\nThird.', model: 'silero', voice: 'ru_aigul', speed: 1.5, pitch: 2 },
  });
  assert.equal(status, 201);
  const g = body.generation;
  assert.equal(g.where, 'client');
  assert.deepEqual(g.sentences.map((s) => [s.paragraph, s.text]), [[0, 'First one.'], [0, 'Second one.'], [1, 'Third.']]);
  assert.deepEqual([g.speed, g.pitch, g.voiceName], [1.5, 2, 'Aigul']);
  assert.equal((await call(`/api/generations/${g.id}/finish`, { method: 'POST' })).status, 409);
  assert.equal((await call(`/api/generations/${g.id}/sentences/0`, { method: 'PUT', raw: encodeWav(tone(1, 16000), 16000) })).status, 400);
  for (let i = 0; i < 3; i++) {
    const r = await call(`/api/generations/${g.id}/sentences/${i}?prepared=p${i}`, { method: 'PUT', raw: encodeWav(tone(1), 24000) });
    assert.equal(r.status, 200);
    assert.equal(r.body.done, i + 1);
  }
  const done = (await call(`/api/generations/${g.id}/finish`, { method: 'POST' })).body.generation;
  assert.equal(done.status, 'done');
  // Three seconds of speech, a sentence pause and a paragraph pause.
  assert.ok(Math.abs(done.duration - (3 + 0.15 + 0.7)) < 0.01, String(done.duration));
  const audio = await call(`/api/generations/${g.id}/audio`);
  assert.equal(audio.headers.get('content-type'), 'audio/wav');
  assert.ok(Math.abs(decodeWav(audio.body).samples.length / 24000 - done.duration) < 0.01);
  const part = await fetch(`${base}/api/generations/${g.id}/audio`, { headers: { cookie, range: 'bytes=0-43' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 44);
  assert.equal((await call(`/api/generations/${g.id}`)).body.generation.sentences[2].prepared, 'p2');
});

test('backend path: Qwen3-TTS on audio.cpp with the preset voice and the language', async () => {
  assert.equal((await call('/api/generations', { method: 'POST', json: { text: 'Hi.', model: 'qwen3-tts', voice: 'ryan' } })).status, 409);
  await call('/api/models/qwen3-tts/download', { method: 'POST' });
  await until(async () => (await call('/api/state')).body.models.find((m) => m.id === 'qwen3-tts').ready);
  const text = '\u0414\u043e\u0431\u0440\u044b\u0439 \u0432\u0435\u0447\u0435\u0440. Good evening.';
  const { body } = await call('/api/generations', { method: 'POST', json: { text, model: 'qwen3-tts', voice: 'ryan', speed: 2 } });
  assert.equal(body.generation.where, 'server');
  const g = await until(async () => {
    const x = (await call(`/api/generations/${body.generation.id}`)).body.generation;
    return x.status !== 'synthesizing' && x;
  });
  assert.equal(g.status, 'done', g.error);
  assert.deepEqual(acquired.find((a) => a.engine === 'audio'), { engine: 'audio', model: 'Qwen/model.bin' });
  assert.deepEqual(speech.map((s) => [s.model, s.options.voice_id, s.options.language]), [['qwen', 'ryan', 'ru'], ['qwen', 'ryan', 'en']]);
  // Speed 2 is applied afterwards: two half-second sentences become a quarter second each.
  assert.ok(Math.abs(g.duration - (0.5 + 0.15)) < 0.02, String(g.duration));

  // The idle model leaves the graphics memory; the next text loads it again.
  await until(() => released.length);
  assert.deepEqual(released, [{ engine: 'audio', model: 'Qwen/model.bin' }]);
  const again = (await call('/api/generations', { method: 'POST', json: { text: 'Again.', model: 'qwen3-tts', voice: 'ryan' } })).body.generation;
  await until(async () => (await call(`/api/generations/${again.id}`)).body.generation.status === 'done');
  assert.equal(acquired.filter((a) => a.engine === 'audio').length, 2);
  assert.equal((await call(`/api/generations/${again.id}`, { method: 'DELETE' })).status, 200);
});

test('History lists the generations; the media library gets the full file', async () => {
  const list = (await call('/api/generations')).body;
  assert.equal(list.total, 2);
  assert.equal(list.items[0].model, 'qwen3-tts');
  assert.equal(list.items[0].text, undefined);
  const id = list.items[1].id;
  assert.equal((await call(`/api/generations/${id}/media`, { method: 'POST' })).status, 403);
  signedIn = true;
  const sent = await call(`/api/generations/${id}/media`, { method: 'POST' });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.generation.media.assetId, 'asset-1');
  assert.equal(media[0].auth, 'Bearer media-token');
  assert.match(media[0].body.filename, /^voice-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}\.wav$/);
  assert.equal(media[2].body.metadata.voice, 'Aigul');
  assert.equal((await call(`/api/generations/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call(`/api/generations/${id}`)).status, 404);
  assert.equal((await call('/api/generations')).body.total, 1);
});

test('transcription runs on whisper.cpp with the chosen model file', async () => {
  const wav = encodeWav(tone(1.2, 16000), 16000);
  assert.equal((await call('/api/transcribe?model=whisper-base', { method: 'POST', raw: wav })).status, 409);
  await call('/api/models/whisper-base/download', { method: 'POST' });
  await until(async () => (await call('/api/state')).body.models.find((m) => m.id === 'whisper-base').ready);
  assert.equal((await call('/api/transcribe?model=whisper-base', { method: 'POST', raw: encodeWav(tone(1), 24000) })).status, 400);
  assert.equal((await call('/api/transcribe?model=whisper-base&language=xx', { method: 'POST', raw: wav })).status, 400);
  const r = await call('/api/transcribe?model=whisper-base&language=en', { method: 'POST', raw: wav });
  assert.equal(r.status, 200);
  assert.equal(r.body.text, 'Hello there.');
  assert.ok(Math.abs(r.body.duration - 1.2) < 0.01);
  assert.deepEqual(acquired.find((a) => a.engine === 'whisper'), { engine: 'whisper', model: 'ggml-tiny.bin' });
  assert.deepEqual(inference[0], { auth: 'Bearer whisper-key', size: inference[0].size, verbose: true });
});
