// Custom voices: voices cloned from the user's own recordings, for the models that take a reference.
//
// <data>/voices/<id>/voice.json       name, gender, transcript, the chosen part, loudness, speed and pitch
// <data>/voices/<id>/recording.wav    the whole recording (24 kHz mono), so that the part can be changed
// <data>/voices/<id>/reference.wav    what the model hears: the chosen part, normalized
// <data>/voices/<id>/demo-source.wav  the demo text as the model read it
// <data>/voices/<id>/demo.wav         the same with the voice's speed and pitch
import { randomBytes } from 'node:crypto';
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

/** Checks the form; duration is the length of the recording in seconds. */
export function voiceFields(input, duration) {
  const start = number(input.start, { min: 0, max: duration }, 'The start');
  const end = number(input.end, { min: 0, max: duration + 0.01 }, 'The end');
  const length = end - start;
  if (length < REFERENCE.min - 0.01 || length > REFERENCE.max + 0.01) throw bad(`Choose a part of the recording from ${REFERENCE.min} to ${REFERENCE.max} seconds long`);
  if (!['male', 'female'].includes(input.gender)) throw bad('Choose male or female');
  return {
    name: text(input.name, VOICE_LIMITS.name, 'Name the character', 'The name').replace(/\s+/g, ' '),
    gender: input.gender,
    start,
    end,
    loudness: input.loudness === null ? null : number(input.loudness, LOUDNESS, 'Loudness'),
    transcript: text(input.transcript, VOICE_LIMITS.transcript, 'Type what is said in the chosen part, or transcribe it', 'The transcript').replace(/\s+/g, ' '),
    speed: number(input.speed, VOICE_SPEED, 'Speed'),
    pitch: number(input.pitch, VOICE_PITCH, 'Pitch'),
    demoText: text(input.demoText, VOICE_LIMITS.demoText, 'Type a text for the demo', 'The demo text'),
  };
}

// Everything the sound of the demo depends on, apart from speed and pitch.
const SOURCE_FIELDS = ['start', 'end', 'loudness', 'transcript', 'demoText'];

export function createCustomVoices({ dataDir, now = () => new Date() }) {
  const root = path.join(dataDir, 'voices');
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

  const writeReference = (id, wav, fields) => put(id, FILES.reference, encodeWav(
    cutReference(wav.samples, wav.rate, { start: fields.start, end: fields.end, gain: normalizeGain(wav.measured, fields.loudness).gain }), wav.rate,
  ));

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

    /** New voice; recording: bytes of a 24 kHz WAV file. The demo is made separately. */
    async create(model, input, recording, fileName) {
      if (!recording) throw bad('Choose a recording of the voice');
      const wav = readRecording(recording);
      const fields = voiceFields(input, wav.duration);
      const id = `custom-${randomBytes(6).toString('hex')}`;
      await fs.mkdir(dirOf(id), { recursive: true });
      await put(id, FILES.recording, encodeWav(wav.samples, wav.rate));
      await writeReference(id, wav, fields);
      const at = now().toISOString();
      return save({ id, model, ...fields, fileName: String(fileName ?? '').slice(0, 200), duration: wav.duration, createdAt: at, updatedAt: at, demo: { ready: false, error: null } });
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
        await writeReference(id, wav, fields);
        next.demo = { ready: false, error: null };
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
      const parts = [];
      for (const s of splitText(v.demoText)) {
        const { rate, samples } = await engine.synthesize(await engine.prepare(s.text, id), id, {}, { signal });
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
      await put(id, 'demo-source.wav', encodeWav(whole, REFERENCE.rate));
      await writeDemo(v);
      return save({ ...(await get(id)), demo: { ready: true, error: null } });
    },

    async failDemo(id, message) {
      return save({ ...(await get(id)), demo: { ready: false, error: message } });
    },

    file(id, name) {
      return path.join(dirOf(id), FILES[name]);
    },
  };
}
