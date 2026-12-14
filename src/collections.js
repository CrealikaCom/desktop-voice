// Voice collections: public sets of recordings on Hugging Face to choose a voice from. A collection is
// downloaded whole into <models>/voices/<folder>, where other services can use it too.
//
// The catalog (models.json, `collections`) pins a dataset revision and a digest of its file listing: every
// path with its size and hash. The listing comes from Hugging Face, must match the digest, and is kept in the
// service data directory; each file is then checked against it before it is put in place. So a file that is
// there is whole, a stopped download goes on with the files that are missing, and the clips that have already
// arrived can be browsed meanwhile. A file that the host itself keeps damaged is left out, and the rest goes on.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { matcher, READERS } from './collection-readers.js';

const PARALLEL = 8;
const ATTEMPTS = 6;
const REQUEST_MS = 120_000;
// More damaged files than this mean trouble with the connection or the host, not with single files.
const MAX_DAMAGED = 10;
// The reader needs this file: without it there is nothing to browse.
const INDEX = 'metadata.jsonl';
const AUDIO_TYPES = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };

export class CollectionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const safeRel = (rel) => Boolean(rel) && path.posix.normalize(rel) === rel && !rel.startsWith('..') && !path.posix.isAbsolute(rel) && !/[\\:]/.test(rel);
const isAudio = (rel) => path.posix.extname(rel) in AUDIO_TYPES;

/** The digest of a listing [[path, size, hash]]; the order of the files does not matter. */
export function listingDigest(files) {
  return createHash('sha256').update(files.map((f) => f.join(' ')).sort().join('\n')).digest('hex');
}

// Hugging Face gives the SHA-256 of large files, and the Git blob id (SHA-1) of the ones kept in Git itself.
function hashOf(bytes, expected) {
  if (expected.length === 64) return createHash('sha256').update(bytes).digest('hex');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/**
 * catalog: the `collections` of models.json; modelsDir: the shared models directory; dataDir: the service data
 * directory; host: where the datasets are (tests use their own).
 */
export function createCollections({ catalog = [], modelsDir, dataDir, host = 'https://huggingface.co', fetch = globalThis.fetch, wait = sleep }) {
  const items = new Map(catalog.map((c) => [c.id, { ...c, dir: path.join(modelsDir, 'voices', c.folder), listing: null, missing: null, damaged: new Set(), scanned: null, voices: null, error: null, job: null }]));
  // Several downloads would only share the same line and the same request limit: one at a time, in order.
  let chain = Promise.resolve();

  function item(id) {
    const c = items.get(id);
    if (!c) throw new CollectionError(404, 'unknown_collection', 'There is no such voice collection');
    return c;
  }
  const listingFile = (c) => path.join(dataDir, 'collections', `${c.id}.json`);
  const fileOf = (c, rel) => path.join(c.dir, ...rel.split('/'));

  // What is on disk against the listing. Files get their names only when whole, so a name is enough.
  // Done once, then kept up to date by the downloads; rescan() starts over.
  function scan(c) {
    c.scanned ??= (async () => {
      if (!c.listing) {
        const kept = await fs.readFile(listingFile(c), 'utf8').then(JSON.parse, () => null);
        if (kept?.revision === c.revision && listingDigest(kept.files) === c.digest) {
          c.listing = kept.files;
          c.damaged = new Set(kept.damaged);
        }
      }
      const there = new Set((await fs.readdir(c.dir, { recursive: true }).catch(() => [])).map((p) => p.split(path.sep).join('/')));
      c.missing = new Map((c.listing ?? []).filter(([rel]) => !there.has(rel) && !c.damaged.has(rel)).map((f) => [f[0], f]));
    })();
    return c.scanned;
  }
  async function rescan(c) {
    await scan(c);
    c.scanned = null;
    c.voices = null;
    await scan(c);
  }

  // The listing, with the files that are left out because the host has them damaged.
  async function keepListing(c, files = c.listing) {
    await fs.mkdir(path.dirname(listingFile(c)), { recursive: true });
    await fs.writeFile(listingFile(c), JSON.stringify({ revision: c.revision, files, damaged: [...c.damaged] }));
  }

  // A request that waits out the limits of the host and short failures of the network.
  async function request(c, url, signal) {
    for (let attempt = 1; ; attempt++) {
      let pause = 1000 * 2 ** (attempt - 1);
      let failure;
      try {
        const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]) });
        // Read here, so that a broken connection is tried again as well.
        if (res.ok) return { headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
        await res.body?.cancel();
        failure = new CollectionError(502, 'download_failed', `${new URL(url).host} answered HTTP ${res.status}`);
        if (res.status === 429) {
          // Retry-After, or the seconds until the window ends: ratelimit: "resolvers";r=0;t=266
          const seconds = Number(res.headers.get('retry-after')) || Number(/\bt=(\d+)/.exec(res.headers.get('ratelimit') ?? '')?.[1]) || 60;
          pause = Math.min(seconds, 600) * 1000 + 1000;
          if (c.job) c.job.waiting = true;
        } else if (res.status < 500) throw failure;
      } catch (err) {
        if (signal.aborted || err === failure) throw err;
        failure = new CollectionError(502, 'download_failed', `${new URL(url).host} does not answer: ${err.cause?.message ?? err.message}`);
      }
      if (attempt >= ATTEMPTS) throw failure;
      await wait(pause, undefined, { signal });
      if (c.job) c.job.waiting = false;
    }
  }

  async function fetchListing(c, signal) {
    const files = [];
    let url = `${host}/api/datasets/${c.repo}/tree/${c.revision}?recursive=true&limit=1000`;
    while (url) {
      const { headers, bytes } = await request(c, url, signal);
      for (const f of JSON.parse(bytes)) if (f.type === 'file' && !f.path.startsWith('.')) files.push([f.path, f.size, f.lfs?.oid ?? f.oid]);
      const next = /<([^>]+)>;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1];
      url = next ? new URL(next, host).href : null;
      if (url && new URL(url).origin !== new URL(host).origin) throw new CollectionError(502, 'download_failed', 'The file listing leads to another site');
    }
    if (listingDigest(files) !== c.digest || !files.every(([rel]) => safeRel(rel))) {
      throw new CollectionError(502, 'checksum_mismatch', 'The collection differs from the one Voice was checked with');
    }
    await keepListing(c, files);
    // Both at once: a listing without its missing files would pass for a whole collection.
    c.missing = new Map(files.map((f) => [f[0], f]));
    c.listing = files;
  }

  async function fetchFile(c, [rel, size, hash], signal) {
    const url = `${host}/datasets/${c.repo}/resolve/${c.revision}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    const whole = (bytes) => bytes.length === size && hashOf(bytes, hash) === hash;
    let { bytes } = await request(c, url, signal);
    // Once more: the damage may have happened on the way.
    if (!whole(bytes)) ({ bytes } = await request(c, url, signal));
    if (!whole(bytes)) {
      if (rel === INDEX) throw new CollectionError(502, 'checksum_mismatch', `${rel} arrived damaged`);
      c.damaged.add(rel);
      c.missing.delete(rel);
      if (c.damaged.size > MAX_DAMAGED) throw new CollectionError(502, 'checksum_mismatch', 'Many files arrived damaged; try again later');
      return;
    }
    const dest = fileOf(c, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(`${dest}.part`, bytes);
    await fs.rename(`${dest}.part`, dest);
    c.missing.delete(rel);
    c.voices = null;
  }

  async function work(c, job) {
    const { signal } = job.controller;
    try {
      if (job.stopped) return;
      job.started = true;
      await scan(c);
      if (!c.listing) await fetchListing(c, signal);
      await rescan(c);
      const need = [...c.missing.values()].reduce((n, f) => n + f[1], 0);
      await fs.mkdir(c.dir, { recursive: true });
      const { bavail, bsize } = await fs.statfs(c.dir);
      if (bavail * bsize < need + 5e8) {
        throw new CollectionError(409, 'no_space', `${(need / 1e9).toFixed(1)} GB are needed in ${c.dir}, ${((bavail * bsize) / 1e9).toFixed(1)} GB are free`);
      }
      // Texts and descriptions first: with them the clips can be browsed as they arrive.
      const queue = [...c.missing.values()].sort((a, b) => isAudio(a[0]) - isAudio(b[0]));
      let failure = null;
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        try {
          for (let f = queue.shift(); f && !signal.aborted; f = queue.shift()) await fetchFile(c, f, signal);
        } catch (err) {
          // The first failure stops the others.
          if (!signal.aborted) failure = err;
          job.controller.abort();
        }
      }));
      if (c.damaged.size > MAX_DAMAGED) c.damaged.clear();
      await keepListing(c);
      if (failure) {
        await rescan(c);
        throw failure;
      }
    } catch (err) {
      if (!job.stopped) c.error = String(err.message ?? err);
    } finally {
      if (c.job === job) c.job = null;
    }
  }

  async function voicesOf(c) {
    await scan(c);
    if (!c.listing) return [];
    c.voices ??= READERS[c.format]({
      files: c.listing.map(([rel]) => rel).filter((rel) => !c.missing.has(rel) && !c.damaged.has(rel)),
      read: (rel) => fs.readFile(fileOf(c, rel), 'utf8'),
      collection: c,
    }).catch((err) => {
      c.voices = null;
      throw err;
    });
    return c.voices;
  }

  return {
    async status() {
      const out = [];
      for (const c of items.values()) {
        await scan(c);
        const missingBytes = c.listing ? [...c.missing.values()].reduce((n, f) => n + f[1], 0) : c.size;
        out.push({
          id: c.id, name: c.name, summary: c.summary, languages: c.languages, license: c.license, source: c.source, notice: c.notice ?? null, count: c.count, size: c.size, dir: c.dir,
          ready: Boolean(c.listing) && !c.missing.size,
          missingBytes,
          damaged: c.damaged.size,
          download: c.job ? { waiting: !c.job.started, paused: Boolean(c.job.waiting) } : null,
          error: c.error,
        });
      }
      return out;
    },

    // Starts (or goes on with) the download; returns at once.
    download(id) {
      const c = item(id);
      if (c.job) return;
      c.error = null;
      const job = { controller: new AbortController(), started: false, stopped: false, waiting: false };
      c.job = job;
      job.done = chain.then(() => work(c, job));
      chain = job.done;
    },

    async cancel(id) {
      const { job } = item(id);
      if (!job) return;
      job.stopped = true;
      job.controller.abort();
      // One that still waits for its turn has nothing to finish.
      if (job.started) await job.done;
      else item(id).job = null;
    },

    // Removes the files of the collection; its folder stays if anything else is in it.
    async remove(id) {
      const c = item(id);
      if (c.job) throw new CollectionError(409, 'busy', 'The collection is downloading');
      await scan(c);
      const folders = new Set([c.dir]);
      for (const [rel] of c.listing ?? []) {
        await fs.rm(fileOf(c, rel), { force: true });
        folders.add(path.dirname(fileOf(c, rel)));
      }
      for (const dir of [...folders].sort((a, b) => b.length - a.length)) await fs.rmdir(dir).catch(() => {});
      c.error = null;
      // The next download tries the damaged files again.
      c.damaged.clear();
      if (c.listing) await keepListing(c);
      await rescan(c);
    },

    /** Voices that match the filters: { total, items, ages, deliveries }. */
    async voices(id, { q = '', gender = '', age = '', delivery = '', offset = 0, limit = 50 } = {}) {
      const all = await voicesOf(item(id));
      const matches = matcher(q);
      const found = all.filter((v) => (!gender || v.gender === gender) && (!age || v.age === age) && (!delivery || v.delivery === delivery) && matches(v.search));
      const values = (key) => [...new Set(all.map((v) => v[key]).filter(Boolean))];
      return {
        total: found.length,
        items: found.slice(offset, offset + limit).map(({ search, file, ...v }) => v),
        ages: values('age'),
        deliveries: values('delivery'),
      };
    },

    /** The clip of a voice: { file, type }. */
    async clip(id, voiceId) {
      const c = item(id);
      const v = (await voicesOf(c)).find((x) => x.id === voiceId);
      if (!v) throw new CollectionError(404, 'unknown_voice', 'This voice is not in the collection');
      return { file: fileOf(c, v.file), type: AUDIO_TYPES[path.posix.extname(v.file)] };
    },

    async idle() {
      await chain;
    },
  };
}
