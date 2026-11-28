// Speed and pitch for the page path, off the page's thread: {id, samples, rate, settings} -> {id, ok, result}.
import { adjust } from '../audio/dsp.js';

self.onmessage = ({ data }) => {
  try {
    const samples = adjust(data.samples, data.rate, data.settings);
    const out = samples === data.samples ? Float32Array.from(samples) : samples;
    postMessage({ id: data.id, ok: true, result: out }, [out.buffer]);
  } catch (err) {
    postMessage({ id: data.id, ok: false, error: String(err?.message ?? err) });
  }
};
