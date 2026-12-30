// ONNX Runtime for the backend (onnxruntime-node), used when the computer has a real graphics card.
//
// The service has no dependencies of its own (one release archive for every system), so the runtime is
// downloaded like a model: the npm packages onnxruntime-node and onnxruntime-common, pinned by SHA-256 in
// models.json, are unpacked into <data>/runtime/<dir>/node_modules with the system tar. The native
// binding is a Node-API addon, so it also loads in the Electron executable that runs the backend.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The package name of a registry tarball path: "onnxruntime-node/-/onnxruntime-node-1.31.1.tgz". */
const packageOf = (rel) => rel.split('/-/')[0];

/**
 * models: the models store (the runtime item is downloaded by it). Returns { ready, load }.
 */
export function createRuntime({ models, id = 'onnxruntime' }) {
  let loaded = null;

  async function unpack() {
    const dir = models.dirOf(id);
    const modules = path.join(dir, 'node_modules');
    const item = models.item(id);
    for (const [rel] of item.files) {
      const name = packageOf(rel);
      const dest = path.join(modules, name);
      if (await fs.stat(path.join(dest, 'package.json')).catch(() => null)) continue;
      const tmp = path.join(modules, `.${name}.${process.pid}`);
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
      await run('tar', ['-xzf', path.join(dir, ...rel.split('/')), '-C', tmp]);
      await fs.rm(dest, { recursive: true, force: true });
      await fs.rename(path.join(tmp, 'package'), dest);
      await fs.rm(tmp, { recursive: true, force: true });
    }
    return modules;
  }

  return {
    async ready() {
      return models.has(id) && models.ready(id);
    },

    // The onnxruntime-node module; throws when the runtime is not downloaded.
    async load() {
      if (loaded) return loaded;
      if (!(await models.ready(id))) throw new Error('ONNX Runtime is not downloaded');
      const modules = await unpack();
      loaded = createRequire(path.join(modules, 'index.js'))('onnxruntime-node');
      return loaded;
    },
  };
}

/**
 * A session option for models that take turns on the processor. By default the threads of each session keep
 * spinning after a run, and so slow down the next model: Silero and its enhancer are several times faster
 * without that.
 */
export const NO_SPINNING = Object.freeze({ session: { intra_op: { allow_spinning: '0' } } });

/** Execution providers for a graphics card on this system, best first. */
export function gpuProviders(ort, platform = process.platform) {
  const bundled = new Set((ort.listSupportedBackends?.() ?? []).filter((b) => b.bundled).map((b) => b.name));
  const order = platform === 'win32' ? ['dml', 'webgpu'] : platform === 'darwin' ? ['coreml', 'webgpu'] : ['webgpu'];
  return order.filter((p) => bundled.has(p));
}
