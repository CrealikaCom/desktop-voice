# Crealika Desktop Voice

Read texts aloud and transcribe recordings on your own computer, as a Crealika Desktop service.
Paste or open a text, pick a model, a voice, the speed and the pitch, and get one WAV file with all
sentences joined. Everything you read aloud is kept in History and in `<home>/output/voice`; signed in
with Crealika ID, you can send a result to your Crealika media library. The Transcription tab turns an
audio or video file (or a result from History) into text and subtitles with Whisper.

## Models

| Model | Languages | Voices | Runs on | Size |
| --- | --- | --- | --- | --- |
| [faster-kokoro](https://github.com/akinvox/faster-kokoro): [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) with a distilled mel head and the [Vocos](https://github.com/gemelo-ai/vocos) vocoder | English | 28 American and British | this window, or the backend | about 200 MB, included |
| [Silero](https://github.com/snakers4/silero-models) v5 CIS base, with Silero Stress | Russian | 29 | this window, or the graphics card | 108 MB, included |
| [Qwen3-TTS 1.7B CustomVoice](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice), Q8_0 GGUF | 10 languages | 9 built-in | the shared audio.cpp engine | 2.8 GB, optional |
| [Qwen3-TTS 1.7B Base](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base), Q8_0 GGUF | 10 languages | your own (see below) | the shared audio.cpp engine | 2.7 GB, optional |
| [Higgs Audio v3 TTS 4B](https://huggingface.co/bosonai/higgs-tts-3-4b), Q8_0 GGUF | more than 100 | 4 (see below) | the shared audio.cpp engine | 5.1 GB, optional |
| [Whisper](https://github.com/openai/whisper) Base and Large v3 Turbo, ggml | many | — | the shared whisper.cpp engine | 82 MB / 574 MB, optional |

Silero, Kokoro and Whisper are MIT or Apache-2.0, Qwen3-TTS is Apache-2.0. **Higgs Audio v3 is under
the Boson Higgs TTS 3 Research and Non-Commercial License**: the page says so next to it.

None of the models are in this repository. `models.json` pins every file by URL, size and SHA-256:

- the Silero and Kokoro sets are the ones Crealika Voice uses (silero-tts-js with its libraries, the
  faster-kokoro ONNX models, voice vectors and the misaki G2P data); they download on the first start;
- the GGUF models come from [audio-cpp/audio.cpp-gguf](https://huggingface.co/audio-cpp/audio.cpp-gguf)
  and the Whisper models from [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp), at
  fixed revisions; they download from the Models tab.

Files go to the shared `<home>/models/` (`silero/`, `kokoro/`, `audio/`, `whisper/`), so the engines and
other services see them. A download resumes where it stopped; a file is used only after its SHA-256
matched, and the check is remembered in `<home>/data/voice/models-verified.json` with the file's size
and time, so files are not hashed again on every start.

### Where speech is made

- **Without a separate graphics card** Silero and Kokoro run in the service window: ONNX Runtime Web on
  WASM in a Web Worker, up to 8 threads (the page is cross-origin isolated). Kokoro uses its 8-bit model
  there. The page sends each sentence to the backend as a WAV file.
- **With a graphics card** (NVIDIA, AMD with 4 GB or more of its own memory, Intel Arc; on the Models tab
  this can be set by hand) they run on the backend through
  [onnxruntime-node](https://www.npmjs.com/package/onnxruntime-node): Silero on the graphics card
  (WebGPU), Kokoro in full precision. The runtime (115 MB) and the full-precision Kokoro model (384 MB)
  download only on such computers. The service has no npm dependencies, so the runtime is fetched like a
  model: the npm packages, pinned by SHA-256, are unpacked into `<home>/data/voice/runtime/`.
- **Qwen3-TTS and Higgs** always run on the backend, on the shared audio.cpp engine, one engine instance
  per model file.

### Sound enhancement for Silero

Silero speech has a slight radio-like sound. With "Enhance the sound" checked, each sentence also goes
through the codec, the decoder and the vocoder of [Mat-TTS v3](https://huggingface.co/matreek/mat-tts-v3),
joined into one ONNX graph (`src/enhancer.js`). The words, the timing and the melody stay; the timbre of
some voices changes a little. It is off by default and is downloaded when it is first turned on: 241 MB, and
ONNX Runtime (115 MB) when the computer does not have it yet.

An enhanced text is read on the backend also without a graphics card, and the enhancement itself always runs
on the processor: about 0.17 s for a second of speech on an Intel Core i5-13400, and 0.25 s for a very short
sentence. The model leaves the memory a
few minutes after the last text.

The code of Mat-TTS is under Apache-2.0; its weights also have responsible-use restrictions (OpenRAIL): not
for imitating a voice without consent, fraud, disinformation, harassment or anything unlawful. The page shows
them before the download.

### Text, stress, speed and pitch

Text is split into paragraphs (blocks between empty lines) and sentences of at most 300 characters. The
full file has 0.15 s between sentences and 0.7 s between paragraphs.

- Silero gets its numbers written out and stress marks on every word (Silero Stress).
- Kokoro gets phonemes from a JavaScript port of misaki, with the voice's accent.
- For Russian text Higgs gets a stress mark (U+0301) only on homographs, chosen by Silero Stress in
  context, and on the words you mark. Qwen3-TTS gets the right homograph form and the letter yo from the
  same step. The language hint of Qwen3-TTS is detected per sentence.

You can set the stress of a Russian word yourself, one mark in a word: put the cursor after the vowel and
click Stress mark under the text, or type U+0301 after the vowel or `+` before it.

Qwen3-TTS itself reads words with stress marks wrongly. So a text with at least one mark is read with a
variant of the model that follows them: the same file with the
[Russian stress adapter](https://huggingface.co/siriusfreak/qwen3-tts-12hz-1.7b-ru-stress-cf) (LoRA, 35 MB,
Apache-2.0; its author notes that a part of the training texts comes from a set without a declared license)
merged into it. The service makes this file when the first such text is read, which takes under a minute and
as much disk space as the model (`src/lora.js`; the result is checked against a pinned SHA-256). A text
without marks is read with the original model, and the marks of homographs are left out.

In our check on 30 words, each read by several voices, the stress was heard where the mark is in 90% of the
readings with Qwen3-TTS Base (68% without the adapter) and in 78% with the built-in voices of Qwen3-TTS (60%):
the adapter was trained for Base. Higgs followed the mark in 90%.

Speed (×0.5 to ×2) is native for Silero and Kokoro. Pitch (−6 to +6 semitones), and speed for Qwen3-TTS
and Higgs, are applied afterwards (`public/audio/dsp.js`: WSOLA time stretching and windowed-sinc
resampling), so every model gets the same controls.

### Voices

Qwen3-TTS CustomVoice has nine built-in voices and, despite its name, cannot copy a voice; Qwen3-TTS Base
has none and reads only with voices you make from recordings. Higgs has no built-in voices: it needs a reference recording with
its transcript. The four in `voices/higgs/` were synthesized once with Qwen3-TTS CustomVoice voices
(Vivian and Ryan reading Russian, Serena and Aiden reading English), so they carry no third-party
recordings.

On the Voices tab you make voices of your own from a recording, for the models with `"cloning": true` in
`models.json`: now Qwen3-TTS Base and Higgs. A voice belongs to the model it was made for. Silero, Kokoro
and Qwen3-TTS CustomVoice do not support them.

- The page decodes the file (up to 10 minutes) and keeps it as 24 kHz mono. You choose a part of 1 to 30
  seconds on the waveform; the model hears only that part.
- The loudness of the whole recording can be brought to a chosen level (LUFS, ITU-R BS.1770); peaks stay
  under -1 dBFS.
- The model also needs the transcript of the part: typed in, or written by an installed Whisper model.
- Speed and pitch are tuned separately from each other and are saved with the voice, on top of the speed
  and pitch of a text. The speed scale goes from -1.5 (1.5 times slower) to +1.5 (1.5 times faster).
- You can listen to the chosen part with the loudness, speed and pitch applied, and try the voice before it
  is saved: the model reads the demo text. Speed and pitch change the trial without the model.
- A saved voice keeps the demo; the one from the trial when nothing else changed. Changing only the name, gender, speed or pitch does not
  run the model again.

A custom voice is a folder `<home>/data/voice/voices/<id>/`; deleting the voice deletes its recording too.

#### Voice collections

Instead of a file of your own you can take a recording from a public collection. They are downloaded on the
Models tab, whole, into `<home>/models/voices/`:

| Collection | Language | Voices | Size | License |
| --- | --- | --- | --- | --- |
| [LibriVox Character Voices](https://huggingface.co/datasets/RPGForgeAI/librivox-character-voices) | English | 3713 | 3.2 GB | CC0 1.0, a part CC BY 4.0 |
| [Russian voices](https://huggingface.co/datasets/Slait/russia_voices) | Russian | 743 | 3.1 GB | Apache-2.0, as its author states |

**The Russian set is for evaluation purposes only.** It has recordings of real, named voice actors, and its
author does not vouch for the rights to their voices: use a voice only with the permission of its owner. The author of the LibriVox set asks not to
pass off a voice as the real person.

Every file is checked against the hash published with the collection. A file that is damaged on Hugging Face
itself (two in the Russian set) is left out, and the rest is downloaded.

"Choose from a voice collection" on the Voices tab opens the list: search by name or description, filters, a
button to listen. "Use" puts the recording, the name and the gender into the form. The LibriVox clips come with
their exact transcript; of a long Russian recording the first phrases up to a pause are chosen, Whisper hears
which part of the known text they are, and you can move the selection as usual.

`models.json` pins the revision of each set and a digest of its file listing; every file is checked against
the listing. A download can be paused, and what has already arrived can be browsed. Hugging Face limits the
number of files per minute, so the download sometimes waits and goes on by itself.

### Control tags

Higgs understands 43 tags like `<|emotion:sadness|>`, `<|prosody:pause|>` or `<|sfx:laughter|>Haha` in the
text. With Higgs chosen, the Synthesis tab lists them under the text (a click inserts one at the cursor) and
suggests them while `<|` is being typed. Emotion, style and delivery go to the start of a sentence and apply
to that sentence; a sentence that is split because of its length keeps them on every part. Other models get
the text without the tags.

### Transcription

The page decodes the file itself (any format the system can play), converts it to 16 kHz mono WAV and
sends it to the backend, which runs whisper.cpp with the chosen model. The text can be copied, saved as
TXT or SRT subtitles, or read aloud.

## How it works

```
window (page) ── Web Workers: Silero, Kokoro (ONNX Runtime Web), speed and pitch
   │ /api/...
backend (server.js) ── onnxruntime-node: Silero, Kokoro, sound enhancement
   ├─ host API: session, preferences, engines (audio.cpp, whisper.cpp)
   ├─ <home>/data/voice/generations/<id>/  one WAV per sentence + generation.json
   ├─ <home>/data/voice/voices/<id>/       a custom voice: recording, reference, demo + voice.json
   ├─ <home>/output/voice/<id>.wav          the full result
   └─ media library: the full WAV, through its public address with a token issued for it
```

The manifest lists `"engines": ["audio", "whisper"]`, so installing Voice installs audio.cpp and
whisper.cpp too. Each model file of audio.cpp and of whisper.cpp runs as its own engine process. The
backend keeps the engines' addresses and keys and never passes them to the page.

## Layout

```
crealika-service.json   manifest: id, version, runtime, entry, engines
models.json             model files (URL, size, SHA-256), voice collections, voices of the GGUF models, the ONNX Runtime packages
server.js               service HTTP server: page, model files for the page, /api/...
src/models.js           which files are on disk, downloading and checking them, one at a time
src/collections.js      voice collections: downloading, checking, search (collection-readers.js: their formats)
src/stress-models.js    the variant of Qwen3-TTS that follows stress marks, made with src/lora.js
src/runtime.js          onnxruntime-node: unpacking and loading, graphics card providers
src/gpu.js              is there a real graphics card
src/onnx-engines.js     Silero and Kokoro on onnxruntime-node
src/enhancer.js         sound enhancement for Silero
src/audiocpp.js         Qwen3-TTS and Higgs on the audio.cpp engine
src/custom-voices.js    custom voices: the recording, the reference the model hears, the demo
src/synth.js            one interface for the speech models, voices, stress for the GGUF models
src/generations.js      generations: sentences, the full file, History, the backend runner
src/transcribe.js       transcription on the whisper.cpp engine
src/media.js            sending a file to the media library
lib/crealika-service.js Crealika Desktop service glue (from the template service)
public/                 the page; public/engines (workers, misaki), public/audio, public/text are shared with the backend
voices/higgs/           reference recordings of the Higgs voices
vendor/crealika-ui-core copy of Crealika UI core (scripts/sync-ui-core.js)
test/                   unit tests and the service started with a fake host, engines and media library
scripts/                Crealika UI core sync, release archive, a development host
```

## Development

Requires Node.js 22.13+, no dependencies.

```bash
npm test
```

`node scripts/dev.js --home <dir> [--whisper <whisper-server>] [--audio <audiocpp_server url>]` runs
the service without Crealika Desktop, with a stand-in host API, and prints the address to open in a
browser. To have the launcher install it from this checkout, add to `<home>/config/catalog.json`:

```json
{ "services": [ { "id": "voice", "source": { "type": "dir", "path": "/path/to/crealika-desktop-voice" } } ] }
```

`CREALIKA_VOICE_CATALOG` points the service to another `models.json`, `CREALIKA_MEDIA_URL` to another
media library, and `CREALIKA_VOICE_AUDIO_URL` to an audiocpp_server started by hand (no key) instead
of the shared engine.

## Releases

Pushing a tag `v<version>` that matches `version` in `crealika-service.json` and `package.json` runs
the tests and publishes a GitHub release (`.github/workflows/release.yml`) with `voice-<version>.tar.gz`,
its sha256 and `catalog-entry.json` for the launcher's catalog. `node scripts/release-archive.js
v<version>` builds the same files into `dist/` locally.

## License

Apache License, Version 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE).

`public/engines/misaki/` is a JavaScript port of [misaki](https://github.com/hexgrad/misaki)
(Apache-2.0, © hexgrad) with a tokenizer following spaCy (MIT, © Explosion). `vendor/crealika-ui-core/`
is a copy of Crealika UI core under the same license, with the Onest font under the SIL Open Font
License. The Crealika name and the logo files in `vendor/crealika-ui-core/brand/` are not covered by the
Apache License; see [TRADEMARKS.md](TRADEMARKS.md). A fork replaces them.
