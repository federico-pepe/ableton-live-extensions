# Audio to MIDI

![Ableton Extension - Audio to MIDI](../../images/Ableton%20Extension%20-%20Audio%20to%20MIDI.png)

Turns an audio clip into MIDI, with a choice of transcription models. Each model has its own right-click entry.

This extension is the evolution of the earlier **Basic Pitch** extension. It keeps Spotify's Basic Pitch as one of its
models, so everything the old extension did still works, and adds three newer models: **Dettato**, **Dettato + Instruments**
and **MuScriptor**. Unlike Basic Pitch, which writes one polyphonic track, the new models can recognize instruments and
drums and write one MIDI track for each.

## Usage

1. Right-click an **Audio Clip** in Session View or Arrangement View.
2. Choose one of the entries:
   - **Audio to MIDI: Basic Pitch**
   - **Audio to MIDI: Dettato + Instruments**
   - **Audio to MIDI: Dettato**
   - **Audio to MIDI: MuScriptor Small**
   - **Audio to MIDI: MuScriptor Medium**
3. Wait for the progress dialog. The first time you use a model other than Basic Pitch, it downloads the model files first.
4. New MIDI tracks appear. Each is named after the instrument that was recognized (`Drums`, `Trumpet`, `Electric Piano`, ...).
   Basic Pitch does not recognize instruments, so its track gets the name of the audio clip. Dettato names its pitched track
   `Notes`. The MIDI clips start where the audio clip starts: the same slot in Session View, the same position in
   Arrangement View.

Best results come from clear, pitched material. Use Basic Pitch for a single instrument (guitar, piano, voice, bass). Use the
other models for full mixes. Drums are written as General MIDI drum notes on an ordinary MIDI track.

## The models

| Model | Output | Download | Speed (processing time ÷ clip length, rough, Apple-silicon laptop) | License |
|---|---|---|---|---|
| Basic Pitch | one polyphonic track with pitch bend | bundled, works offline | not measured | Apache-2.0 |
| Dettato | one pitched track, plus drums | ~150 MB | ~3× (estimate) | Apache-2.0 |
| Dettato + Instruments | one track per instrument, plus drums | ~182 MB | ~4× | Apache-2.0 |
| MuScriptor Small | one track per instrument, plus drums | ~132 MB | ~0.3× | weights CC BY-NC 4.0 (non-commercial) |
| MuScriptor Medium | same, usually more accurate | ~340 MB | ~0.5× | weights CC BY-NC 4.0 (non-commercial) |

### Basic Pitch

[Basic Pitch](https://github.com/spotify/basic-pitch) is a lightweight note-transcription model from Spotify's Audio
Intelligence Lab. It handles one instrument at a time and predicts pitch bends. It runs inside the extension with
TensorFlow.js, and its model is bundled in the package.

License: [Apache-2.0](https://github.com/spotify/basic-pitch/blob/main/LICENSE).

### Dettato and Dettato + Instruments

[Dettato](https://huggingface.co/kobimusic/dettato) (code: [kobimusic/dettato](https://github.com/kobimusic/dettato)) is a
small transcriber, about 15 million parameters, for the 88 piano keys with two voices per key. Its timing and pitch are very
accurate on pitched material. It comes with three companion models:

- [dettato-drums](https://huggingface.co/kobimusic/dettato-drums) finds drum-kit and orchestral-percussion hits. It needs a
  source recorded at 40 kHz or more. At a lower rate the drum track is skipped.
- [dettato-evidence](https://huggingface.co/kobimusic/dettato-evidence) repairs the transcriber's notes (described below).
- [dettato-grouper](https://huggingface.co/kobimusic/dettato-grouper) assigns every transcribed note to one of 73
  instruments.

**Dettato** writes one pitched track (`Notes`) plus `Drums`. **Dettato + Instruments** also runs the grouper, so the notes
are split into one track per instrument. It clusters the notes by timbre and names each cluster after its most likely
instrument. Dettato's [evidence repairer](https://huggingface.co/kobimusic/dettato-evidence) runs on the transcriber's notes before anything
else. It reads each note together with the transcriber's own evidence (its probability maps around the note and its hidden
state) and drops wrong notes, corrects onsets and ends, and adds missed notes. The authors measured it at about +0.3 on a
composite score of 59. The extension follows the reference otherwise: windows hop 2 s, and the grouper reads the states of
every other window. Silent windows are skipped. The repairer's evidence vector and its decoding are ported to TypeScript and
have not been compared number by number with the reference.

License: all four Dettato models are [Apache-2.0](https://huggingface.co/kobimusic/dettato), © KobiMusic.

The ONNX conversions used here are hosted at [fpp-ableton/dettato-onnx](https://huggingface.co/fpp-ableton/dettato-onnx).
They contain the original weights, unchanged. The graphs were changed only so they can run without PyTorch. The repository's
NOTICE file lists the modifications, as Apache-2.0 requires. This extension is not affiliated with or endorsed by KobiMusic.

### MuScriptor Small and Medium

[MuScriptor](https://github.com/muscriptor/muscriptor) by Kyutai × Mirelo transcribes a mix into notes for many instruments
plus drums, with a sequence model that outputs note events. There are two sizes:
[Small](https://huggingface.co/MuScriptor/muscriptor-small) (about 100 million parameters) and
[Medium](https://huggingface.co/MuScriptor/muscriptor-medium) (about 300 million). Read the
[paper](https://arxiv.org/abs/2607.08168) for the details. The model does not predict velocity, so every note gets velocity
100.

License: the MuScriptor code is [MIT](https://github.com/muscriptor/muscriptor/blob/main/LICENSE). The **model weights are
CC BY-NC 4.0, so you may use them for non-commercial purposes only**. The upstream conditions of use also apply: you need the
rights to the audio you transcribe. The weights are downloaded on first use and are not part of the extension package.

The INT8 ONNX conversions used here are hosted at [fpp-ableton/muscriptor-onnx](https://huggingface.co/fpp-ableton/muscriptor-onnx).
That is a format conversion only, with no retraining, and it carries the same CC BY-NC 4.0 license.

## How it works

1. **Clip to audio.** For an Arrangement clip, the extension asks Live to render the clip's audio before effects. For a
   Session clip it copies the clip's sample file. It decodes WAV, MP3, OGG and FLAC; it converts AIFF to WAV on macOS with
   `afconvert`. Samples in Ableton's own compressed format cannot be read from Session View. Move such a clip to the
   Arrangement first.
2. **Mono and resample.** The audio is mixed down to mono. Basic Pitch gets 22.05 kHz, and the other models get 16 kHz.
   Dettato's drum model uses the original sample rate.
3. **Model download.** The first time you use Dettato or MuScriptor, the extension downloads the model files from Hugging Face
   into its own storage folder. The files are pinned to a fixed revision and checked against a SHA-256 hash.
4. **Inference.** Basic Pitch runs with TensorFlow.js. All other models run locally with
   [ONNX Runtime](https://onnxruntime.ai/) (`onnxruntime-node`, MIT license). Nothing is sent anywhere except the model
   download. No Python is needed.
   - *Dettato* cuts the audio into 8 s windows, averages the overlapping predictions, and picks note onsets and offsets from the
     result. The evidence repairer then edits those notes.
   - *Dettato + Instruments* collects the transcriber's internal states in the same pass. It then groups the notes with the
     grouper network in 24 s windows and names the groups.
   - *MuScriptor* processes 5 s chunks one after the other. A decoder produces note tokens for each chunk. Notes that are still
     sounding at a chunk boundary carry over to the next chunk.
5. **Notes to MIDI.** The extension creates one new MIDI track per instrument (or one for Basic Pitch and for Dettato's
   pitched notes), places a MIDI clip at the start of the audio clip, and writes the notes into it, converted from seconds to
   beats at the Live Set tempo.

## For developers

- **Platforms:** macOS and Windows. The ONNX Runtime binaries for both are packaged. Only macOS has been tested for the ONNX
  models.
- **Commands:** `npm run build` (type-check and bundle), `npm test`, `npm run package` (writes
  `dist/Audio-to-MIDI-<version>.ablx` with the Basic Pitch model and the `ort/` folder).
- **Extension Host limits** (see `build.ts` and `src/muscriptor/engine.ts`):
  - The host runs the bundle as a script in a sandbox where a global lookup such as `Math` is slow (about 100 ns). The bundle
    is wrapped in a function that binds those globals once. Hot loops are 5–15× faster with it.
  - `fetch`, web streams, dynamic `import()` and a global `URL` do not exist there, so downloads use `node:https`.
  - ONNX Runtime checks typed arrays against its own realm, so tensor data is built with constructors loaded through the same
    `require` as ONNX Runtime (`ort/realm.cjs`).
- **Tools:** `tools/export_*.py` are the PyTorch-to-ONNX scripts that produced the hosted model files. They are for development
  only and are not part of the package.
- **Tests:** unit tests cover token and note decoding, Dettato's window layout and decode, the drum decode, and the grouper
  clustering. The ONNX graphs were checked against the PyTorch references with scratch scripts that are not committed.

## Credits

- [Basic Pitch](https://github.com/spotify/basic-pitch) by Spotify, Apache-2.0.
- [Dettato](https://github.com/kobimusic/dettato) by KobiMusic, Apache-2.0.
- [MuScriptor](https://github.com/muscriptor/muscriptor) by Kyutai × Mirelo, code MIT, weights CC BY-NC 4.0.
- [ONNX Runtime](https://github.com/microsoft/onnxruntime) by Microsoft, MIT.
- Windows support and cross-platform path handling in the original Basic Pitch extension by
  [@jwfeniello](https://github.com/jwfeniello).
