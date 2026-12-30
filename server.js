// Crealika Desktop Voice: speech synthesis and transcription on this computer.
//
// Silero (Russian) and Kokoro (English, faster-kokoro) come with the service and are downloaded on the first
// start. Without a real graphics card the page synthesizes them itself (ONNX Runtime Web, WASM); with
// one the backend does, on onnxruntime-node. Qwen3-TTS and Higgs Audio v3 are installed on the Models
// tab and run on the shared audio.cpp engine; transcription runs on the shared whisper.cpp engine.
// Results are kept in the output directory and, for a signed-in user, can be sent to the media library.
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accessToken, acquireEngine, EngineUnavailable, launcherGet, listEngines, preferences, preferencesMeta, readEnv, readJson,
  releaseEngine, sendJson, sendText, serve, servicesRoute, serveUiCore, setPreferences,
} from './lib/crealika-service.js';
import { PITCH, SPEED } from './public/audio/dsp.js';
import { hasStress } from './public/text/stress.js';
import { AudioEngineError, createAudioEngine } from './src/audiocpp.js';
import { CollectionError, createCollections } from './src/collections.js';
import { createCustomVoices, VOICE_LIMITS, VoiceError } from './src/custom-voices.js';
import { createGenerations, createRunner, GenerationError, LIMITS, summary } from './src/generations.js';
import { detectGpu } from './src/gpu.js';
import { MediaError, mediaUrl, uploadFile } from './src/media.js';
import { createModels, ModelsError } from './src/models.js';
import { createRuntime } from './src/runtime.js';
import { createStressModels } from './src/stress-models.js';
import { createSynth, SynthError } from './src/synth.js';
import { createTranscriber, LANGUAGES, MAX_BYTES, TranscribeError } from './src/transcribe.js';

const cfg = readEnv();
const here = path.dirname(fileURLToPath(import.meta.url));
// CREALIKA_VOICE_CATALOG: another models.json, for trying other model files during development.
const catalog = JSON.parse(await fs.readFile(process.env.CREALIKA_VOICE_CATALOG || path.join(here, 'models.json'), 'utf8'));
const modelsRoot = cfg.modelsDir ?? path.join(cfg.home, 'models');
const models = createModels({
  catalog,
  roots: { models: modelsRoot, runtime: path.join(cfg.dataDir, 'runtime') },
  stateFile: path.join(cfg.dataDir, 'models-verified.json'),
});
const collections = createCollections({ catalog: catalog.collections, modelsDir: modelsRoot, dataDir: cfg.dataDir, host: process.env.CREALIKA_VOICE_DATASETS_URL });
const runtime = createRuntime({ models });
const gpu = await detectGpu();

// Settings of this computer: where Silero and Kokoro run (auto, gpu, window).
const SETTINGS_FILE = path.join(cfg.dataDir, 'settings.json');
const RUN_ON = ['auto', 'gpu', 'window'];
let settings = { runOn: 'auto' };
try {
  settings = { ...settings, ...JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8')) };
} catch {
  // defaults
}
const gpuWanted = () => settings.runOn === 'gpu' || (settings.runOn === 'auto' && gpu.real);

const held = new Set();
const acquire = (engine) => async (model) => {
  const e = await acquireEngine(cfg, engine, { model });
  held.add(engine);
  return e;
};

// The audio.cpp models take gigabytes of graphics memory, so only the one in use stays loaded, and it
// is released after a few idle minutes.
const AUDIO_IDLE_MS = Number(process.env.CREALIKA_VOICE_ENGINE_IDLE_MS) || 5 * 60_000;
let audioModel = null;
let audioUsedAt = 0;
async function releaseAudio() {
  const model = audioModel;
  if (!model) return;
  audioModel = null;
  audio.forget(model);
  held.delete('audio');
  await releaseEngine(cfg, 'audio', { model }).catch((err) => console.error(err));
}
const audio = createAudioEngine({
  acquire: async (model) => {
    if (audioModel !== model) await releaseAudio();
    const e = await acquire('audio')(model);
    audioModel = model;
    audioUsedAt = Date.now();
    return e;
  },
});
setInterval(() => {
  if (runner.busy()) audioUsedAt = Date.now();
  else if (Date.now() - audioUsedAt > AUDIO_IDLE_MS) {
    releaseAudio();
    synth.releaseEnhancers().catch((err) => console.error(err));
  }
}, Math.min(15_000, AUDIO_IDLE_MS / 2)).unref();
const customVoices = createCustomVoices({ dataDir: cfg.dataDir });
const stressModels = createStressModels({ catalog, models });
const synth = createSynth({ catalog, models, runtime, audio, prefersGpu: async () => gpuWanted(), higgsDir: path.join(here, 'voices', 'higgs'), customVoices, stressModels });
const generations = createGenerations({ dataDir: cfg.dataDir, outputDir: cfg.outputDir });
const runner = createRunner({ synth, generations });
const transcriber = createTranscriber({ acquire: acquire('whisper') });

const modelById = (id) => catalog.models.find((m) => m.id === id);
const isEnhancer = (id) => catalog.models.some((m) => m.enhancer === id);
const AUDIO_MODELS = catalog.models.filter((m) => m.kind === 'tts' && m.runs === 'audio').map((m) => m.id);

// The bundled models download by themselves; the runtime too, when the backend will need it.
async function wantRuntime() {
  if (gpuWanted()) return true;
  for (const { id } of catalog.models) if ((AUDIO_MODELS.includes(id) || isEnhancer(id)) && (await models.ready(id))) return true;
  return false;
}
const wantsRuntime = () => models.has('onnxruntime');
// The backend path: the runtime, and the full-precision models it uses when there is a graphics card.
function downloadBackend() {
  models.download('onnxruntime');
  if (gpuWanted()) for (const m of catalog.models) if (m.gpuModel) models.download(m.gpuModel);
}
models.onReady(async (id) => {
  if ((AUDIO_MODELS.includes(id) || isEnhancer(id)) && wantsRuntime()) models.download('onnxruntime');
  // The small adapter for stress marks comes along, so that marks work without the internet later.
  if (modelById(id)?.stress) models.download(modelById(id).stress.adapter);
});
for (const m of catalog.models) if (m.bundled && !(await models.ready(m.id))) models.download(m.id);
if (wantsRuntime() && (await wantRuntime())) downloadBackend();
for (const m of catalog.models) if (m.stress && (await models.ready(m.id))) models.download(m.stress.adapter);

// Backend generations interrupted by a closed service continue; page generations wait for the page.
for (const g of await generations.interrupted()) {
  if (g.where === 'server') runner.start(g.id).catch(() => {});
}

// Where a generation with this model runs: 'server' or 'client' (the page). The sound is enhanced on the
// backend, before the pitch is changed, so an enhanced text is read there from the start.
async function whereFor(id, enhanced) {
  const m = modelById(id);
  if (m.runs === 'audio' || enhanced) return 'server';
  return gpuWanted() && (await runtime.ready()) ? 'server' : 'client';
}

async function engineStatus() {
  const list = (await listEngines(cfg).catch(() => ({ engines: [] }))).engines ?? [];
  const pick = (id) => {
    const e = list.find((x) => x.id === id);
    return e ? { installed: e.installed, version: e.version, accel: e.accel, running: e.running, held: held.has(id) } : null;
  };
  return { audio: pick('audio'), whisper: pick('whisper') };
}

async function modelList() {
  const st = await models.status();
  const byId = new Map(st.items.map((x) => [x.id, x]));
  return {
    models: await Promise.all(catalog.models.map(async (m) => ({
      id: m.id,
      name: m.name,
      kind: m.kind,
      runs: m.runs,
      bundled: Boolean(m.bundled),
      languages: m.languages ?? [],
      summary: m.summary,
      license: m.license,
      nonCommercial: Boolean(m.nonCommercial),
      cloning: Boolean(m.cloning),
      controlTags: Boolean(m.controlTags),
      enhancer: m.enhancer ?? null,
      source: m.source,
      dir: models.dirOf(m.id),
      ...byId.get(m.id),
      stress: await stressModels.status(m.id),
    }))),
    runtime: byId.get('onnxruntime') ?? null,
    download: st.download,
    queue: st.queue,
  };
}

// Pages and modules: everything under public/ by extension.
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.bin': 'application/octet-stream',
  '.onnx': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};
// The page is cross-origin isolated, so ONNX Runtime Web may use several WASM threads.
const ISOLATION = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'same-origin' };
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'";
const PUBLIC = path.join(here, 'public');

async function servePublic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const file = path.resolve(PUBLIC, rel);
  const type = TYPES[path.extname(file)];
  if (!file.startsWith(PUBLIC + path.sep) || !type) return false;
  let body = await fs.readFile(file).catch(() => null);
  if (!body) return false;
  // The page gets the shared theme before its first paint.
  if (rel === 'index.html') body = String(body).replace('<!--preferences-->', preferencesMeta(await preferences(cfg)));
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', 'content-security-policy': CSP, ...ISOLATION });
  res.end(body);
  return true;
}

// Model files the page loads for its own synthesis (Silero and Kokoro only, files of the catalog only).
async function serveModelFile(req, res, id, rel) {
  const m = modelById(id);
  if (!m || m.runs !== 'onnx' || !m.files.some(([f]) => f === rel)) return sendText(res, 404, 'not found');
  if (!(await models.ready(id))) return sendText(res, 409, 'not downloaded');
  const file = path.join(models.dirOf(id), ...rel.split('/'));
  const st = await fs.stat(file);
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    'content-length': st.size,
    'cache-control': 'private, max-age=31536000, immutable',
    ...ISOLATION,
  });
  createReadStream(file).pipe(res);
}

// An audio file with Range support, so the player can seek.
async function serveAudio(req, res, file, { name = null, type = 'audio/wav' } = {}) {
  const st = await fs.stat(file).catch(() => null);
  if (!st) return sendText(res, 404, 'not found');
  const headers = {
    'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-cache', ...ISOLATION,
    ...(name ? { 'content-disposition': `attachment; filename="${name}"` } : {}),
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, st.size - 1);
    if (start > end) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  return createReadStream(file).pipe(res);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new GenerationError(413, 'too_large', 'The file is too large');
    chunks.push(c);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const fileName = (g) => `voice-${g.createdAt.slice(0, 10)}-${g.id.slice(0, 6)}.wav`;

const engineMessage = (err, engine) => (err.code === 'not_installed' ? `Install ${engine} in Crealika Desktop, Engines` : err.message);

// The demo is made in the background: the page asks for the list of voices until it is ready. While a text
// is being read the voice is saved without a demo, and the page offers to make it later.
function startDemo(voice) {
  runner.runTask(voice.id, async (signal) => customVoices.makeDemo(voice.id, await synth.engine(voice.model, { stress: hasStress(voice.demoText), signal }), { signal }).catch(async (err) => {
    if (signal.aborted) return;
    console.error(err);
    await customVoices.failDemo(voice.id, err instanceof EngineUnavailable ? engineMessage(err, 'audio.cpp') : String(err.message ?? err));
  })).catch((err) => console.error(err));
}
// A voice that is reading a text keeps its files until the text is done.
async function needVoiceFree(id) {
  const reading = runner.current();
  if (reading && (await generations.get(reading)).voice === id) throw new VoiceError(409, 'busy', 'This voice is reading a text; wait for it or stop it');
}
const voiceView = (v) => ({ ...v, demo: { ...v.demo, making: runner.task() === v.id } });

// The voice form: multipart with `voice` (JSON) and, for a new recording, `recording` (WAV).
async function readVoiceForm(req) {
  const bytes = await readBody(req, VOICE_LIMITS.recordingBytes + (64 << 10));
  try {
    const form = await new Response(bytes, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
    const recording = form.get('recording');
    return {
      fields: JSON.parse(form.get('voice')) ?? {},
      recording: recording instanceof File ? new Uint8Array(await recording.arrayBuffer()) : null,
      fileName: recording instanceof File ? recording.name : null,
    };
  } catch {
    throw new VoiceError(400, 'bad_voice', 'The voice form is damaged');
  }
}

serve(cfg, async (req, res, url) => {
  try {
    await route(req, res, url);
  } catch (err) {
    if (err instanceof GenerationError || err instanceof MediaError || err instanceof TranscribeError || err instanceof VoiceError || err instanceof CollectionError) {
      return sendJson(res, err.status, { error: err.code, message: err.message });
    }
    if (err instanceof ModelsError) return sendJson(res, err.code === 'unknown_model' ? 404 : 409, { error: err.code, message: err.message });
    if (err instanceof SynthError) return sendJson(res, err.code === 'unknown_model' ? 404 : 409, { error: err.code, message: err.message });
    if (err instanceof AudioEngineError) return sendJson(res, 502, { error: err.code, message: err.message });
    if (err instanceof EngineUnavailable) {
      const engine = url.pathname.startsWith('/api/transcribe') ? 'whisper.cpp' : 'audio.cpp';
      return sendJson(res, err.code === 'not_installed' ? 409 : 503, { error: err.code, message: engineMessage(err, engine) });
    }
    throw err;
  }
});

async function route(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  if (method === 'GET' && (await serveUiCore(res, pathname))) return;
  if (await servicesRoute(cfg, req, res, url)) return;

  let m = /^\/models\/([a-z0-9.-]+)\/(.+)$/.exec(pathname);
  if (m && method === 'GET') return serveModelFile(req, res, m[1], decodeURIComponent(m[2]));

  if (pathname === '/api/state' && method === 'GET') {
    const [session, prefs, list, engines, sets] = await Promise.all([launcherGet(cfg, '/v1/session'), preferences(cfg), modelList(), engineStatus(), collections.status()]);
    return sendJson(res, 200, {
      user: session.user ? { sub: session.user.sub, username: session.user.username ?? null } : null,
      media: Boolean(mediaUrl(session)),
      preferences: prefs,
      gpu: { real: gpu.real, cards: gpu.cards.map((c) => c.vendor) },
      settings,
      backendSynthesis: gpuWanted() && Boolean(list.runtime?.ready),
      ...list,
      collections: sets,
      engines,
      limits: { textChars: LIMITS.textChars, speed: SPEED, pitch: PITCH, transcribeBytes: MAX_BYTES },
      languages: LANGUAGES,
      running: runner.current(),
      outputDir: cfg.outputDir,
    });
  }
  if (pathname === '/api/preferences' && method === 'PUT') {
    return sendJson(res, 200, await setPreferences(cfg, await readJson(req)));
  }
  if (pathname === '/api/settings' && method === 'PUT') {
    const body = await readJson(req);
    if (!RUN_ON.includes(body.runOn)) return sendJson(res, 400, { error: 'bad_settings', message: `runOn is one of ${RUN_ON.join(', ')}` });
    settings = { ...settings, runOn: body.runOn };
    await fs.mkdir(cfg.dataDir, { recursive: true });
    await fs.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2));
    if (wantsRuntime() && (await wantRuntime())) downloadBackend();
    return sendJson(res, 200, { settings });
  }

  m = /^\/api\/models\/([a-z0-9.-]+)\/(voices|download|cancel)$/.exec(pathname);
  if (m && m[2] === 'voices' && method === 'GET') return sendJson(res, 200, { voices: await synth.voices(m[1]) });
  if (m && m[2] === 'download' && method === 'POST') {
    models.download(m[1]);
    return sendJson(res, 202, await modelList());
  }
  if (m && m[2] === 'cancel' && method === 'POST') {
    await models.cancel(m[1]);
    return sendJson(res, 200, await modelList());
  }
  m = /^\/api\/models\/([a-z0-9.-]+)$/.exec(pathname);
  if (m && method === 'DELETE') {
    const item = modelById(m[1]);
    if (!item || item.bundled) return sendJson(res, 409, { error: 'bundled', message: 'This model comes with Voice' });
    if (isEnhancer(m[1])) {
      runner.needFree();
      await synth.releaseEnhancers();
    }
    await stressModels.remove(m[1]);
    await models.remove(m[1]);
    return sendJson(res, 200, await modelList());
  }

  m = /^\/api\/collections\/([a-z0-9-]+)(?:\/(download|cancel|voices))?$/.exec(pathname);
  if (m) {
    const [, id, rest] = m;
    if (rest === 'voices' && method === 'GET') {
      const q = url.searchParams;
      const int = (name, fallback, max) => Math.min(max, Math.max(0, Number.parseInt(q.get(name) ?? '', 10) || fallback));
      return sendJson(res, 200, await collections.voices(id, {
        q: (q.get('q') ?? '').slice(0, 200), gender: q.get('gender') ?? '', age: q.get('age') ?? '', delivery: q.get('delivery') ?? '', offset: int('offset', 0, 1e6), limit: int('limit', 50, 200),
      }));
    }
    if (rest === 'download' && method === 'POST') collections.download(id);
    else if (rest === 'cancel' && method === 'POST') await collections.cancel(id);
    else if (!rest && method === 'DELETE') await collections.remove(id);
    else return sendText(res, 405, 'method not allowed');
    return sendJson(res, 200, { collections: await collections.status() });
  }
  m = /^\/api\/collections\/([a-z0-9-]+)\/voices\/([^/]+)\/audio$/.exec(pathname);
  if (m && method === 'GET') {
    const { file, type } = await collections.clip(m[1], decodeURIComponent(m[2]));
    return serveAudio(req, res, file, { type });
  }

  if (pathname === '/api/voices' && method === 'GET') {
    return sendJson(res, 200, { voices: (await customVoices.list(url.searchParams.get('model'))).map(voiceView) });
  }
  if (pathname === '/api/voices' && method === 'POST') {
    const model = modelById(url.searchParams.get('model') ?? '');
    if (!model?.cloning) return sendJson(res, 404, { error: 'unknown_model', message: 'This model does not support custom voices' });
    const { fields, recording, fileName: name } = await readVoiceForm(req);
    if (!(await models.ready(model.id))) return sendJson(res, 409, { error: 'not_ready', message: `${model.name} is not downloaded yet` });
    const voice = await customVoices.create(model.id, fields, recording, name);
    if (!voice.demo.ready && !runner.busy()) startDemo(voice);
    return sendJson(res, 201, { voice: voiceView(voice) });
  }
  // Reads the demo text with the voice of the form, which is not saved. The page applies speed and pitch.
  if (pathname === '/api/voices/trial' && method === 'POST') {
    const model = modelById(url.searchParams.get('model') ?? '');
    if (!model?.cloning) return sendJson(res, 404, { error: 'unknown_model', message: 'This model does not support custom voices' });
    const { fields, recording } = await readVoiceForm(req);
    if (!(await models.ready(model.id))) return sendJson(res, 409, { error: 'not_ready', message: `${model.name} is not downloaded yet` });
    const trial = await customVoices.trial(model.id, fields, recording, url.searchParams.get('voice'));
    const task = `trial-${randomBytes(6).toString('hex')}`;
    // Stopped on the page, or the page is closed.
    res.on('close', () => runner.stopTask(task));
    if (res.destroyed) return;
    const audio = await runner.runTask(task, (signal) => trial.read(
      (voice) => synth.engine(model.id, { stress: hasStress(trial.fields.demoText), signal, trial: voice }), { signal },
    )).catch((err) => {
      if (!res.destroyed) throw err;
    });
    if (!audio) return;
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': audio.length, 'cache-control': 'no-store', ...ISOLATION });
    return res.end(audio);
  }
  m = /^\/api\/voices\/(custom-[0-9a-f]{12})(?:\/(demo|recording))?$/.exec(pathname);
  if (m) {
    const [, id, rest] = m;
    const voice = await customVoices.get(id);
    if (rest && method === 'GET') return serveAudio(req, res, customVoices.file(id, rest));
    if (rest === 'demo' && method === 'POST') {
      startDemo(voice);
      return sendJson(res, 202, { voice: voiceView(voice) });
    }
    if (!rest && method === 'PUT') {
      const { fields, recording, fileName: name } = await readVoiceForm(req);
      if (runner.task() === id) runner.needFree();
      await needVoiceFree(id);
      const saved = await customVoices.update(id, fields, recording, name);
      if (!saved.demo.ready && !runner.busy()) startDemo(saved);
      return sendJson(res, 200, { voice: voiceView(saved) });
    }
    if (!rest && method === 'DELETE') {
      await needVoiceFree(id);
      await runner.stopTask(id);
      await customVoices.remove(id);
      return sendJson(res, 200, { ok: true });
    }
  }

  if (pathname === '/api/generations' && method === 'POST') {
    const body = await readJson(req, LIMITS.textChars * 4 + 4096);
    const model = modelById(body.model);
    if (!model || model.kind !== 'tts') return sendJson(res, 404, { error: 'unknown_model', message: 'Choose a speech model' });
    if (!(await models.ready(model.id))) return sendJson(res, 409, { error: 'not_ready', message: `${model.name} is not downloaded yet` });
    const voices = await synth.voices(model.id);
    const voice = voices.find((v) => v.id === body.voice);
    if (!voice) return sendJson(res, 400, { error: 'unknown_voice', message: 'Choose a voice' });
    const enhanced = body.enhance === true;
    if (enhanced && !(await synth.canEnhance(model.id))) return sendJson(res, 409, { error: 'not_ready', message: 'Sound enhancement is not downloaded yet' });
    const where = await whereFor(model.id, enhanced);
    if (where === 'server') runner.needFree();
    const g = await generations.create({
      text: body.text, model: model.id, modelName: model.name, voice: voice.id, voiceName: voice.name, speed: body.speed, pitch: body.pitch, where, enhanced,
      controlTags: Boolean(model.controlTags),
    });
    if (where === 'server') runner.start(g.id).catch(() => {});
    return sendJson(res, 201, { generation: g });
  }
  if (pathname === '/api/generations' && method === 'GET') {
    const int = (name, fallback, max) => Math.min(max, Math.max(0, Number.parseInt(url.searchParams.get(name) ?? '', 10) || fallback));
    return sendJson(res, 200, { ...(await generations.list({ offset: int('offset', 0, 1e9), limit: int('limit', 30, 200) })), dir: cfg.outputDir });
  }

  m = /^\/api\/generations\/([0-9a-f]{16})(?:\/(.+))?$/.exec(pathname);
  if (m) {
    const [, id, rest = ''] = m;
    if (!rest && method === 'GET') return sendJson(res, 200, { generation: await generations.get(id), running: runner.current() === id, making: runner.current() === id && runner.making() });
    if (!rest && method === 'DELETE') {
      if (runner.current() === id) await runner.cancel(id);
      await generations.remove(id);
      return sendJson(res, 200, { ok: true });
    }
    const s = /^sentences\/(\d+)(\/audio)?$/.exec(rest);
    if (s && !s[2] && method === 'PUT') {
      const prepared = url.searchParams.get('prepared') ?? undefined;
      const g = await generations.putSentence(id, Number(s[1]), await readBody(req, LIMITS.sentenceBytes), { prepared });
      return sendJson(res, 200, { done: g.done, total: g.sentences.length });
    }
    if (s && s[2] && method === 'GET') return serveAudio(req, res, generations.sentenceFile(id, Number(s[1])));
    if (rest === 'finish' && method === 'POST') return sendJson(res, 200, { generation: summary(await generations.finish(id)) });
    if (rest === 'cancel' && method === 'POST') {
      await runner.cancel(id);
      return sendJson(res, 200, { generation: summary(await generations.get(id)) });
    }
    if (rest === 'fail' && method === 'POST') {
      const body = await readJson(req);
      await generations.fail(id, String(body.message ?? 'failed').slice(0, 500));
      return sendJson(res, 200, { ok: true });
    }
    if (rest === 'resume' && method === 'POST') {
      const g = await generations.get(id);
      if (g.status !== 'synthesizing' || g.where !== 'server') return sendJson(res, 409, { error: 'not_resumable', message: 'Nothing to continue' });
      if (runner.current() !== id) runner.start(id).catch(() => {});
      return sendJson(res, 202, { ok: true });
    }
    if (rest === 'audio' && method === 'GET') {
      const g = await generations.get(id);
      return serveAudio(req, res, generations.fullFile(id), { name: url.searchParams.has('download') ? fileName(g) : null });
    }
    if (rest === 'media' && method === 'POST') {
      const g = await generations.get(id);
      if (g.status !== 'done') return sendJson(res, 409, { error: 'not_done', message: 'The audio is not ready yet' });
      const base = mediaUrl(await launcherGet(cfg, '/v1/session'));
      if (!base) throw new MediaError(403, 'no_media', 'Sign in with Crealika ID in Crealika Desktop to use the media library');
      const bytes = await fs.readFile(generations.fullFile(id));
      const asset = await uploadFile({
        base,
        token: () => accessToken(cfg, base),
        bytes,
        filename: fileName(g),
        title: g.title.slice(0, 120),
        metadata: {
          generator: 'Crealika Desktop Voice',
          text: g.text.slice(0, 20000), model: g.modelName, voice: g.voiceName, speed: g.speed, pitch: g.pitch,
          duration: Math.round(g.duration * 10) / 10,
        },
      });
      const updated = await generations.setMedia(id, { assetId: asset.id, at: new Date().toISOString() });
      return sendJson(res, 201, { generation: summary(updated) });
    }
  }

  if (pathname === '/api/transcribe' && method === 'POST') {
    const model = modelById(url.searchParams.get('model') ?? '');
    if (!model || model.kind !== 'asr') return sendJson(res, 404, { error: 'unknown_model', message: 'Choose a transcription model' });
    if (!(await models.ready(model.id))) return sendJson(res, 409, { error: 'not_ready', message: `${model.name} is not downloaded yet` });
    const bytes = await readBody(req, MAX_BYTES);
    const result = await transcriber.transcribe(model.files[0][0], bytes, { language: url.searchParams.get('language') ?? 'auto' });
    return sendJson(res, 200, result);
  }

  if (method === 'GET' && (await servePublic(req, res, pathname))) return;
  return sendText(res, 404, 'not found');
}
