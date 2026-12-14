// The Voices tab: custom voices of the models that clone a voice from a recording. The form above the
// list makes a voice and edits one: the recording, its part and loudness, the transcript, speed and
// pitch, and the demo text, which the voice reads on trial before it is saved, and for its demo after.
import { createBusy, createDropzone, createSlider, showToast } from '/crealika-ui-core/crealika-ui.js';
import { adjust, resample, speedFactor, VOICE_PITCH, VOICE_SPEED } from '/audio/dsp.js';
import { cutReference, LOUDNESS, loudness, normalizeGain, peak, quietEnd, REFERENCE } from '/audio/reference.js';
import { decodeWav, encodeWav } from '/audio/wav.js';
import { decodeMono } from '/engines/client.js';
import { attachTagSuggestions } from '/tags-input.js';
import { createWaveform } from '/waveform.js';
import { exactWords } from '/text/match.js';

const $ = (id) => document.getElementById(id);
const DEMO_TEXT = 'Hello! This is how I sound. Give me any text, and I will read it aloud.';
// The same in the language of the voice (escaped to keep the source ASCII).
const DEMO_TEXTS = {
  ru: '\u041f\u0440\u0438\u0432\u0435\u0442! \u0422\u0430\u043a \u0437\u0432\u0443\u0447\u0438\u0442 \u043c\u043e\u0439 \u0433\u043e\u043b\u043e\u0441. \u0414\u0430\u0439\u0442\u0435 \u043c\u043d\u0435 \u043b\u044e\u0431\u043e\u0439 \u0442\u0435\u043a\u0441\u0442, \u0438 \u044f \u043f\u0440\u043e\u0447\u0438\u0442\u0430\u044e \u0435\u0433\u043e \u0432\u0441\u043b\u0443\u0445.',
};
const signed = (v, digits) => `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`;
const speedText = (v) => (v ? `${signed(v, 2)} (×${speedFactor(v).toFixed(2)})` : 'Normal');
const pitchText = (v) => (v ? `${signed(v, 1)} semitones` : 'Normal');

/**
 * deps: api, el, option, clock from the page; models(): speech models; engineMissing(model);
 * transcriber(): { id, name } of the Whisper model to use, or { missing } with the reason;
 * onBrowse(): opens the voice collections; onChanged(): the list of voices changed.
 */
export function createVoicesTab({ api, el, option, clock, models, engineMissing, transcriber, onBrowse, onChanged }) {
  let modelId = null;
  let voices = [];
  let poll = null;
  // The voice being edited, or null for a new one.
  let editing = null;
  // { samples, rate, duration, measured, file: the WAV to upload or null when it is already kept, name,
  // script: the text of the whole recording when it is known }
  let recording = null;
  let selection = { start: 0, end: 0 };
  let dirty = false;
  let saving = false;
  let transcribing = false;
  let opened = 0;
  // The voice read on trial: { controller } while the model reads; then { samples, rate } as the model read
  // them, with { audio, url } of the player, where speed and pitch are applied.
  let trial = null;
  let retune = null;

  const model = () => models().find((m) => m.id === modelId);

  // ---- the form ----

  const drop = createDropzone({
    label: 'Choose a recording of the voice',
    hint: 'or drop an audio or video file here. A few seconds to half a minute of one clear voice, without music, works best.',
    accept: 'audio/*,video/*',
    onFile: (file) => openFile(file),
  });
  $('cv-drop').append(drop.element);
  const wave = createWaveform({
    onChange: (next) => {
      selection = next;
      for (const name of ['start', 'end']) if (document.activeElement !== $(`cv-${name}`)) $(`cv-${name}`).value = next[name].toFixed(2);
      $('cv-length').textContent = `${(next.end - next.start).toFixed(1)} s chosen`;
      sourceChanged();
    },
  });
  $('cv-wave').append(wave.element);
  const target = createSlider({
    label: 'Loudness of the whole recording', ...LOUDNESS, value: LOUDNESS.default, format: (v) => `${signed(v, 0)} LUFS`,
    onInput: () => {
      renderLoudness();
      sourceChanged();
    },
  });
  $('cv-loudness').append(target.element);
  const speed = createSlider({ label: 'Speed', ...VOICE_SPEED, value: 0, format: speedText, onInput: () => tuned() });
  const pitch = createSlider({ label: 'Pitch', ...VOICE_PITCH, value: 0, format: pitchText, onInput: () => tuned() });
  $('cv-speed').append(speed.element);
  $('cv-pitch').append(pitch.element);
  attachTagSuggestions($('cv-demo'), { enabled: () => Boolean(model()?.controlTags) });

  function changed() {
    dirty = true;
    stopListening();
  }

  // What the model hears or reads is different now: the trial no longer shows how the voice sounds.
  function sourceChanged() {
    changed();
    dropTrial();
  }
  // Speed and pitch are applied to what the model has read, so the trial only needs a new sound.
  function tuned() {
    changed();
    if (!trial?.samples) return;
    clearTimeout(retune);
    retune = setTimeout(playTrial, 250);
  }
  const tuning = () => ({ speed: speedFactor(speed.value), pitch: pitch.value });

  const gain = () => normalizeGain(recording.measured, $('cv-normalize').checked ? target.value : null);

  function renderLoudness() {
    target.setDisabled(!$('cv-normalize').checked);
    if (!recording) return;
    const g = gain();
    wave.setGain(g.gain);
    $('cv-loudness-note').textContent = `The file is at ${signed(recording.measured.loudness, 0)} LUFS.`
      + (g.limited ? ` Its peaks allow ${signed(recording.measured.loudness + 20 * Math.log10(g.gain), 0)} LUFS at most without distortion.` : '');
  }

  function setRecording(next, chosen) {
    recording = next;
    $('cv-audio').hidden = !next;
    $('cv-file').textContent = next ? [next.name, clock(next.duration)].filter(Boolean).join(' · ') : '';
    if (next) {
      wave.setAudio(next.samples, next.rate);
      wave.setSelection(chosen ?? { start: 0, end: Math.min(next.duration, REFERENCE.max) }, 'end');
      renderLoudness();
    }
    renderForm();
  }

  function measured(samples, rate, name, file) {
    const r = { samples, rate, name, file, duration: samples.length / rate, measured: { loudness: loudness(samples, rate), peak: peak(samples) } };
    if (!Number.isFinite(r.measured.loudness)) throw new Error('The recording is silent');
    return r;
  }

  // True when the recording was taken.
  async function openFile(file) {
    const turn = ++opened;
    $('cv-error').textContent = '';
    $('cv-file').textContent = `Reading ${file.name}`;
    try {
      const samples = await decodeMono(file, REFERENCE.rate, REFERENCE.maxRecording).catch((err) => {
        throw err instanceof DOMException ? new Error('This file has no audio your system can play') : err;
      });
      if (turn !== opened) return false;
      if (samples.length < REFERENCE.min * REFERENCE.rate) throw new Error('The recording is shorter than a second');
      stopListening();
      setRecording(measured(samples, REFERENCE.rate, file.name, encodeWav(samples, REFERENCE.rate)));
      // The old transcript belongs to the old recording.
      $('cv-transcript').value = '';
      sourceChanged();
      return true;
    } catch (err) {
      if (turn !== opened) return false;
      $('cv-error').textContent = err.message;
      $('cv-file').textContent = recording?.name ?? '';
      return false;
    }
  }

  // A clip of a voice collection fills the form: a new voice, or another recording for the one being edited.
  // Clips without an exact transcript are long: a part up to a pause is chosen and transcribed.
  function useClip(collection, v, file) {
    if (saving || (!editing && !leaveForm())) return false;
    if (!editing) {
      fill(null);
      $('cv-name').value = v.name.slice(0, $('cv-name').maxLength).trim();
      $('cv-gender').value = v.gender ?? '';
      $('cv-demo').value = DEMO_TEXTS[v.language] ?? DEMO_TEXT;
    }
    $('cv-form').scrollIntoView({ block: 'start', behavior: 'smooth' });
    openFile(file).then((taken) => {
      if (!taken) return;
      if (v.transcript) {
        $('cv-transcript').value = v.transcript;
        return;
      }
      recording.script = v.script;
      wave.setSelection({ start: 0, end: quietEnd(recording.samples, recording.rate) }, 'end');
      if (!transcriber().missing) transcribe();
    });
    return true;
  }
  $('cv-browse').addEventListener('click', onBrowse);

  function fill(v) {
    editing = v;
    $('cv-title').textContent = v ? `Edit ${v.name}` : 'Add a voice';
    $('cv-name').value = v?.name ?? '';
    $('cv-gender').value = v?.gender ?? '';
    $('cv-transcript').value = v?.transcript ?? '';
    $('cv-demo').value = v?.demoText ?? DEMO_TEXT;
    $('cv-normalize').checked = v ? v.loudness !== null : true;
    target.setValue(v?.loudness ?? LOUDNESS.default);
    speed.setValue(v?.speed ?? 0);
    pitch.setValue(v?.pitch ?? 0);
    $('cv-error').textContent = '';
    opened++;
    stopListening();
    dropTrial();
    setRecording(null);
    dirty = false;
  }

  const leaveForm = () => !dirty || confirm('Leave this voice without saving the changes?');

  async function edit(v) {
    if (saving || !leaveForm()) return;
    fill(v);
    renderList();
    $('cv-form').scrollIntoView({ block: 'start', behavior: 'smooth' });
    const turn = opened;
    try {
      const res = await fetch(`/api/voices/${v.id}/recording`);
      if (!res.ok) throw new Error('The recording of this voice is missing; choose it again');
      const { rate, samples } = decodeWav(await res.arrayBuffer());
      if (turn !== opened) return;
      setRecording(measured(samples, rate, v.fileName, null), { start: v.start, end: v.end });
      dirty = false;
    } catch (err) {
      if (turn === opened) $('cv-error').textContent = err.message;
    }
  }

  function renderForm() {
    const m = model();
    const blocked = Boolean(!m?.ready || saving || trial?.controller || editing?.demo.making);
    $('cv-save').disabled = blocked;
    $('cv-try').disabled = blocked || !recording || transcribing;
    $('cv-save').textContent = editing ? 'Save' : 'Create voice';
    $('cv-cancel').hidden = !editing;
    $('cv-delete').hidden = !editing;
    $('cv-delete').disabled = saving;
    const t = transcriber();
    $('cv-transcribe').disabled = !recording || transcribing || Boolean(t.missing);
    $('cv-transcribe').textContent = transcribing ? 'Transcribing' : 'Transcribe';
    $('cv-transcribe-note').textContent = t.missing ?? `${t.name} writes down the chosen part. Check the result: an exact transcript makes the voice more alike.`;
  }

  for (const id of ['cv-name', 'cv-gender', 'cv-transcript', 'cv-demo']) {
    $(id).addEventListener('input', () => {
      dirty = true;
      if (id === 'cv-transcript' || id === 'cv-demo') dropTrial();
    });
  }
  $('cv-normalize').addEventListener('change', () => {
    renderLoudness();
    sourceChanged();
  });
  for (const name of ['start', 'end']) {
    $(`cv-${name}`).addEventListener('change', () => {
      const value = Number($(`cv-${name}`).value);
      if (recording) wave.setSelection({ ...selection, [name]: Number.isFinite(value) ? value : selection[name] }, name);
      $(`cv-${name}`).value = selection[name].toFixed(2);
    });
  }
  $('cv-tune-reset').addEventListener('click', () => {
    speed.setValue(0);
    pitch.setValue(0);
    tuned();
  });

  // ---- listening to the chosen part ----

  let listening = null;
  function stopListening() {
    if (!listening) return;
    listening.audio.pause();
    URL.revokeObjectURL(listening.url);
    cancelAnimationFrame(listening.frame);
    listening = null;
    wave.setPlayhead(null);
    $('cv-listen').textContent = 'Listen to the chosen part';
  }
  $('cv-listen').addEventListener('click', () => {
    if (listening) return stopListening();
    if (!recording) return;
    trial?.audio?.pause();
    const part = cutReference(recording.samples, recording.rate, { ...selection, gain: gain().gain });
    const { speed: faster, pitch: higher } = tuning();
    const bytes = encodeWav(adjust(part, recording.rate, { speed: faster, pitch: higher }), recording.rate);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    const audio = new Audio(url);
    const mine = { audio, url, frame: 0 };
    listening = mine;
    const { start } = selection;
    const follow = () => {
      if (listening !== mine) return;
      wave.setPlayhead(Math.min(start + audio.currentTime * faster, selection.end));
      mine.frame = requestAnimationFrame(follow);
    };
    audio.addEventListener('ended', stopListening);
    audio.play().then(follow, (err) => {
      if (listening !== mine) return;
      stopListening();
      showToast(err.message);
    });
    $('cv-listen').textContent = 'Stop';
  });

  // ---- transcript ----

  $('cv-transcribe').addEventListener('click', () => {
    if (!$('cv-transcript').value.trim() || confirm('Replace the transcript?')) transcribe();
  });
  async function transcribe() {
    const { id } = transcriber();
    const turn = opened;
    transcribing = true;
    $('cv-error').textContent = '';
    renderForm();
    try {
      const part = cutReference(recording.samples, recording.rate, { ...selection, gain: gain().gain });
      const bytes = encodeWav(resample(part, 16000 / recording.rate), 16000);
      const { text } = await api(`/api/transcribe?model=${encodeURIComponent(id)}&language=auto`, { method: 'POST', raw: bytes });
      if (turn !== opened) return;
      if (!text) throw new Error('No speech was found in the chosen part');
      // A recording with a known text gets its exact words.
      $('cv-transcript').value = (recording.script && exactWords(recording.script, text)) || text.replace(/\s+/g, ' ');
      dirty = true;
      dropTrial();
    } catch (err) {
      if (turn === opened) $('cv-error').textContent = err.message;
    } finally {
      transcribing = false;
      renderForm();
    }
  }

  // ---- trying the voice before it is saved ----

  function dropTrial() {
    clearTimeout(retune);
    const old = trial;
    trial = null;
    $('cv-tried').hidden = true;
    $('cv-tried').replaceChildren();
    if (!old) return;
    old.controller?.abort();
    old.audio?.pause();
    if (old.url) URL.revokeObjectURL(old.url);
    renderForm();
  }

  // The player with what the model has read, at the speed and pitch of the form.
  function playTrial() {
    const { samples, rate } = trial;
    if (trial.url) URL.revokeObjectURL(trial.url);
    trial.url = URL.createObjectURL(new Blob([encodeWav(adjust(samples, rate, tuning()), rate)], { type: 'audio/wav' }));
    if (!trial.audio) {
      trial.audio = el('audio', { className: 'voice-player', controls: true });
      trial.audio.addEventListener('play', stopListening);
      $('cv-tried').replaceChildren(trial.audio);
    }
    trial.audio.src = trial.url;
  }

  $('cv-try').addEventListener('click', async () => {
    if (!recording || trial?.controller) return;
    stopListening();
    dropTrial();
    $('cv-error').textContent = '';
    const mine = { controller: new AbortController() };
    trial = mine;
    const stop = el('button', { className: 'cr-button', type: 'button', textContent: 'Stop' });
    stop.addEventListener('click', dropTrial);
    $('cv-tried').replaceChildren(createBusy({ title: 'Reading the demo text', hint: 'The first time takes longer: the model has to load.', action: stop }).element);
    $('cv-tried').hidden = false;
    renderForm();
    try {
      const query = new URLSearchParams({ model: modelId, ...(editing ? { voice: editing.id } : {}) });
      const res = await fetch(`/api/voices/trial?${query}`, { method: 'POST', body: formBody(), signal: mine.controller.signal });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? `HTTP ${res.status}`);
      const { rate, samples } = decodeWav(await res.arrayBuffer());
      if (trial !== mine) return;
      trial = { samples, rate };
      playTrial();
      trial.audio.play().catch(() => {});
    } catch (err) {
      if (trial !== mine) return;
      dropTrial();
      $('cv-error').textContent = err.message;
    } finally {
      renderForm();
    }
  });

  // ---- saving and deleting ----

  function formBody() {
    const body = new FormData();
    body.append('voice', JSON.stringify({
      name: $('cv-name').value,
      gender: $('cv-gender').value,
      ...selection,
      loudness: $('cv-normalize').checked ? target.value : null,
      transcript: $('cv-transcript').value,
      speed: speed.value,
      pitch: pitch.value,
      demoText: $('cv-demo').value,
    }));
    if (recording.file) body.append('recording', new File([recording.file], recording.name || 'recording.wav', { type: 'audio/wav' }));
    return body;
  }

  $('cv-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    $('cv-error').textContent = recording ? '' : 'Choose a recording of the voice';
    if (!recording) return;
    const body = formBody();
    saving = true;
    renderForm();
    try {
      const { voice } = editing
        ? await api(`/api/voices/${editing.id}`, { method: 'PUT', form: body })
        : await api(`/api/voices?model=${encodeURIComponent(modelId)}`, { method: 'POST', form: body });
      showToast(voice.demo.ready || voice.demo.making ? `${voice.name} is saved` : `${voice.name} is saved. Make its demo when the current text is read.`);
      fill(null);
      onChanged();
      await load();
    } catch (err) {
      $('cv-error').textContent = err.message;
    } finally {
      saving = false;
      renderForm();
    }
  });
  $('cv-cancel').addEventListener('click', () => {
    if (!leaveForm()) return;
    fill(null);
    renderList();
  });
  $('cv-delete').addEventListener('click', async () => {
    const v = editing;
    if (!confirm(`Delete the voice ${v.name} and its recording? It cannot be restored. Texts already read stay in History.`)) return;
    try {
      await api(`/api/voices/${v.id}`, { method: 'DELETE' });
      fill(null);
      onChanged();
      await load();
    } catch (err) {
      $('cv-error').textContent = err.message;
    }
  });

  // ---- the list ----

  // Players stay in place while the list is refreshed.
  const players = new Map();
  function playerOf(v) {
    const src = `/api/voices/${v.id}/demo?at=${encodeURIComponent(v.updatedAt)}`;
    if (players.get(v.id)?.src !== src) {
      players.get(v.id)?.audio.pause();
      players.set(v.id, { src, audio: el('audio', { className: 'voice-player', controls: true, preload: 'none', src }) });
    }
    return players.get(v.id).audio;
  }

  function item(v) {
    const actions = [];
    let state = null;
    if (v.demo.making) state = createBusy({ title: 'Making the demo', hint: 'The first one takes longer: the model has to load.' }).element;
    else if (v.demo.ready) state = playerOf(v);
    else {
      state = el('p', { className: v.demo.error ? 'voice-error' : 'muted', textContent: v.demo.error ? `The demo failed: ${v.demo.error}` : 'No demo yet.' });
      const make = el('button', { className: 'cr-button', type: 'button', textContent: 'Make the demo' });
      make.addEventListener('click', () => api(`/api/voices/${v.id}/demo`, { method: 'POST' }).then(load, (err) => showToast(err.message)));
      actions.push(make);
    }
    const change = el('button', { className: 'cr-button', type: 'button', textContent: 'Edit', disabled: v.demo.making });
    change.addEventListener('click', () => edit(v));
    actions.push(change);
    const bits = [v.gender, `${(v.end - v.start).toFixed(1)} s of recording`];
    if (v.speed) bits.push(`speed ${speedText(v.speed)}`);
    if (v.pitch) bits.push(`pitch ${pitchText(v.pitch)}`);
    return el('li', { className: `voice-item${editing?.id === v.id ? ' is-edited' : ''}` },
      el('p', { className: 'voice-title', textContent: v.name }),
      el('p', { className: 'muted', textContent: bits.join(' · ') }),
      state,
      el('div', { className: 'voice-row' }, actions));
  }

  let shown = '';
  function renderList() {
    const key = JSON.stringify([voices, editing?.id]);
    $('cv-empty').hidden = voices.length > 0;
    if (key === shown) return;
    shown = key;
    // A playing demo would stop when its player moves, so only a changed list is drawn again.
    for (const id of players.keys()) if (!voices.some((v) => v.id === id)) players.delete(id);
    $('cv-list').replaceChildren(...voices.map(item));
  }

  async function load() {
    clearTimeout(poll);
    const id = modelId;
    if (!model()?.cloning) return;
    try {
      const list = (await api(`/api/voices?model=${encodeURIComponent(id)}`)).voices;
      if (id !== modelId) return;
      voices = list;
      renderList();
    } catch (err) {
      showToast(err.message);
    }
    clearTimeout(poll);
    if (voices.some((v) => v.demo.making)) poll = setTimeout(load, 1000);
  }

  // ---- the model ----

  let lastModels = '';
  function render() {
    const list = models();
    modelId ??= (list.find((m) => m.cloning && m.ready) ?? list.find((m) => m.cloning) ?? list[0])?.id;
    const key = JSON.stringify(list.map((m) => [m.id, m.ready]));
    if (key !== lastModels) {
      lastModels = key;
      $('cv-model').replaceChildren(...list.map((m) => option(m.id, m.ready ? m.name : `${m.name} (not installed)`, { selected: m.id === modelId })));
    }
    const m = model();
    $('cv-custom').hidden = !m?.cloning;
    const notes = [];
    if (m && !m.cloning) {
      const able = list.filter((x) => x.cloning).map((x) => x.name);
      notes.push(`${m.name} does not support custom voices.${able.length ? ` Choose ${able.join(' or ')} to add your own.` : ''}`);
    } else if (m) {
      if (!m.ready) notes.push(`${m.name} is not downloaded yet: see the Models tab.`);
      else if (engineMissing(m)) notes.push(engineMissing(m));
      if (m.nonCommercial) notes.push(`${m.name}: non-commercial use only (${m.license}).`);
    }
    $('cv-note').textContent = notes.join(' ');
    renderForm();
  }

  $('cv-model').addEventListener('change', () => {
    if (!leaveForm()) {
      $('cv-model').value = modelId;
      return;
    }
    modelId = $('cv-model').value;
    voices = [];
    fill(null);
    render();
    renderList();
    load();
  });

  fill(null);
  return {
    render,
    useClip,
    show() {
      render();
      load();
    },
    hide() {
      stopListening();
      trial?.audio?.pause();
    },
  };
}
