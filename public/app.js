// Voice page: Synthesis (text, model, voice, speed and pitch; the result), History (everything read
// aloud), Voices (custom voices, voices.js), Models (bundled and installable models, where synthesis runs) and
// Transcription (audio -> text with Whisper).
import { applyTheme, createBusy, createDropzone, createSlider, mountAppHeader, showToast } from '/crealika-ui-core/crealika-ui.js';
import { runInPage, toWav16k } from '/engines/client.js';
import { attachTagSuggestions, createTagPalette } from '/tags-input.js';
import { createEnhance } from '/enhance.js';
import { createStressButton } from '/stress-input.js';
import { hasStress } from '/text/stress.js';
import { createCollections } from '/collections.js';
import { createVoicesTab } from '/voices.js';

const $ = (id) => document.getElementById(id);
let state = null;

async function api(url, { method = 'GET', body, raw, form: data } = {}) {
  const res = await fetch(url, {
    method,
    headers: body && !raw ? { 'content-type': 'application/json' } : raw ? { 'content-type': 'application/octet-stream' } : {},
    body: data ?? raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(answer.message ?? `HTTP ${res.status}`);
  return answer;
}

// The switcher between Crealika Desktop services; without the list the header shows the title.
async function serviceSwitcher() {
  try {
    const { services } = await api('/api/services');
    return {
      current: services.find((s) => s.current)?.id,
      guests: true,
      items: services.map((s) => ({
        id: s.id,
        name: s.name,
        summary: s.installed ? undefined : 'Not installed: opens Crealika Desktop',
        onSelect: () => {
          api(`/api/services/${s.id}/open`, { method: 'POST' }).catch((err) => showToast(err.message));
        },
      })),
    };
  } catch {
    return undefined;
  }
}

// Signing in and out happens in the launcher, so the header has no sign-in button or sign out.
const header = mountAppHeader({
  locale: 'en',
  locales: ['en'],
  title: 'Voice',
  switcher: await serviceSwitcher(),
  account: undefined,
  preferences: {
    get: () => ({ locale: 'en', theme: state?.preferences.theme ?? 'system' }),
    preview: (value) => applyTheme(value.theme),
    store: (value) => {
      api('/api/preferences', { method: 'PUT', body: value }).catch((err) => console.error(err));
    },
  },
});

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
};
const option = (value, label, { selected = false, disabled = false } = {}) => Object.assign(document.createElement('option'), { value, textContent: label, selected, disabled });
const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
const clock = (s) => {
  const t = Math.round(s);
  const h = Math.floor(t / 3600);
  const mm = String(Math.floor(t / 60) % 60).padStart(h ? 2 : 1, '0');
  return `${h ? `${h}:` : ''}${mm}:${String(t % 60).padStart(2, '0')}`;
};
const when = (iso) => new Date(iso).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });
const LANG = { ru: 'Russian', en: 'English', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese', uk: 'Ukrainian', pl: 'Polish', auto: 'Detect automatically', multi: 'more than 100 languages' };
const ACCENT = { 'en-US': 'American', 'en-GB': 'British', ru: 'Russian', en: 'English' };

function download(name, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---- tabs ----

const TABS = ['synth', 'history', 'voices', 'models', 'transcribe'];

function selectTab(next, focus = false) {
  for (const id of TABS) {
    const button = $(`tab-${id}`);
    button.setAttribute('aria-selected', String(id === next));
    button.tabIndex = id === next ? 0 : -1;
    $(`panel-${id}`).hidden = id !== next;
  }
  if (focus) $(`tab-${next}`).focus();
  if (next === 'history') history.show();
  if (next === 'voices') voicesTab.show();
  else voicesTab.hide();
  if (next === 'models') renderModels();
  if (next === 'transcribe') renderTranscribe();
}

for (const id of TABS) {
  $(`tab-${id}`).addEventListener('click', () => selectTab(id));
  $(`tab-${id}`).addEventListener('keydown', (e) => {
    const i = TABS.indexOf(id);
    const next = { ArrowLeft: TABS[(i + TABS.length - 1) % TABS.length], ArrowRight: TABS[(i + 1) % TABS.length], Home: TABS[0], End: TABS.at(-1) }[e.key];
    if (next) {
      e.preventDefault();
      selectTab(next, true);
    }
  });
}

// ---- state ----

const modelById = (id) => state?.models.find((m) => m.id === id);
const ttsModels = () => (state?.models ?? []).filter((m) => m.kind === 'tts');
let shownUsername;

async function refresh() {
  state = await api('/api/state');
  const { user } = state;
  const username = user ? user.username ?? user.sub : null;
  if (username !== shownUsername) {
    shownUsername = username;
    header.setAccount(user ? { username } : null);
  }
  renderForm();
  if (!$('panel-voices').hidden) voicesTab.render();
  if (!$('panel-models').hidden) renderModels();
  if (!$('panel-transcribe').hidden) renderTranscribe();
  collections.render();
}

// Downloads and backend generations are followed by polling; the page path reports by itself.
setInterval(() => {
  if (document.hidden) return;
  if (state?.download || state?.queue?.length || collections.busy() || !$('panel-models').hidden) refresh().catch(() => {});
}, 1500);

// ---- Synthesis: the form ----

const SETTINGS_KEY = 'voice.form';
const form = { model: 'silero', voices: {}, speed: 1, pitch: 0, enhance: false };
try {
  Object.assign(form, JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'));
} catch {
  // the defaults
}
const saveForm = () => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(form));
  } catch {
    // not kept
  }
};

const speedSlider = createSlider({
  label: 'Speed', min: 0.5, max: 2, step: 0.05, value: form.speed, format: (v) => `×${v.toFixed(2)}`,
  onInput: (v) => {
    form.speed = v;
    saveForm();
  },
});
const pitchSlider = createSlider({
  label: 'Pitch', min: -6, max: 6, step: 0.5, value: form.pitch,
  format: (v) => (v === 0 ? 'Normal' : `${v > 0 ? '+' : '−'}${Math.abs(v)} semitone${Math.abs(v) === 1 ? '' : 's'}`),
  onInput: (v) => {
    form.pitch = v;
    saveForm();
  },
});
$('speed-slot').append(speedSlider.element);
$('pitch-slot').append(pitchSlider.element);
$('settings-reset').addEventListener('click', () => {
  speedSlider.setValue(1);
  pitchSlider.setValue(0);
  form.speed = 1;
  form.pitch = 0;
  saveForm();
});

const enhance = createEnhance({
  $, api, size, refresh,
  state: () => state,
  model: () => modelById(form.model),
  isOn: () => form.enhance,
  setOn(on) {
    form.enhance = on;
    saveForm();
    renderForm();
  },
});

const voiceCache = new Map();
async function voicesOf(id) {
  if (!voiceCache.has(id)) {
    const p = api(`/api/models/${id}/voices`).then((r) => r.voices);
    voiceCache.set(id, p);
    p.then((list) => {
      if (!list.length) voiceCache.delete(id);
    }, () => voiceCache.delete(id));
  }
  return voiceCache.get(id);
}

function voiceLabel(v) {
  const bits = [v.gender, ACCENT[v.language]].filter(Boolean);
  return bits.length ? `${v.name} · ${bits.join(', ')}` : v.name;
}

let renderingVoices = 0;
// The chosen model reads only with the user's own voices, and there are none yet.
let needsVoice = false;
async function renderVoices() {
  const id = form.model;
  const turn = ++renderingVoices;
  const select = $('voice');
  const m = modelById(id);
  needsVoice = false;
  if (!m?.ready) {
    select.replaceChildren(option('', '—'));
    select.disabled = true;
    return;
  }
  const list = await voicesOf(id).catch(() => []);
  if (turn !== renderingVoices) return;
  const chosen = list.some((v) => v.id === form.voices[id]) ? form.voices[id] : list[0]?.id;
  const options = (custom) => list.filter((v) => Boolean(v.custom) === custom).map((v) => option(v.id, voiceLabel(v), { selected: v.id === chosen }));
  const own = options(true);
  const included = options(false);
  // Groups only when there are both kinds.
  if (own.length && included.length) select.replaceChildren(el('optgroup', { label: 'Your voices' }, own), el('optgroup', { label: 'Included voices' }, included));
  else select.replaceChildren(...(list.length ? [...own, ...included] : [option('', '—')]));
  select.disabled = !list.length;
  needsVoice = m.cloning && !list.length;
  renderForm();
}

function engineMissing(m) {
  if (m.runs === 'audio' && !state.engines.audio?.installed) return 'Install the audio.cpp engine in Crealika Desktop, Engines, to use this model.';
  return null;
}

function whereText(m) {
  if (!m) return '';
  if (m.runs === 'audio') {
    const accel = state.engines.audio?.accel;
    return `Runs on the audio.cpp engine${accel ? ` (${accel === 'cpu' ? 'processor' : accel})` : ''}.`;
  }
  if (m.enhancer && enhance.active()) return state.backendSynthesis ? 'Runs on the graphics card, the enhancement on the processor.' : 'Runs in the background, on the processor.';
  if (state.backendSynthesis) return m.id === 'silero' ? 'Runs on the graphics card.' : 'Runs in the background, full precision.';
  if (state.settings.runOn !== 'window' && state.gpu.real && !state.runtime?.ready) return 'Runs in this window until the graphics card support is downloaded (Models tab).';
  return 'Runs in this window, on the processor.';
}

let lastModels = '';
function renderForm() {
  if (!state) return;
  const select = $('model');
  const list = ttsModels();
  const key = JSON.stringify(list.map((m) => [m.id, m.ready]));
  if (key !== lastModels) {
    lastModels = key;
    if (!modelById(form.model)?.ready) form.model = list.find((m) => m.ready)?.id ?? form.model;
    select.replaceChildren(...list.map((m) => option(m.id, m.ready ? m.name : `${m.name} (not installed)`, { selected: m.id === form.model, disabled: !m.ready })));
    renderVoices();
  }
  const m = modelById(form.model);
  const downloading = state.download?.id === form.model || state.queue.includes(form.model);
  const notes = [];
  if (m && !m.ready) notes.push(downloading ? `${m.name} is downloading: ${state.download?.id === m.id ? Math.floor((state.download.received / state.download.total) * 100) : 0}%.` : `${m.name} is not downloaded yet: see the Models tab.`);
  if (m?.ready) {
    const missing = engineMissing(m);
    if (missing) notes.push(missing);
    if (needsVoice) notes.push(`${m.name} reads with your own voices: add one on the Voices tab.`);
    if (m.nonCommercial) notes.push(`${m.name}: non-commercial use only (${m.license}).`);
    if (m.languages.length) notes.push(`Languages: ${m.languages.map((l) => LANG[l] ?? l).join(', ')}.`);
  }
  $('model-note').textContent = notes.join(' ');
  $('text-tags').hidden = !m?.controlTags;
  $('text-stress').hidden = !m?.languages.some((l) => l === 'ru' || l === 'multi');
  renderStressNote();
  enhance.render();
  $('where').textContent = whereText(m);
  $('speak').disabled = Boolean(!m?.ready || (m && engineMissing(m)) || needsVoice || current?.running);
  updateCount();
}

// Reading marked text takes another file of the model, made on the first use.
function renderStressNote() {
  const m = modelById(form.model);
  const needed = Boolean(m?.ready && m.stress && !m.stress.made && hasStress($('text').value));
  $('stress-note').hidden = !needed;
  if (needed) $('stress-note').textContent = `The text has stress marks. The first time, ${m.name} is prepared to follow them: it takes about a minute and ${size(m.stress.size)} on the disk.`;
}

$('model').addEventListener('change', () => {
  form.model = $('model').value;
  saveForm();
  renderVoices();
  renderForm();
});
$('voice').addEventListener('change', () => {
  form.voices[form.model] = $('voice').value;
  saveForm();
});

const TEXT_KEY = 'voice.text';
try {
  $('text').value = localStorage.getItem(TEXT_KEY) ?? '';
} catch {
  // empty
}
function updateCount() {
  const n = $('text').value.length;
  const max = state?.limits.textChars ?? 200000;
  $('text-count').textContent = n ? `${n.toLocaleString('en')} / ${max.toLocaleString('en')} characters` : '';
  $('text-count').classList.toggle('is-error', n > max);
}
$('text').addEventListener('input', () => {
  updateCount();
  renderStressNote();
  try {
    localStorage.setItem(TEXT_KEY, $('text').value);
  } catch {
    // not kept
  }
});
attachTagSuggestions($('text'), { enabled: () => Boolean(modelById(form.model)?.controlTags) });
$('text-tags').append(createTagPalette($('text')));
$('text-stress').append(createStressButton($('text')));
$('cv-stress').append(createStressButton($('cv-demo')));
const TAGS_KEY = 'voice.tags';
try {
  $('text-tags').open = localStorage.getItem(TAGS_KEY) !== 'closed';
} catch {
  $('text-tags').open = true;
}
$('text-tags').addEventListener('toggle', () => {
  try {
    localStorage.setItem(TAGS_KEY, $('text-tags').open ? 'open' : 'closed');
  } catch {
    // not kept
  }
});
$('text-clear').addEventListener('click', () => {
  $('text').value = '';
  $('text').dispatchEvent(new Event('input'));
  $('text').focus();
});
$('text-file').addEventListener('click', () => $('text-file-input').click());
$('text-file-input').addEventListener('change', async () => {
  const file = $('text-file-input').files[0];
  $('text-file-input').value = '';
  if (!file) return;
  if (file.size > 4 << 20) return showToast('The file is too large for one text');
  $('text').value = await file.text();
  $('text').dispatchEvent(new Event('input'));
});

// ---- Synthesis: the result ----

// The generation shown: { g (with sentences), running, controller? }.
let current = null;
let busy = null;
let poll = null;

function stopBusy() {
  busy?.stop();
  busy?.element.remove();
  busy = null;
}

function meta(g) {
  const bits = [g.modelName, g.voiceName];
  if (g.speed !== 1) bits.push(`speed ×${g.speed}`);
  if (g.enhanced) bits.push('enhanced');
  if (g.pitch) bits.push(`pitch ${g.pitch > 0 ? '+' : '−'}${Math.abs(g.pitch)}`);
  if (g.status === 'done') bits.push(clock(g.duration));
  bits.push(when(g.createdAt));
  return bits.join(' · ');
}

function showResult(g, { running = false, making = false } = {}) {
  current = { ...(current?.g?.id === g.id ? current : {}), g, running };
  $('result-empty').hidden = true;
  $('result').hidden = false;
  $('result').querySelector('.js-title').textContent = g.title;
  $('result').querySelector('.js-meta').textContent = meta(g);
  const done = g.status === 'done';
  const player = $('player');
  player.hidden = !done;
  if (done && !player.src.endsWith(`/api/generations/${g.id}/audio`)) player.src = `/api/generations/${g.id}/audio`;
  if (!done) player.removeAttribute('src');
  $('result-download').hidden = !done;
  $('result-download').href = `/api/generations/${g.id}/audio?download`;
  $('result-send').hidden = !done || !state?.media;
  $('result-send').disabled = Boolean(g.media);
  $('result-send').textContent = g.media ? 'In your media library' : 'Send to media library';
  $('result-stop').hidden = !running;
  $('result-continue').hidden = running || g.status !== 'synthesizing';
  const status = {
    failed: `Stopped by an error: ${g.error ?? 'unknown'}`,
    stopped: 'Stopped.',
    synthesizing: running ? '' : `${g.done} of ${g.total ?? g.sentences.length} sentences are ready.`,
  }[g.status] ?? '';
  $('result-status').textContent = status;
  if (running) {
    const total = g.total ?? g.sentences.length;
    if (!busy) {
      busy = createBusy({ title: 'Reading aloud', startedAt: Date.now(), elapsed: (s) => clock(s) });
      $('progress-slot').append(busy.element);
    }
    if (making) busy.update({ title: 'Preparing the model for stress marks', hint: 'Once for this model, less than a minute', progress: null });
    else busy.update({ title: 'Reading aloud', hint: `${g.done} of ${total} sentences`, progress: total ? g.done / total : null });
  } else stopBusy();
  renderForm();
}

async function followServer(id) {
  clearTimeout(poll);
  const tick = async () => {
    try {
      const { generation: g, running, making } = await api(`/api/generations/${id}`);
      if (current?.g.id !== id) return;
      showResult(g, { running: running || (g.status === 'synthesizing' && g.where === 'server'), making });
      if (g.status === 'synthesizing' && g.where === 'server') poll = setTimeout(tick, 1000);
      else history.dirty = true;
    } catch (err) {
      $('result-status').textContent = err.message;
    }
  };
  await tick();
}

async function runPage(g) {
  const controller = new AbortController();
  current = { g, running: true, controller };
  showResult(g, { running: true });
  try {
    const finished = await runInPage(g, {
      signal: controller.signal,
      onEvent: (e) => {
        if (current?.g.id !== g.id) return;
        if (e.stage === 'loading') busy?.update({ title: e.share < 1 ? 'Loading the model' : 'Reading aloud', progress: e.share });
        else {
          g.done = e.done;
          busy?.update({ title: 'Reading aloud', hint: `${e.done} of ${e.total} sentences`, progress: e.done / e.total });
        }
      },
    });
    if (!finished) return;
  } catch (err) {
    await api(`/api/generations/${g.id}/fail`, { method: 'POST', body: { message: err.message } }).catch(() => {});
    showToast(err.message);
  }
  history.dirty = true;
  if (current?.g.id === g.id) {
    current.running = false;
    await followServer(g.id);
  }
}

function start(g) {
  if (g.where === 'server') {
    current = { g, running: true };
    showResult(g, { running: true });
    return followServer(g.id);
  }
  return runPage(g);
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('form-error').textContent = '';
  const text = $('text').value.trim();
  if (!text) {
    $('form-error').textContent = 'Type or paste the text to read';
    return $('text').focus();
  }
  $('speak').disabled = true;
  try {
    const { generation } = await api('/api/generations', {
      method: 'POST',
      body: { text, model: form.model, voice: $('voice').value, speed: form.speed, pitch: form.pitch, enhance: Boolean(modelById(form.model)?.enhancer) && enhance.active() },
    });
    history.dirty = true;
    await start(generation);
  } catch (err) {
    $('form-error').textContent = err.message;
  } finally {
    renderForm();
  }
});

$('result-stop').addEventListener('click', async () => {
  if (!current) return;
  current.controller?.abort();
  await api(`/api/generations/${current.g.id}/cancel`, { method: 'POST' }).catch((err) => showToast(err.message));
  current.running = false;
  await followServer(current.g.id);
});

$('result-continue').addEventListener('click', async () => {
  const { generation: g } = await api(`/api/generations/${current.g.id}`);
  if (g.where === 'server') {
    await api(`/api/generations/${g.id}/resume`, { method: 'POST' }).catch((err) => showToast(err.message));
    return start(g);
  }
  return runPage(g);
});

async function sendToMedia(id, button) {
  button.disabled = true;
  try {
    const { generation } = await api(`/api/generations/${id}/media`, { method: 'POST' });
    showToast('Sent to your media library');
    history.dirty = true;
    if (current?.g.id === id) showResult({ ...current.g, media: generation.media }, { running: false });
    return generation;
  } catch (err) {
    showToast(err.message);
    button.disabled = false;
    return null;
  }
}
$('result-send').addEventListener('click', () => sendToMedia(current.g.id, $('result-send')));

// Opens a generation from History on the Synthesis tab: its text and settings, its audio.
async function openGeneration(id) {
  const { generation: g, running } = await api(`/api/generations/${id}`);
  $('text').value = g.text;
  $('text').dispatchEvent(new Event('input'));
  if (modelById(g.model)?.ready) {
    form.model = g.model;
    form.voices[g.model] = g.voice;
    if (modelById(g.model).enhancer) form.enhance = Boolean(g.enhanced);
    lastModels = '';
  }
  speedSlider.setValue(g.speed);
  pitchSlider.setValue(g.pitch);
  Object.assign(form, { speed: g.speed, pitch: g.pitch });
  saveForm();
  selectTab('synth');
  if (running || (g.status === 'synthesizing' && g.where === 'server' && state.running === g.id)) return start(g);
  showResult(g, { running: false });
}

// ---- History ----

const PAGE = 20;
const history = {
  offset: 0,
  dirty: true,
  async show() {
    try {
      const page = await api(`/api/generations?offset=${this.offset}&limit=${PAGE}`);
      this.dirty = false;
      $('history-dir').textContent = page.total ? `Saved in ${page.dir}` : '';
      $('history-empty').hidden = page.total > 0;
      $('history').replaceChildren(...page.items.map(historyItem));
      $('pages').hidden = page.total <= PAGE;
      $('page-info').textContent = `${this.offset + 1}–${Math.min(page.total, this.offset + PAGE)} of ${page.total}`;
      $('page-prev').disabled = this.offset === 0;
      $('page-next').disabled = this.offset + PAGE >= page.total;
    } catch (err) {
      showToast(err.message);
    }
  },
};
$('page-prev').addEventListener('click', () => {
  history.offset = Math.max(0, history.offset - PAGE);
  history.show();
});
$('page-next').addEventListener('click', () => {
  history.offset += PAGE;
  history.show();
});

function historyItem(g) {
  const status = {
    synthesizing: `Not finished: ${g.done} of ${g.total} sentences`,
    failed: `Error: ${g.error ?? 'unknown'}`,
    stopped: `Stopped at ${g.done} of ${g.total} sentences`,
  }[g.status];
  const done = g.status === 'done';
  const buttons = [];
  const play = el('button', { className: 'cr-button', type: 'button', textContent: 'Play', hidden: !done });
  const audio = el('audio', { controls: true, preload: 'none', hidden: true, className: 'voice-player' });
  play.addEventListener('click', () => {
    audio.src = `/api/generations/${g.id}/audio`;
    audio.hidden = false;
    play.hidden = true;
    audio.play().catch(() => {});
  });
  buttons.push(play);
  if (done) buttons.push(el('a', { className: 'cr-button', href: `/api/generations/${g.id}/audio?download`, textContent: 'Download' }));
  if (done && state?.media) {
    const send = el('button', { className: 'cr-button', type: 'button', textContent: g.media ? 'In your media library' : 'Send to media library', disabled: Boolean(g.media) });
    send.addEventListener('click', async () => {
      if (await sendToMedia(g.id, send)) send.textContent = 'In your media library';
    });
    buttons.push(send);
  }
  const open = el('button', { className: 'cr-button', type: 'button', textContent: g.status === 'synthesizing' ? 'Continue' : 'Open' });
  open.addEventListener('click', () => openGeneration(g.id).catch((err) => showToast(err.message)));
  buttons.push(open);
  const remove = el('button', { className: 'cr-button cr-button-danger', type: 'button', textContent: 'Delete' });
  remove.addEventListener('click', async () => {
    if (!confirm('Delete this audio? It cannot be restored.')) return;
    await api(`/api/generations/${g.id}`, { method: 'DELETE' }).catch((err) => showToast(err.message));
    if (current?.g.id === g.id) {
      current = null;
      $('result').hidden = true;
      $('result-empty').hidden = false;
    }
    history.show();
  });
  buttons.push(remove);
  return el('li', { className: 'voice-item' },
    el('p', { className: 'voice-title', textContent: g.title }),
    el('p', { className: 'muted', textContent: meta(g) }),
    status ? el('p', { className: g.status === 'failed' ? 'voice-error' : 'muted', textContent: status }) : null,
    audio,
    el('div', { className: 'voice-row' }, buttons));
}

// ---- Models ----

function modelStatus(m) {
  const d = state.download?.id === m.id ? state.download : null;
  if (d) return { text: `${d.stage === 'checking' ? 'Checking' : 'Downloading'}: ${size(d.received)} of ${size(d.total)}`, share: d.received / d.total };
  if (state.queue.includes(m.id)) return { text: 'Waiting to download', share: 0 };
  if (m.ready) return { text: m.bundled ? 'Included · ready' : 'Installed', share: null };
  if (m.error) return { text: `Download failed: ${m.error}`, share: null, error: true };
  if (m.missingBytes < m.size) return { text: `Partly downloaded: ${size(m.size - m.missingBytes)} of ${size(m.size)}`, share: null };
  return { text: m.bundled ? 'Included · downloads on first start' : `Not installed · ${size(m.size)}`, share: null };
}

function modelCard(m) {
  const st = modelStatus(m);
  const active = state.download?.id === m.id || state.queue.includes(m.id);
  const actions = [];
  if (!m.ready && !active) {
    const b = el('button', { className: 'cr-button cr-button-primary', type: 'button', textContent: m.missingBytes < m.size ? 'Resume' : m.bundled ? 'Download now' : 'Install' });
    b.addEventListener('click', () => api(`/api/models/${m.id}/download`, { method: 'POST' }).then(refresh, (err) => showToast(err.message)));
    actions.push(b);
  }
  if (active) {
    const b = el('button', { className: 'cr-button', type: 'button', textContent: 'Pause' });
    b.addEventListener('click', () => api(`/api/models/${m.id}/cancel`, { method: 'POST' }).then(refresh, (err) => showToast(err.message)));
    actions.push(b);
  }
  if (m.ready && !m.bundled) {
    const b = el('button', { className: 'cr-button', type: 'button', textContent: 'Remove' });
    b.addEventListener('click', async () => {
      if (!confirm(`Remove ${m.name} (${size(m.size + (m.stress?.made ? m.stress.size : 0))}) from this computer? You can install it again later.`)) return;
      await api(`/api/models/${m.id}`, { method: 'DELETE' }).then(refresh, (err) => showToast(err.message));
      voiceCache.delete(m.id);
    });
    actions.push(b);
  }
  const notes = [];
  const missing = engineMissing(m);
  if (missing) notes.push(missing);
  if (m.runs === 'whisper' && !state.engines.whisper?.installed) notes.push('Install the whisper.cpp engine in Crealika Desktop, Engines, to use this model.');
  if (m.nonCommercial) notes.push('Non-commercial use only.');
  const extra = m.enhancer ? modelById(m.enhancer) : null;
  const removeExtra = extra?.ready ? el('button', { className: 'voice-link', type: 'button', textContent: 'Remove enhancement' }) : null;
  removeExtra?.addEventListener('click', async () => {
    if (!confirm(`Remove the sound enhancement (${size(extra.size)}) from this computer? You can download it again later.`)) return;
    try {
      await api(`/api/models/${extra.id}`, { method: 'DELETE' });
      form.enhance = false;
      saveForm();
      await refresh();
    } catch (err) {
      showToast(err.message);
    }
  });
  const track = st.share !== null ? el('div', { className: 'cr-busy-track' }, el('div', { className: 'cr-busy-bar', style: `width: ${Math.round(st.share * 100)}%` })) : null;
  return el('li', { className: 'voice-panel voice-model' },
    el('div', { className: 'voice-model-head' },
      el('h3', { textContent: m.name }),
      el('span', { className: `voice-badge${m.ready ? ' is-ready' : ''}`, textContent: m.bundled ? 'Included' : m.ready ? 'Installed' : 'Optional' })),
    el('p', { textContent: m.summary }),
    m.languages.length ? el('p', { className: 'muted', textContent: `Languages: ${m.languages.map((l) => LANG[l] ?? l).join(', ')}` }) : null,
    el('p', { className: 'muted voice-small' }, 'License: ', el('a', { href: m.source, target: '_blank', rel: 'noopener', textContent: m.license }), ` · ${size(m.size)}`),
    m.stress ? el('p', { className: 'muted voice-small' },
      'Russian stress marks: ', el('a', { href: m.stress.source, target: '_blank', rel: 'noopener', textContent: 'adapter' }),
      ` (${m.stress.license}), ${m.stress.made ? `ready, ${size(m.stress.size)} on the disk` : `takes ${size(m.stress.size)} more from the first text with marks`}.`) : null,
    extra ? el('p', { className: 'muted voice-small' },
      'Sound enhancement: ', el('a', { href: extra.source, target: '_blank', rel: 'noopener', textContent: 'Mat-TTS v3' }),
      ` (${extra.license}), ${extra.ready ? `ready, ${size(extra.size)} on the disk` : `${size(extra.size)}, turned on under the voice on the Synthesis tab`}.`) : null,
    removeExtra,
    notes.length ? el('p', { className: 'voice-hint', textContent: notes.join(' ') }) : null,
    el('p', { className: `voice-hint${st.error ? ' is-error' : ' muted'}`, textContent: st.text }),
    track,
    actions.length ? el('div', { className: 'voice-row' }, actions) : null);
}

function renderModels() {
  if (!state) return;
  $('models-tts').replaceChildren(...state.models.filter((m) => m.kind === 'tts').map(modelCard));
  $('models-asr').replaceChildren(...state.models.filter((m) => m.kind === 'asr').map(modelCard));
  $('models-collections').replaceChildren(...state.collections.map(collections.card));
  $('models-dir').textContent = `Models are kept in ${state.models[0]?.dir.replace(/[\\/][^\\/]+[\\/][^\\/]+$/, '') ?? ''}, where other Crealika Desktop services can use them too.`;
  const cards = state.gpu.cards.length ? state.gpu.cards.join(', ') : 'none found';
  $('device-gpu').textContent = state.gpu.real
    ? `Graphics card: ${cards}. Silero runs on it and Kokoro in the background at full precision; the page stays free.`
    : `No separate graphics card was found (${cards}), so Kokoro and Silero run in this window on the processor.`;
  for (const input of document.querySelectorAll('input[name="run-on"]')) input.checked = input.value === state.settings.runOn;
  const r = state.runtime;
  const d = state.download?.id === 'onnxruntime' ? state.download : null;
  const wanted = state.settings.runOn === 'gpu' || (state.settings.runOn === 'auto' && state.gpu.real);
  $('device-runtime').textContent = !wanted ? ''
    : d ? `Downloading graphics card support (ONNX Runtime): ${size(d.received)} of ${size(d.total)}`
      : r?.ready ? 'Graphics card support (ONNX Runtime) is ready.'
        : r?.error ? `Graphics card support failed to download: ${r.error}` : 'Graphics card support (ONNX Runtime) will download first.';
}

for (const input of document.querySelectorAll('input[name="run-on"]')) {
  input.addEventListener('change', () => api('/api/settings', { method: 'PUT', body: { runOn: input.value } }).then(refresh, (err) => showToast(err.message)));
}

// ---- Transcription ----

let trFile = null;
let trResult = null;
let trBusy = false;
const drop = createDropzone({
  label: 'Drop an audio or video file here, or click to choose',
  hint: 'WAV, MP3, OGG, M4A, WEBM and other formats your system can play',
  accept: 'audio/*,video/*',
  onFile: (file) => {
    trFile = file;
    $('tr-history').value = '';
    $('tr-file').textContent = `${file.name} · ${size(file.size)}`;
  },
});
$('tr-drop').append(drop.element);

const TR_KEY = 'voice.transcribe';
const trForm = { model: 'whisper-base', language: 'auto' };
try {
  Object.assign(trForm, JSON.parse(localStorage.getItem(TR_KEY) ?? '{}'));
} catch {
  // the defaults
}

async function renderTranscribe() {
  if (!state) return;
  const asr = state.models.filter((m) => m.kind === 'asr');
  if (!asr.find((m) => m.id === trForm.model)?.ready) trForm.model = asr.find((m) => m.ready)?.id ?? trForm.model;
  $('tr-model').replaceChildren(...asr.map((m) => option(m.id, m.ready ? m.name : `${m.name} (not installed)`, { selected: m.id === trForm.model, disabled: !m.ready })));
  $('tr-language').replaceChildren(...state.languages.map((l) => option(l, LANG[l] ?? l, { selected: l === trForm.language })));
  const notes = [];
  if (!asr.some((m) => m.ready)) notes.push('Install a Whisper model on the Models tab first.');
  if (!state.engines.whisper?.installed) notes.push('Install the whisper.cpp engine in Crealika Desktop, Engines.');
  $('tr-note').textContent = notes.join(' ');
  $('tr-run').disabled = notes.length > 0 || trBusy;
  try {
    const page = await api('/api/generations?limit=50');
    const keep = $('tr-history').value;
    $('tr-history').replaceChildren(option('', '—'), ...page.items.filter((g) => g.status === 'done').map((g) => option(g.id, `${g.title.slice(0, 60)} · ${clock(g.duration)}`, { selected: g.id === keep })));
  } catch {
    // no history list
  }
}
$('tr-model').addEventListener('change', () => {
  trForm.model = $('tr-model').value;
  localStorage.setItem(TR_KEY, JSON.stringify(trForm));
});
$('tr-language').addEventListener('change', () => {
  trForm.language = $('tr-language').value;
  localStorage.setItem(TR_KEY, JSON.stringify(trForm));
});
$('tr-history').addEventListener('change', () => {
  if ($('tr-history').value) {
    trFile = null;
    $('tr-file').textContent = '';
  }
});

$('tr-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('tr-error').textContent = '';
  const fromHistory = $('tr-history').value;
  if (!trFile && !fromHistory) {
    $('tr-error').textContent = 'Choose an audio file or a result from History';
    return;
  }
  trBusy = true;
  $('tr-run').disabled = true;
  const progress = createBusy({ title: 'Reading the audio', startedAt: Date.now(), elapsed: (s) => clock(s) });
  $('tr-progress').replaceChildren(progress.element);
  try {
    const file = trFile ?? (await fetch(`/api/generations/${fromHistory}/audio`).then((r) => r.blob()));
    const { bytes, duration } = await toWav16k(file);
    if (bytes.length > state.limits.transcribeBytes) throw new Error(`The recording is too long (${clock(duration)})`);
    progress.update({ title: 'Transcribing', hint: `${clock(duration)} of audio` });
    trResult = await api(`/api/transcribe?model=${encodeURIComponent(trForm.model)}&language=${encodeURIComponent(trForm.language)}`, { method: 'POST', raw: bytes });
    $('tr-text').value = trResult.text;
    for (const id of ['tr-copy', 'tr-txt', 'tr-srt', 'tr-to-synth']) $(id).disabled = !trResult.text;
  } catch (err) {
    $('tr-error').textContent = err.message;
  } finally {
    progress.stop();
    progress.element.remove();
    trBusy = false;
    renderTranscribe();
  }
});

const srt = (segments) => segments.map((s, i) => {
  const t = (x) => {
    const ms = Math.round(x * 1000);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  return `${i + 1}\n${t(s.start)} --> ${t(s.end)}\n${s.text}\n`;
}).join('\n');

$('tr-copy').addEventListener('click', () => navigator.clipboard.writeText($('tr-text').value).then(() => showToast('Copied'), () => showToast('Could not copy')));
$('tr-txt').addEventListener('click', () => download('transcript.txt', $('tr-text').value));
$('tr-srt').addEventListener('click', () => download('transcript.srt', srt(trResult?.segments ?? []), 'application/x-subrip'));
$('tr-to-synth').addEventListener('click', () => {
  $('text').value = $('tr-text').value;
  $('text').dispatchEvent(new Event('input'));
  selectTab('synth');
});

// ---- Voices ----

const collections = createCollections({
  api, el, option, size, clock, refresh,
  collections: () => state?.collections ?? [],
  languageName: (code) => LANG[code] ?? code,
  onUse: (collection, voice, file) => voicesTab.useClip(collection, voice, file),
});

const voicesTab = createVoicesTab({
  api, el, option, clock, engineMissing,
  models: ttsModels,
  onBrowse: () => collections.open(),
  // The Whisper model chosen on the Transcription tab when it is there, else any installed one.
  transcriber() {
    const ready = (state?.models ?? []).filter((m) => m.kind === 'asr' && m.ready);
    if (!ready.length) return { missing: 'To transcribe automatically, install a Whisper model on the Models tab.' };
    if (!state.engines.whisper?.installed) return { missing: 'To transcribe automatically, install the whisper.cpp engine in Crealika Desktop, Engines.' };
    return ready.find((m) => m.id === trForm.model) ?? ready[0];
  },
  onChanged() {
    voiceCache.clear();
    renderVoices();
  },
});

// ---- start ----

await refresh();
// The shared session can change while the launcher has focus.
window.addEventListener('focus', () => refresh().catch((err) => console.error(err)));
// A backend generation that is still running (the window was reopened) is shown again.
if (state.running) openGeneration(state.running).catch(() => {});
