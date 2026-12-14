// Custom voices: voices cloned from the user's own recordings, for the models that take a reference.
//
// <data>/voices/<id>/voice.json       name, gender, transcript, the chosen part, loudness, speed and pitch
// <data>/voices/<id>/recording.wav    the whole recording (24 kHz mono), so that the part can be changed
// <data>/voices/<id>/reference.wav    what the model hears: the chosen part, normalized
// <data>/voices/<id>/demo-source.wav  the demo text as the model read it
// <data>/voices/<id>/demo.wav         the same with the voice's speed and pitch
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { adjust, resample, speedFactor, VOICE_PITCH, VOICE_SPEED } from '../public/audio/dsp.js';
import { cutReference, LOUDNESS, loudness, normalizeGain, peak, REFERENCE } from '../public/audio/reference.js';
import { decodeWav, encodeWav } from '../public/audio/wav.js';
import { splitText } from '../public/text/sentences.js';

export const VOICE_LIMITS = Object.freeze({ name: 60, transcript: 2000, demoText: 500, recordingBytes: (REFERENCE.maxRecording + 1) * REFERENCE.rate * 2 + 1024 });
const ID_RE = /^custom-[0-9a-f]{12}$/;
const FILES = { recording: 'recording.wav', reference: 'reference.wav', demo: 'demo.wav' };
const SENTENCE_PAUSE = 0.15;

export class VoiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (message) => new VoiceError(400, 'bad_voice', message);

function text(value, max, missing, name) {
  const s = String(value ?? '').trim();
  if (!s) throw bad(missing);
  if (s.length > max) throw bad(`${name} is longer than ${max} characters`);
  return s;
}

function number(value, { min, max }, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`${name} must be from ${min} to ${max}`);
  return n;
}

/** Checks what the sound of the voice depends on; duration is the length of the recording in seconds. */
function soundFields(input, duration) {
  const start = number(input.start, { min: 0, max: duration }, 'The start');
  const end = number(input.end, { min: 0, max: duration + 0.01 }, 'The end');
  const length = end - start;
  if (length < REFERENCE.min - 0.01 || length > REFERENCE.max + 0.01) throw bad(`Choose a part of the recording from ${REFERENCE.min} to ${REFERENCE.max} seconds long`);
  return {
    start,
    end,
    loudness: input.loudness === null ? null : number(input.loudness, LOUDNESS, 'Loudness'),
    transcript: text(input.transcript, VOICE_LIMITS.transcript, 'Type what is said in the chosen part, or transcribe it', 'The transcript').replace(/\s+/g, ' '),
    demoText: text(input.demoText, VOICE_LIMITS.demoText, 'Type a text for the demo', 'The demo text'),
  };
}

/** Checks the whole form. */
export function voiceFields(input, duration) {
  if (!['male', 'female'].includes(input.gender)) throw bad('Choose male or female');
  return {
    name: text(input.name, VOICE_LIMITS.name, 'Name the character', 'The name').replace(/\s+/g, ' '),
    gender: input.gender,
    ...soundFields(input, duration),
    speed: number(input.speed, VOICE_SPEED, 'Speed'),
    pitch: number(input.pitch, VOICE_PITCH, 'Pitch'),
  };
}

// Everything the sound of the demo depends on, apart from speed and pitch.
const SOURCE_FIELDS = ['start', 'end', 'loudness', 'transcript', 'demoText'];

export function createCustomVoices({ dataDir, now = () => new Date() }) {
  const root = path.join(dataDir, 'voices');
  // The last voice read on trial, { key, audio }: saved unchanged, it already has its demo.
  let lastTrial = null;
  const dirOf = (id) => {
    if (!ID_RE.test(id)) throw new VoiceError(404, 'not_found', 'no such voice');
    return path.join(root, id);
  };

  async function get(id) {
    const file = path.join(dirOf(id), 'voice.json');
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
      throw new VoiceError(404, 'not_found', 'no such voice');
    }
  }

  async function put(id, name, body) {
    const file = path.join(dirOf(id), name);
    const tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
    await fs.writeFile(tmp, body);
    await fs.rename(tmp, file);
  }
  const save = async (v) => {
    await put(v.id, 'voice.json', JSON.stringify(v, null, 2));
    return v;
  };

  function readRecording(bytes) {
    let wav;
    try {
      wav = decodeWav(bytes);
    } catch (err) {
      throw bad(String(err.message ?? err));
    }
    if (wav.rate !== REFERENCE.rate) throw bad(`expected ${REFERENCE.rate} Hz audio`);
    const duration = wav.samples.length / wav.rate;
    if (duration < REFERENCE.min) throw bad('The recording is shorter than a second');
    if (duration > REFERENCE.maxRecording + 1) throw bad(`The recording is longer than ${REFERENCE.maxRecording / 60} minutes`);
    const measured = { loudness: loudness(wav.samples, wav.rate), peak: peak(wav.samples) };
    if (!Number.isFinite(measured.loudness)) throw bad('The recording is silent');
    return { ...wav, duration, measured };
  }

  const referenceOf = (wav, fields) => encodeWav(
    cutReference(wav.samples, wav.rate, { start: fields.start, end: fields.end, gain: normalizeGain(wav.measured, fields.loudness).gain }), wav.rate,
  );
  const trialKey = (model, reference, fields) => createHash('sha256').update(JSON.stringify([model, fields.transcript, fields.demoText])).update(reference).digest('hex');

  // Writes what the model hears; the demo of the voice v when it was already read on trial.
  async function writeReference(v, wav) {
    const reference = referenceOf(wav, v);
    await put(v.id, FILES.reference, reference);
    const tried = lastTrial?.key === trialKey(v.model, reference, v);
    if (tried) {
      await put(v.id, 'demo-source.wav', lastTrial.audio);
      await writeDemo(v);
    }
    return { ready: tried, error: null };
  }

  // The demo text as the model reads it with a voice, before speed and pitch: a WAV file.
  async function readDemo(demoText, voice, engine, signal) {
    const parts = [];
    for (const s of splitText(demoText)) {
      const { rate, samples } = await engine.synthesize(await engine.prepare(s.text, voice), voice, {}, { signal });
      if (parts.length) parts.push(new Float32Array(Math.round(SENTENCE_PAUSE * REFERENCE.rate)));
      parts.push(rate === REFERENCE.rate ? samples : resample(samples, REFERENCE.rate / rate));
    }
    if (!parts.length) throw bad('The demo text has nothing to read');
    const whole = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      whole.set(p, at);
      at += p.length;
    }
    return encodeWav(whole, REFERENCE.rate);
  }

  async function writeDemo(v) {
    const { rate, samples } = decodeWav(await fs.readFile(path.join(dirOf(v.id), 'demo-source.wav')));
    await put(v.id, FILES.demo, encodeWav(adjust(samples, rate, { speed: speedFactor(v.speed), pitch: v.pitch }), rate));
  }

  return {
    get,

    /** Voices of a model, or all of them, by name. */
    async list(model) {
      const ids = (await fs.readdir(root).catch(() => [])).filter((n) => ID_RE.test(n));
      const all = (await Promise.all(ids.map((id) => get(id).catch(() => null)))).filter((v) => v && (!model || v.model === model));
      return all.sort((a, b) => a.name.localeCompare(b.name) || a.createdAt.localeCompare(b.createdAt));
    },

    /** New voice; recording: bytes of a 24 kHz WAV file. The demo is made separately, if it was not read on trial. */
    async create(model, input, recording, fileName) {
      if (!recording) throw bad('Choose a recording of the voice');
      const wav = readRecording(recording);
      const fields = voiceFields(input, wav.duration);
      const id = `custom-${randomBytes(6).toString('hex')}`;
      await fs.mkdir(dirOf(id), { recursive: true });
      await put(id, FILES.recording, encodeWav(wav.samples, wav.rate));
      const demo = await writeReference({ id, model, ...fields }, wav);
      const at = now().toISOString();
      return save({ id, model, ...fields, fileName: String(fileName ?? '').slice(0, 200), duration: wav.duration, createdAt: at, updatedAt: at, demo });
    },

    /**
     * Saves the form over a voice; recording only when it was replaced. Returns the voice; its demo is
     * ready when only the name, gender, speed or pitch changed, else it has to be made again.
     */
    async update(id, input, recording, fileName) {
      const old = await get(id);
      const wav = readRecording(recording ?? (await fs.readFile(path.join(dirOf(id), FILES.recording))));
      const fields = voiceFields(input, wav.duration);
      const changed = Boolean(recording) || SOURCE_FIELDS.some((f) => fields[f] !== old[f]);
      const next = { ...old, ...fields, duration: wav.duration, updatedAt: now().toISOString() };
      if (recording) {
        next.fileName = String(fileName ?? '').slice(0, 200);
        await put(id, FILES.recording, encodeWav(wav.samples, wav.rate));
      }
      if (changed) {
        next.demo = await writeReference(next, wav);
      } else if (old.demo.ready && (fields.speed !== old.speed || fields.pitch !== old.pitch)) await writeDemo(next);
      return save(next);
    },

    async remove(id) {
      await get(id);
      await fs.rm(dirOf(id), { recursive: true, force: true });
    },

    /** Reads the demo text with an engine of synth.engine() and keeps the result. */
    async makeDemo(id, engine, { signal } = {}) {
      const v = await get(id);
      await put(id, 'demo-source.wav', await readDemo(v.demoText, id, engine, signal));
      await writeDemo(v);
      return save({ ...(await get(id)), demo: { ready: true, error: null } });
    },

    /**
     * Checks a form for a trial: { fields, read(engineFor, { signal }) }. read() returns the demo text as a
     * WAV file, before speed and pitch; engineFor({ text, file }) gives an engine whose voice `trial` is that
     * reference. recording: as in create(), or null to use the one of the saved voice id.
     */
    async trial(model, input, recording, id) {
      if (!recording && !id) throw bad('Choose a recording of the voice');
      const wav = readRecording(recording ?? (await fs.readFile(path.join(dirOf(id), FILES.recording)).catch(() => {
        throw new VoiceError(404, 'not_found', 'no such voice');
      })));
      const fields = soundFields(input, wav.duration);
      return {
        fields,
        async read(engineFor, { signal } = {}) {
          const reference = referenceOf(wav, fields);
          const file = path.join(root, `trial-${randomBytes(6).toString('hex')}.wav`);
          await fs.mkdir(root, { recursive: true });
          // Trials run one at a time; one may have been left by a service that was killed.
          for (const name of await fs.readdir(root)) if (/^trial-[0-9a-f]+\.wav$/.test(name)) await fs.rm(path.join(root, name), { force: true });
          try {
            await fs.writeFile(file, reference);
            const audio = await readDemo(fields.demoText, 'trial', await engineFor({ text: fields.transcript, file }), signal);
            lastTrial = { key: trialKey(model, reference, fields), audio };
            return audio;
          } finally {
            await fs.rm(file, { force: true });
          }
        },
      };
    },

    async failDemo(id, message) {
      return save({ ...(await get(id)), demo: { ready: false, error: message } });
    },

    file(id, name) {
      return path.join(dirOf(id), FILES[name]);
    },
  };
}
