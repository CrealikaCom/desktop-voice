// Runs the service without Crealika Desktop, for working on the page in a browser:
//   node scripts/dev.js [--home <dir>] [--whisper <whisper-server>] [--audio <url of an audiocpp_server>]
// A small stand-in for the host API answers the backend: a guest session, preferences in memory, the
// engines given on the command line. It prints the address to open (it sets the launch cookie).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : null;
};
const home = path.resolve(arg('home') ?? path.join(os.tmpdir(), 'crealika-voice-dev'));
const whisperServer = arg('whisper');
const audioUrl = arg('audio');
const dirs = { data: path.join(home, 'data', 'voice'), output: path.join(home, 'output', 'voice'), models: path.join(home, 'models') };
for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true });

const token = randomBytes(16).toString('hex');
const secret = randomBytes(16).toString('hex');
let prefs = { locale: 'en', theme: 'system' };
const whisper = new Map();

function startWhisper(model) {
  if (!whisper.has(model)) {
    whisper.set(model, new Promise((resolve, reject) => {
      const key = randomBytes(16).toString('hex');
      const srv = http.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => {
          const child = spawn(whisperServer, ['--host', '127.0.0.1', '--port', String(port), '--api-key', key, '-m', path.join(dirs.models, 'whisper', model)], { stdio: 'inherit' });
          process.on('exit', () => child.kill());
          const url = `http://127.0.0.1:${port}`;
          const wait = async (n) => {
            try {
              if ((await fetch(`${url}/health`)).ok) return resolve({ url, apiKey: key });
            } catch {
              // not yet
            }
            if (n > 120) return reject(new Error('whisper-server did not start'));
            setTimeout(() => wait(n + 1), 500);
          };
          wait(0);
        });
      });
    }));
  }
  return whisper.get(model);
}

const host = http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') : {};
  const url = new URL(req.url, 'http://host');
  if (url.pathname === '/v1/session') return send(200, { mode: 'guest', user: null, resources: [] });
  if (url.pathname === '/v1/token') return send(401, { error: 'signed_out' });
  if (url.pathname === '/v1/preferences') {
    if (req.method === 'PUT') prefs = { ...prefs, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v)) };
    return send(200, prefs);
  }
  if (url.pathname === '/v1/services') return send(200, { services: [{ id: 'voice', name: 'Voice', installed: true, running: true, current: true }] });
  if (url.pathname === '/v1/engines') {
    return send(200, {
      engines: [
        { id: 'whisper', name: 'whisper.cpp', version: 'dev', accel: 'cpu', installed: Boolean(whisperServer), running: whisper.size > 0, models: path.join(dirs.models, 'whisper') },
        { id: 'audio', name: 'audio.cpp', version: 'dev', accel: 'vulkan', installed: Boolean(audioUrl), running: Boolean(audioUrl), models: path.join(dirs.models, 'audio') },
      ],
      external: [],
    });
  }
  if (url.pathname === '/v1/engines/whisper/acquire') {
    if (!whisperServer) return send(409, { error: 'not_installed', message: 'start dev.js with --whisper' });
    try {
      return send(200, await startWhisper(body.model));
    } catch (err) {
      return send(503, { error: 'start_failed', message: err.message });
    }
  }
  if (url.pathname === '/v1/engines/audio/acquire') {
    if (!audioUrl) return send(409, { error: 'not_installed', message: 'start dev.js with --audio' });
    return send(200, { url: audioUrl, apiKey: null });
  }
  if (/^\/v1\/engines\/[a-z]+\/release$/.test(url.pathname)) return send(200, { ok: true });
  return send(404, { error: 'not_found' });
});
await new Promise((r) => host.listen(0, '127.0.0.1', r));

const backend = spawn(process.execPath, [path.join(root, 'server.js')], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    ...process.env,
    CREALIKA_SERVICE_ID: 'voice',
    CREALIKA_HOME: home,
    CREALIKA_DATA_DIR: dirs.data,
    CREALIKA_OUTPUT_DIR: dirs.output,
    CREALIKA_MODELS_DIR: dirs.models,
    CREALIKA_CACHE_DIR: path.join(home, 'cache'),
    CREALIKA_LAUNCHER_URL: `http://127.0.0.1:${host.address().port}`,
    CREALIKA_LAUNCHER_TOKEN: token,
    CREALIKA_SERVICE_SECRET: secret,
    ...(audioUrl ? { CREALIKA_VOICE_AUDIO_URL: audioUrl } : {}),
  },
});
backend.stdout.on('data', (chunk) => {
  const text = String(chunk);
  process.stdout.write(text);
  const m = /CREALIKA_READY (\{.*\})/.exec(text);
  if (m) console.log(`\nOpen http://127.0.0.1:${JSON.parse(m[1]).port}/crealika/launch?secret=${secret}\n(home ${home})`);
});
backend.on('exit', (code) => process.exit(code ?? 0));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => backend.kill('SIGTERM'));
