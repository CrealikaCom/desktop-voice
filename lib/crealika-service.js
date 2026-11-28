// Crealika Desktop service glue.
// A new service copies this file as is; later it will become a shared package.
//
// - reads the environment set by the host (paths, host API address and token);
// - listens on 127.0.0.1 on a free port and reports readiness to the host;
// - only lets its own window in: launch secret cookie, Host and Origin checks.
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COOKIE = 'crealika_launch';

export function readEnv(env = process.env) {
  const need = ['CREALIKA_SERVICE_ID', 'CREALIKA_DATA_DIR', 'CREALIKA_OUTPUT_DIR', 'CREALIKA_SERVICE_SECRET'];
  const missing = need.filter((k) => !env[k]);
  if (missing.length) throw new Error(`the service is started by Crealika Desktop; missing variables: ${missing.join(', ')}`);
  return {
    serviceId: env.CREALIKA_SERVICE_ID,
    home: env.CREALIKA_HOME,
    dataDir: env.CREALIKA_DATA_DIR,
    outputDir: env.CREALIKA_OUTPUT_DIR,
    modelsDir: env.CREALIKA_MODELS_DIR,
    enginesDir: env.CREALIKA_ENGINES_DIR,
    cacheDir: env.CREALIKA_CACHE_DIR,
    launcherUrl: env.CREALIKA_LAUNCHER_URL,
    launcherToken: env.CREALIKA_LAUNCHER_TOKEN,
    secret: env.CREALIKA_SERVICE_SECRET,
  };
}

// Request to the host API: Crealika ID session, paths and so on.
export async function launcherGet(cfg, pathname) {
  if (!cfg.launcherUrl) throw new Error('CREALIKA_LAUNCHER_URL is not set');
  const res = await fetch(new URL(pathname, cfg.launcherUrl), {
    headers: { authorization: `Bearer ${cfg.launcherToken}` },
  });
  if (!res.ok) throw new Error(`host API ${pathname}: HTTP ${res.status}`);
  return res.json();
}

// Interface preferences shared by every Crealika Desktop app: { locale, theme }.
export async function preferences(cfg) {
  return launcherGet(cfg, '/v1/preferences');
}

export async function setPreferences(cfg, value) {
  const res = await fetch(new URL('/v1/preferences', cfg.launcherUrl), {
    method: 'PUT',
    headers: { authorization: `Bearer ${cfg.launcherToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ locale: value?.locale, theme: value?.theme }),
  });
  if (!res.ok) throw new Error(`host API /v1/preferences: HTTP ${res.status}`);
  return res.json();
}

// <meta> for crealika-prefs.js: the page gets the theme before its first paint.
export function preferencesMeta(prefs) {
  const content = JSON.stringify({ locale: prefs.locale, theme: prefs.theme }).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return `<meta name="crealika-preferences" content="${content}">`;
}

// Crealika UI core, vendored in vendor/crealika-ui-core, is served under /crealika-ui-core/.
const CORE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'crealika-ui-core');
const TYPES = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2',
};

/** Serves a file of the UI core; returns false when the path is not under /crealika-ui-core/. */
export async function serveUiCore(res, pathname) {
  if (!pathname.startsWith('/crealika-ui-core/')) return false;
  const file = path.resolve(CORE_DIR, decodeURIComponent(pathname.slice('/crealika-ui-core/'.length)));
  const type = TYPES[path.extname(file)];
  if (!file.startsWith(CORE_DIR + path.sep) || !type) {
    sendText(res, 404, 'not found');
    return true;
  }
  try {
    const body = await fs.readFile(file);
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(body);
  } catch {
    sendText(res, 404, 'not found');
  }
  return true;
}

// Access token of the signed-in user. Without a resource it is the Crealika ID token; with a
// Crealika service address from the session's `resources` it is a token that only that service
// accepts. Returns null when nobody is signed in, the sign-in has expired or has no access to
// the service; throws when Crealika ID cannot be reached. Send it only to that service.
export async function accessToken(cfg, resource) {
  const url = new URL('/v1/token', cfg.launcherUrl);
  if (resource) url.searchParams.set('resource', resource);
  const res = await fetch(url, { headers: { authorization: `Bearer ${cfg.launcherToken}` } });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`host API /v1/token: HTTP ${res.status}`);
  return res.json();
}

// Shared engines. listEngines: what is installed and running, plus engines the user runs
// themselves (Ollama, LM Studio, ComfyUI). acquireEngine starts the engine, or joins the running
// one, and returns { url, apiKey, version, accel, models }; the engine must be listed in "engines"
// of the manifest. Send the key only to that url and never to the page. The engine stays up while
// any service holds it; the host releases it when the service exits, or call releaseEngine.
export async function listEngines(cfg) {
  return launcherGet(cfg, '/v1/engines');
}

export class EngineUnavailable extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Engines that run one model per process (whisper.cpp) take { model }: a file inside their models folder.
export async function acquireEngine(cfg, id, options) {
  const res = await fetch(new URL(`/v1/engines/${encodeURIComponent(id)}/acquire`, cfg.launcherUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.launcherToken}`, ...(options ? { 'content-type': 'application/json' } : {}) },
    body: options ? JSON.stringify(options) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new EngineUnavailable(body.error ?? 'error', body.message ?? `host API: HTTP ${res.status}`);
  return body;
}

// With { model }, releases only that model's instance; without, all of this engine.
export async function releaseEngine(cfg, id, options) {
  const res = await fetch(new URL(`/v1/engines/${encodeURIComponent(id)}/release`, cfg.launcherUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.launcherToken}`, ...(options ? { 'content-type': 'application/json' } : {}) },
    body: options ? JSON.stringify(options) : undefined,
  });
  await res.body?.cancel();
}

// Other Crealika Desktop services, for the switcher in the header. listServices returns
// [{ id, name, description, installed, running, current }]; openService focuses a running
// service, starts an installed one, or shows it in the launcher, and returns 'focused',
// 'started' or 'launcher'.
export async function listServices(cfg) {
  return (await launcherGet(cfg, '/v1/services')).services;
}

export async function openService(cfg, id) {
  const res = await fetch(new URL(`/v1/services/${encodeURIComponent(id)}/open`, cfg.launcherUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.launcherToken}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? `host API: HTTP ${res.status}`);
  return body.result;
}

// The switcher's routes for the page: GET /api/services and POST /api/services/<id>/open.
// Returns true when it answered the request.
export async function servicesRoute(cfg, req, res, url) {
  if (url.pathname === '/api/services' && req.method === 'GET') {
    sendJson(res, 200, { services: await listServices(cfg) });
    return true;
  }
  const open = /^\/api\/services\/([a-z][a-z0-9-]{1,31})\/open$/.exec(url.pathname);
  if (open && req.method === 'POST') {
    try {
      sendJson(res, 200, { result: await openService(cfg, open[1]) });
    } catch (err) {
      sendJson(res, 502, { error: 'open_failed', message: String(err.message ?? err) });
    }
    return true;
  }
  return false;
}

// handler(req, res, url) only receives requests from the service window.
export function serve(cfg, handler) {
  const secret = Buffer.from(cfg.secret);
  let origin = null;

  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== new URL(origin).host) return sendText(res, 421, 'wrong host');
      const url = new URL(req.url, origin);
      if (url.pathname === '/crealika/launch') {
        if (!sameSecret(secret, url.searchParams.get('secret'))) return sendText(res, 403, 'forbidden');
        res.writeHead(303, {
          location: '/',
          'set-cookie': `${COOKIE}=${cfg.secret}; Path=/; HttpOnly; SameSite=Strict`,
        });
        return res.end();
      }
      if (!sameSecret(secret, readCookie(req.headers.cookie, COOKIE))) return sendText(res, 403, 'forbidden');
      if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== origin) {
        return sendText(res, 403, 'bad origin');
      }
      await handler(req, res, url);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal', message: String(err.message ?? err) });
      else res.end();
    }
  });

  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    origin = `http://127.0.0.1:${port}`;
    console.log(`CREALIKA_READY ${JSON.stringify({ port })}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

export function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

export async function readJson(req, limit = 1 << 20) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('request body is too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function sameSecret(expected, got) {
  if (typeof got !== 'string') return false;
  const b = Buffer.from(got);
  return b.length === expected.length && timingSafeEqual(b, expected);
}

function readCookie(header, name) {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
