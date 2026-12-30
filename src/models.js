// Model files: which are on disk, and downloading the rest.
//
// Each catalog item (a model, or the ONNX Runtime) is a folder `dir` under its root with files pinned by
// size and SHA-256, downloaded from `base` + file path. Models go to the shared <home>/models directory
// (engine models into the engine's own folder, e.g. models/whisper), so other services can use them.
// A file counts as ready once its SHA-256 matched: the result is kept in the service data directory with
// the file's size and modification time, so files are not hashed again on every start. Downloads resume
// from a .part file next to the target and run one at a time, in the order they were asked for.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ID_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
// addon: files that only add to a model (not listed on the Models tab).
const KINDS = new Set(['tts', 'asr', 'addon', 'runtime']);
const RUNS = new Set(['onnx', 'audio', 'whisper']);

export class ModelsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// https, or http on this computer (development and tests).
function isAllowedUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}

const safeRel = (rel) => {
  const n = path.posix.normalize(rel ?? '');
  return Boolean(rel) && n === rel && !n.startsWith('..') && !path.posix.isAbsolute(n);
};

function validateItem(m, kind) {
  if (!ID_RE.test(m.id ?? '')) throw new Error(`models: bad id ${m.id}`);
  if (!KINDS.has(kind ?? m.kind)) throw new Error(`models: ${m.id} has an unknown kind`);
  if (m.runs && !RUNS.has(m.runs)) throw new Error(`models: ${m.id} runs on an unknown engine`);
  if (!safeRel(m.dir)) throw new Error(`models: bad dir for ${m.id}`);
  if (!isAllowedUrl(m.base) || !m.base.endsWith('/')) throw new Error(`models: ${m.id} needs an https base ending with /`);
  if (!Array.isArray(m.files) || !m.files.length) throw new Error(`models: ${m.id} has no files`);
  for (const [rel, size, sha256] of m.files) {
    if (!safeRel(rel)) throw new Error(`models: bad file ${rel} in ${m.id}`);
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`models: ${m.id} ${rel} needs a size`);
    if (!/^[0-9a-f]{64}$/.test(sha256 ?? '')) throw new Error(`models: ${m.id} ${rel} needs a sha256`);
  }
}

export function validateCatalog(catalog) {
  const ids = new Set();
  for (const m of catalog?.models ?? []) {
    validateItem(m);
    if (ids.has(m.id)) throw new Error(`models: repeated id ${m.id}`);
    ids.add(m.id);
  }
  if (!ids.size) throw new Error('models: no models');
  // The variant of a model that follows stress marks (stress-models.js).
  for (const { id, stress } of catalog.models) {
    if (!stress) continue;
    if (!ids.has(stress.adapter) || !safeRel(stress.file) || !(stress.size > 0) || !/^[0-9a-f]{64}$/.test(stress.sha256 ?? '')) throw new Error(`models: ${id} has a damaged stress entry`);
  }
  // The item that enhances the sound of a model (enhancer.js).
  for (const { id, enhancer } of catalog.models) {
    if (enhancer !== undefined && !ids.has(enhancer)) throw new Error(`models: ${id} has an unknown enhancer`);
  }
  if (catalog.runtime) validateItem(catalog.runtime, 'runtime');
  return catalog;
}

/**
 * roots: { models, runtime } absolute directories. stateFile: where verified files are remembered.
 */
export function createModels({ catalog, roots, stateFile, fetch = globalThis.fetch, now = () => Date.now() }) {
  validateCatalog(catalog);
  const items = new Map(catalog.models.map((m) => [m.id, { ...m, root: roots.models }]));
  if (catalog.runtime) items.set(catalog.runtime.id, { ...catalog.runtime, kind: 'runtime', root: roots.runtime });
  // The record of checked files: read once, then changed only under `writing`, one change at a time,
  // each after re-reading the file (another process may have added to it).
  let verified = null;
  let writing = Promise.resolve();
  // The download running now: { id, file, stage, received, total, controller, done }; then the queue.
  let job = null;
  const queue = [];
  const errors = new Map();

  async function readVerified() {
    try {
      return JSON.parse(await fs.readFile(stateFile, 'utf8'));
    } catch {
      return {};
    }
  }

  function loadVerified() {
    verified ??= readVerified();
    return verified;
  }

  function changeVerified(change) {
    const next = writing.catch(() => {}).then(async () => {
      const v = await readVerified();
      change(v);
      await fs.mkdir(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(v, null, 2));
      await fs.rename(tmp, stateFile);
      verified = Promise.resolve(v);
    });
    writing = next;
    return next;
  }

  const item = (id) => {
    const m = items.get(id);
    if (!m) throw new ModelsError('unknown_model', `unknown model ${id}`);
    return m;
  };
  const dirOf = (m) => path.join(m.root, ...m.dir.split('/'));
  const target = (m, rel) => path.join(dirOf(m), ...rel.split('/'));

  async function fileReady(m, [rel, size, sha256]) {
    const st = await fs.stat(target(m, rel)).catch(() => null);
    if (!st || st.size !== size) return false;
    const v = (await loadVerified())[target(m, rel)];
    return Boolean(v && v.sha256 === sha256 && v.size === st.size && v.mtimeMs === st.mtimeMs);
  }

  async function markVerified(m, [rel, , sha256]) {
    const file = target(m, rel);
    const st = await fs.stat(file);
    await changeVerified((v) => {
      v[file] = { sha256, size: st.size, mtimeMs: st.mtimeMs, at: new Date(now()).toISOString() };
    });
  }

  async function hashFile(file, onBytes) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk);
        onBytes?.(chunk.length);
        cb();
      },
    }));
    return hash.digest('hex');
  }

  async function missing(m) {
    const out = [];
    for (const f of m.files) if (!(await fileReady(m, f))) out.push(f);
    return out;
  }

  // Downloads one file into <target>.part, resuming what is there, checks it and moves it in place.
  async function fetchFile(m, f, j) {
    const { signal } = j.controller;
    const [rel, size, sha256] = f;
    const dest = target(m, rel);
    const part = `${dest}.part`;
    await fs.mkdir(path.dirname(dest), { recursive: true });

    // A complete file that was never checked (copied by hand, or a crash before the record).
    const st = await fs.stat(dest).catch(() => null);
    if (st?.size === size) {
      j.stage = 'checking';
      if ((await hashFile(dest, (n) => { j.received += n; })) === sha256) return markVerified(m, f);
      j.received -= size;
      await fs.rm(dest, { force: true });
    }

    let have = (await fs.stat(part).catch(() => null))?.size ?? 0;
    if (have > size) {
      await fs.rm(part, { force: true });
      have = 0;
    }
    const hash = createHash('sha256');
    if (have) {
      j.stage = 'checking';
      await pipeline(createReadStream(part), new Transform({ transform(c, _e, cb) { hash.update(c); cb(); } }));
    }
    j.received += have;
    j.stage = 'downloading';
    if (have < size) {
      const res = await fetch(m.base + rel, { headers: have ? { range: `bytes=${have}-` } : {}, signal, redirect: 'follow' });
      if (have && res.status === 200) {
        // No range support: start over.
        await res.body?.cancel();
        await fs.rm(part, { force: true });
        j.received -= have;
        return fetchFile(m, f, j);
      }
      if (!(res.ok || res.status === 206) || !res.body) throw new ModelsError('download_failed', `${rel}: HTTP ${res.status}`);
      await pipeline(
        Readable.fromWeb(res.body),
        new Transform({
          transform(chunk, _enc, cb) {
            hash.update(chunk);
            j.received += chunk.length;
            have += chunk.length;
            cb(have > size ? new ModelsError('download_failed', `${rel}: larger than expected`) : null, chunk);
          },
        }),
        createWriteStream(part, { flags: have ? 'a' : 'w' }),
        { signal },
      );
    }
    if (have !== size) throw new ModelsError('download_failed', `${rel}: got ${have} of ${size} bytes`);
    if (hash.digest('hex') !== sha256) {
      await fs.rm(part, { force: true });
      throw new ModelsError('checksum_mismatch', `${rel}: SHA-256 does not match`);
    }
    await fs.rename(part, dest);
    await markVerified(m, f);
  }

  // One item at a time: next() takes the job slot at once (before any await), so a second call
  // cannot start another download meanwhile.
  function next() {
    if (job) return;
    const id = queue.shift();
    if (!id) return;
    const j = { id, file: null, stage: 'checking', received: 0, total: 0, controller: new AbortController() };
    job = j;
    j.done = work(j).finally(() => {
      if (job === j) job = null;
      next();
    });
  }

  async function work(j) {
    const m = item(j.id);
    try {
      const files = await missing(m);
      if (files.length) {
        j.total = files.reduce((n, f) => n + f[1], 0);
        await fs.mkdir(dirOf(m), { recursive: true });
        const { bavail, bsize } = await fs.statfs(dirOf(m));
        // Partly downloaded files already take some of the space; the margin covers that roughly.
        if (bavail * bsize < j.total + 5e8) {
          throw new ModelsError('no_space', `${(j.total / 1e9).toFixed(1)} GB are needed in ${dirOf(m)}, ${(bavail * bsize / 1e9).toFixed(1)} GB are free`);
        }
        j.stage = 'downloading';
        for (const f of files) {
          if (j.controller.signal.aborted) return;
          j.file = f[0];
          await fetchFile(m, f, j);
        }
      }
      if (j.controller.signal.aborted) return;
      errors.delete(m.id);
      await onReady?.(m.id);
    } catch (err) {
      if (!j.controller.signal.aborted) errors.set(m.id, String(err.message ?? err));
    }
  }

  let onReady = null;

  return {
    has: (id) => items.has(id),
    dirOf: (id) => dirOf(item(id)),
    item: (id) => item(id),

    // Called with the id once all files of an item are ready.
    onReady(fn) {
      onReady = fn;
    },

    async ready(id) {
      return (await missing(item(id))).length === 0;
    },

    // { items: [{id, ready, size, missingBytes, error}], download: {id, file, stage, received, total} | null, queue }
    async status() {
      const out = [];
      for (const m of items.values()) {
        const miss = await missing(m);
        out.push({
          id: m.id,
          ready: miss.length === 0,
          size: m.files.reduce((n, f) => n + f[1], 0),
          missingBytes: miss.reduce((n, f) => n + f[1], 0),
          error: errors.get(m.id) ?? null,
        });
      }
      return {
        items: out,
        download: job && job.total ? { id: job.id, file: job.file, stage: job.stage, received: job.received, total: job.total } : null,
        queue: [...queue],
      };
    },

    // Queues a download of what the item is missing; returns at once.
    download(id) {
      item(id);
      if (job?.id === id || queue.includes(id)) return;
      errors.delete(id);
      queue.push(id);
      next();
    },

    // Resolves once the item is on disk; downloads it when it is not.
    async fetch(id, { signal } = {}) {
      const m = item(id);
      if ((await missing(m)).length === 0) return;
      this.download(id);
      const stopped = signal && new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      while (job?.id === id || queue.includes(id)) {
        await Promise.race([job?.done ?? Promise.resolve(), ...(stopped ? [stopped] : [])]);
        signal?.throwIfAborted();
      }
      if ((await missing(m)).length) throw new ModelsError('download_failed', errors.get(id) ?? `${m.name ?? id} was not downloaded`);
    },

    // Stops the download of this item (or takes it off the queue); its .part file stays for later.
    async cancel(id) {
      const i = queue.indexOf(id);
      if (i >= 0) queue.splice(i, 1);
      if (job && (!id || job.id === id)) {
        const { done } = job;
        job.controller.abort();
        await done;
      }
    },

    // Removes the downloaded files of an item (its folder stays if anything else is in it).
    async remove(id) {
      const m = item(id);
      if (job?.id === id) throw new ModelsError('busy', 'the model is downloading');
      for (const [rel] of m.files) {
        await fs.rm(target(m, rel), { force: true });
        await fs.rm(`${target(m, rel)}.part`, { force: true });
      }
      await changeVerified((v) => {
        for (const [rel] of m.files) delete v[target(m, rel)];
      });
    },

    // Waits for the downloads (tests and shutdown).
    async idle() {
      while (job || queue.length) await job?.done;
    },
  };
}
