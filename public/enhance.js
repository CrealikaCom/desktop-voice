// The Enhance checkbox under the model: speech of the model also goes through its enhancer (an add-on,
// src/enhancer.js). The first time the page shows the size and the terms and downloads it.

/**
 * What the checkbox shows. on: it is checked.
 * { available: the model has an enhancer; ready; active: it is downloading or waits to;
 *   download: { received, total } | null; ask: the terms are shown; bytes: left to download; error }
 */
export function enhanceStatus(state, model, on) {
  const item = state?.models.find((m) => m.id === model?.enhancer);
  if (!item || !model.ready || !state.runtime) return { available: false, ready: false, active: false, ask: false };
  // The enhancer runs on ONNX Runtime, which many computers do not have yet.
  const parts = [item, state.runtime];
  const ready = parts.every((p) => p.ready);
  const download = parts.some((p) => p.id === state.download?.id) ? state.download : null;
  const active = !ready && (Boolean(download) || parts.some((p) => state.queue.includes(p.id)));
  return {
    available: true,
    ready,
    active,
    download,
    ask: Boolean(on) && !ready && !active,
    bytes: parts.reduce((n, p) => n + p.missingBytes, 0),
    error: parts.map((p) => p.error).find(Boolean) ?? null,
  };
}

/** isOn(), setOn(on): the choice kept with the form; model(), state(): what is shown now. */
export function createEnhance({ $, api, size, refresh, state, model, isOn, setOn }) {
  const status = () => enhanceStatus(state(), model(), isOn());

  function render() {
    const s = status();
    $('enhance').hidden = !s.available;
    if (!s.available) return;
    $('enhance-on').checked = isOn();
    $('enhance-terms').hidden = !s.ask;
    $('enhance-size').textContent = size(s.bytes);
    $('enhance-error').textContent = s.ask && s.error ? `Download failed: ${s.error}` : '';
    $('enhance-note').textContent = !isOn() || !s.active ? ''
      : `Enhancement is downloading${s.download ? `: ${size(s.download.received)} of ${size(s.download.total)}` : ''}. Until it is ready, texts are read without it.`;
  }

  $('enhance-on').addEventListener('change', () => {
    setOn($('enhance-on').checked);
    render();
  });
  $('enhance-cancel').addEventListener('click', () => {
    setOn(false);
    render();
    $('enhance-on').focus();
  });
  $('enhance-download').addEventListener('click', async () => {
    $('enhance-download').disabled = true;
    try {
      // The runtime follows by itself when it is missing.
      await api(`/api/models/${model().enhancer}/download`, { method: 'POST' });
      await refresh();
    } catch (err) {
      $('enhance-error').textContent = err.message;
    } finally {
      $('enhance-download').disabled = false;
    }
  });

  return {
    render,
    /** Whether a text read now is enhanced. */
    active() {
      return isOn() && status().ready;
    },
  };
}
