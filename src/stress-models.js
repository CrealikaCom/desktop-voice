// The variant of a model that follows stress marks in Russian text: the model with a small adapter merged
// into it (lora.js). It is used only for texts that have marks, and is made when the first of them is read.
//
// In the catalog a model has `stress`: { adapter (the id of the adapter's item), file, size, sha256, prefix,
// scale }. The file is kept in the adapter's folder; it is checked once, before it gets its name.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { mergeLora } from './lora.js';
import { ModelsError } from './models.js';

export function createStressModels({ catalog, models }) {
  const byId = new Map(catalog.models.filter((m) => m.stress).map((m) => [m.id, m]));
  const making = new Map();
  const fileOf = ({ stress }) => path.join(models.dirOf(stress.adapter), stress.file);
  const made = async (m) => (await fs.stat(fileOf(m)).catch(() => null))?.size === m.stress.size;

  async function make(m, signal) {
    const { adapter, size, sha256, prefix, scale } = m.stress;
    await models.fetch(adapter, { signal });
    const out = fileOf(m);
    const part = `${out}.part`;
    const { bavail, bsize } = await fs.statfs(path.dirname(out));
    if (bavail * bsize < size + 5e8) {
      throw new ModelsError('no_space', `Reading stress marks needs ${(size / 1e9).toFixed(1)} GB more in ${path.dirname(out)}`);
    }
    try {
      await mergeLora({
        base: path.join(models.dirOf(m.id), m.files[0][0]), adapter: path.join(models.dirOf(adapter), models.item(adapter).files[0][0]), out: part, prefix, scale, signal,
      });
      const hash = createHash('sha256');
      await pipeline(createReadStream(part), hash, { signal });
      if (hash.digest('hex') !== sha256) throw new ModelsError('checksum_mismatch', `${m.stress.file}: SHA-256 does not match`);
      await fs.rename(part, out);
    } catch (err) {
      await fs.rm(part, { force: true });
      throw err;
    }
  }

  return {
    has: (id) => byId.has(id),
    /** Whether the variant is on disk, and the space it takes. */
    async status(id) {
      const m = byId.get(id);
      return m ? { made: await made(m), size: m.stress.size, license: models.item(m.stress.adapter).license, source: models.item(m.stress.adapter).source } : null;
    },
    /** The file of the variant inside the models directory of the engine; made when there is none yet. */
    async file(id, { signal, onMake } = {}) {
      const m = byId.get(id);
      if (!(await made(m))) {
        onMake?.();
        if (!making.has(id)) making.set(id, make(m, signal).finally(() => making.delete(id)));
        await making.get(id);
      }
      return `${models.item(m.stress.adapter).dir.slice('audio/'.length)}/${m.stress.file}`;
    },
    async remove(id) {
      const m = byId.get(id);
      if (!m) return;
      if (making.has(id)) throw new ModelsError('busy', 'the model is being prepared');
      await fs.rm(fileOf(m), { force: true });
      // The adapter goes with the last model that uses it.
      const others = [...byId.values()].filter((x) => x.id !== id && x.stress.adapter === m.stress.adapter);
      if (!(await Promise.all(others.map((x) => models.ready(x.id)))).some(Boolean)) await models.remove(m.stress.adapter).catch(() => {});
    },
  };
}
