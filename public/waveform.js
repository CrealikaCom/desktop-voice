// The waveform of a recording with the chosen part: drag the edges or the part itself, or focus an edge
// and use the arrow keys. Colours come from the theme.
import { onThemeApplied } from '/crealika-ui-core/crealika-ui.js';
import { fitSelection } from '/audio/reference.js';

const HEIGHT = 120;

/** onChange({ start, end }) in seconds. Returns { element, setAudio, setSelection, setGain, setPlayhead }. */
export function createWaveform({ onChange }) {
  const element = document.createElement('div');
  element.className = 'voice-wave';
  const canvas = document.createElement('canvas');
  const playhead = document.createElement('div');
  playhead.className = 'voice-wave-playhead';
  playhead.hidden = true;
  const edge = (name, label) => {
    const h = document.createElement('div');
    h.className = `voice-wave-edge is-${name}`;
    h.tabIndex = 0;
    h.setAttribute('role', 'slider');
    h.setAttribute('aria-label', label);
    h.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowUp: 0.05, PageDown: -1, PageUp: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      change({ ...selection, [name]: selection[name] + step * (e.shiftKey ? 10 : 1) }, name);
    });
    return h;
  };
  const edges = { start: edge('start', 'Start of the part'), end: edge('end', 'End of the part') };
  element.append(canvas, playhead, edges.start, edges.end);

  let samples = new Float32Array(0);
  let duration = 0;
  let gain = 1;
  let selection = { start: 0, end: 0 };
  let peaks = null;

  function measure(width) {
    const list = new Float32Array(width * 2);
    for (let x = 0; x < width; x++) {
      const from = Math.floor((x * samples.length) / width);
      const to = Math.max(from + 1, Math.floor(((x + 1) * samples.length) / width));
      let lo = 0;
      let hi = 0;
      for (let i = from; i < to && i < samples.length; i++) {
        if (samples[i] < lo) lo = samples[i];
        if (samples[i] > hi) hi = samples[i];
      }
      list[x * 2] = lo;
      list[x * 2 + 1] = hi;
    }
    return { width, list };
  }

  function draw() {
    const width = Math.round(element.clientWidth);
    if (!width || !duration) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(width * dpr);
    const h = Math.round(HEIGHT * dpr);
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
    if (peaks?.width !== w) peaks = measure(w);
    const css = getComputedStyle(element);
    // Drawn by the processor: with Chromium on Vulkan (NVIDIA on Linux) a canvas of the graphics card stays empty.
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, w, h);
    const from = (selection.start / duration) * w;
    const to = (selection.end / duration) * w;
    ctx.fillStyle = css.getPropertyValue('--cr-accent-soft');
    ctx.fillRect(from, 0, to - from, h);
    const colours = { in: css.getPropertyValue('--cr-accent'), out: css.getPropertyValue('--cr-text-muted') };
    for (let x = 0; x < w; x++) {
      const lo = Math.max(-1, peaks.list[x * 2] * gain);
      const hi = Math.min(1, peaks.list[x * 2 + 1] * gain);
      ctx.fillStyle = x >= from && x <= to ? colours.in : colours.out;
      ctx.fillRect(x, ((1 - hi) * h) / 2, 1, Math.max(dpr, ((hi - lo) * h) / 2));
    }
    for (const name of ['start', 'end']) {
      edges[name].style.left = `${(selection[name] / duration) * 100}%`;
      edges[name].setAttribute('aria-valuemin', '0');
      edges[name].setAttribute('aria-valuemax', duration.toFixed(2));
      edges[name].setAttribute('aria-valuenow', selection[name].toFixed(2));
      edges[name].setAttribute('aria-valuetext', `${selection[name].toFixed(2)} seconds`);
    }
  }

  function change(next, moved) {
    selection = fitSelection(next, duration, moved);
    draw();
    onChange(selection);
  }

  element.addEventListener('pointerdown', (e) => {
    if (!duration || e.button !== 0) return;
    const box = element.getBoundingClientRect();
    const timeAt = (x) => ((x - box.left) / box.width) * duration;
    const pixels = (t) => box.left + (t / duration) * box.width;
    const near = (name) => Math.abs(e.clientX - pixels(selection[name]));
    const at = timeAt(e.clientX);
    const closest = near('start') <= near('end') ? 'start' : 'end';
    const moved = near(closest) > 10 && at > selection.start && at < selection.end ? 'both' : closest;
    const offset = at - selection.start;
    const length = selection.end - selection.start;
    const move = (x) => {
      const t = timeAt(x);
      change(moved === 'both' ? { start: t - offset, end: t - offset + length } : { ...selection, [moved]: t }, moved);
    };
    e.preventDefault();
    if (moved !== 'both') edges[moved].focus();
    element.setPointerCapture(e.pointerId);
    if (moved !== 'both') move(e.clientX);
    const onMove = (ev) => move(ev.clientX);
    element.addEventListener('pointermove', onMove);
    element.addEventListener('lostpointercapture', () => element.removeEventListener('pointermove', onMove), { once: true });
  });

  new ResizeObserver(draw).observe(element);
  onThemeApplied(draw);

  return {
    element,
    setAudio(next, rate) {
      samples = next;
      duration = next.length / rate;
      peaks = null;
      draw();
    },
    /** A selection from the number fields or a saved voice; moved as in fitSelection. */
    setSelection: change,
    setGain(next) {
      gain = next;
      draw();
    },
    /** Position of playback in seconds, or null. */
    setPlayhead(t) {
      playhead.hidden = t === null;
      if (t !== null && duration) playhead.style.left = `${(t / duration) * 100}%`;
    },
  };
}
