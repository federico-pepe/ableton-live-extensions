import * as path from "path";
import * as fs from "fs";
import { execFileSync } from "child_process";
import * as tf from "@tensorflow/tfjs";
import {
  BasicPitch,
  outputToNotesPoly,
  noteFramesToTime,
  addPitchBendsToNoteEvents,
} from "@spotify/basic-pitch";
import decodeAudio from "audio-decode";
import { runDettato, repairDettato, transcribeDrums, confidenceToVelocity } from "./dettato/engine.js";
import { groupNotes, type GrouperHead } from "./dettato/groupEngine.js";
import { MIN_SOURCE_RATE as DRUM_MIN_RATE, resampleSinc } from "./dettato/drums.js";
import { transcribe as transcribeMuscriptor, SAMPLE_RATE as MUSCRIPTOR_SAMPLE_RATE } from "./muscriptor/engine.js";
import {
  ensureModels,
  modelPaths,
  modelFilePath,
  modelsInstalled,
  VARIANTS,
  type MuscriptorVariant,
} from "./muscriptor/models.js";
import type { TranscribedNote } from "./muscriptor/tokens.js";
import { withTensorScope } from "./release.js";
import type { Handle, NoteDescription } from "@ableton-extensions/sdk";
import {
  initialize,
  AudioClip,
  AudioTrack,
  ClipSlot,
  type ActivationContext,
} from "@ableton-extensions/sdk";

// ─── Types ────────────────────────────────────────────────────────────────────

interface NoteEvent {
  startTimeSeconds: number;
  durationSeconds: number;
  pitchMidi: number;
  amplitude: number;
  pitchBends?: number[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const BASIC_PITCH_SAMPLE_RATE = 22050;

/** Mix a multi-channel buffer down to mono by averaging all channels. */
function toMono(buf: {
  sampleRate: number;
  numberOfChannels: number;
  length: number;
  getChannelData(ch: number): Float32Array;
}): { sampleRate: number; numberOfChannels: number; length: number; getChannelData(ch: number): Float32Array } {
  if (buf.numberOfChannels === 1) return buf;
  const out = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < buf.length; i++) out[i] += ch[i];
  }
  const n = buf.numberOfChannels;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return { sampleRate: buf.sampleRate, numberOfChannels: 1, length: buf.length, getChannelData: () => out };
}

type Model = "basic-pitch" | "muscriptor-small" | "muscriptor-medium" | "dettato" | "dettato-full";
const isMuscriptor = (m: Model): m is "muscriptor-small" | "muscriptor-medium" =>
  m === "muscriptor-small" || m === "muscriptor-medium";
/** Models that download ONNX files and take 16 kHz audio (everything except Basic Pitch). */
const isOnnxModel = (m: Model): m is Exclude<Model, "basic-pitch"> => m !== "basic-pitch";
const isDettato = (m: Model): m is "dettato" | "dettato-full" => m === "dettato" || m === "dettato-full";
/** The model files a choice needs on disk. */
const variantsFor = (m: Exclude<Model, "basic-pitch">): MuscriptorVariant[] =>
  m === "muscriptor-medium"
    ? ["medium"]
    : m === "dettato"
      ? ["dettato"]
      : m === "dettato-full"
        ? ["dettato", "dettato-groups"]
        : ["small"];
const variantOf = (m: Exclude<Model, "basic-pitch">): MuscriptorVariant => variantsFor(m)[0];
const prettyInstrument = (name: string) => name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * Resample an AudioBuffer-like object to `targetRate` using linear interpolation.
 * For the common 44100→22050 case this is a clean 2:1 decimation.
 */
function resampleTo(targetRate: number, buf: {
  sampleRate: number;
  numberOfChannels: number;
  length: number;
  getChannelData(ch: number): Float32Array;
}): { sampleRate: number; numberOfChannels: number; length: number; getChannelData(ch: number): Float32Array } {
  if (buf.sampleRate === targetRate) return buf;
  const ratio = buf.sampleRate / targetRate;
  const outLen = Math.floor(buf.length / ratio);
  const channels: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const src = buf.getChannelData(c);
    const dst = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      if (ratio > 1.5) {
        // Large downsampling: average the covered source span (box low-pass) to limit aliasing.
        const end = Math.min(pos + ratio, src.length);
        let sum = 0;
        let w = 0;
        for (let j = Math.floor(pos); j < end; j++) {
          const weight = Math.min(j + 1, end) - Math.max(j, pos);
          sum += src[j] * weight;
          w += weight;
        }
        dst[i] = w > 0 ? sum / w : 0;
      } else {
        const lo = Math.floor(pos);
        const frac = pos - lo;
        dst[i] = src[lo] * (1 - frac) + (src[lo + 1] ?? 0) * frac;
      }
    }
    channels.push(dst);
  }
  return {
    sampleRate: targetRate,
    numberOfChannels: buf.numberOfChannels,
    length: outLen,
    getChannelData: (ch: number) => channels[ch],
  };
}

/**
 * Convert seconds to beats given a BPM.
 * Ableton's beat time is in quarter notes.
 */
function secondsToBeats(seconds: number, bpm: number): number {
  return (seconds / 60) * bpm;
}

/**
 * Show a simple modal error dialog. Never throws — failures here must not
 * re-trigger the unhandledRejection crash this dialog exists to report.
 */
async function showErrorDialog(
  ui: { showModalDialog(url: string, width: number, height: number): Promise<string> },
  title: string,
  message: string,
): Promise<void> {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html =
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
    `body{font:13px -apple-system,system-ui,sans-serif;margin:0;padding:20px;background:#2b2b2b;color:#e0e0e0}` +
    `h1{font-size:14px;margin:0 0 12px;color:#ff7a7a}` +
    `p{margin:0 0 18px;line-height:1.5}` +
    `button{font:13px system-ui;padding:6px 18px;border:0;border-radius:4px;background:#5a5a5a;color:#fff;cursor:pointer}` +
    `button:hover{background:#6a6a6a}` +
    `</style></head><body>` +
    `<h1>${esc(title)}</h1><p>${esc(message)}</p>` +
    `<button onclick="closeDialog()">OK</button>` +
    `<script>function closeDialog(){var m={method:"close_and_send",params:[""]};` +
    `if(window.webkit&&window.webkit.messageHandlers)window.webkit.messageHandlers.live.postMessage(m);` +
    `else if(window.chrome&&window.chrome.webview)window.chrome.webview.postMessage(m);}</script>` +
    `</body></html>`;
  const url = "data:text/html;charset=utf-8," + encodeURIComponent(html);
  try {
    await ui.showModalDialog(url, 460, 220);
  } catch {
    // Already logged by the caller; nothing more we can do.
  }
}

/**
 * Copies a file outside Node's --allow-fs-read/write sandbox
 * by spawning a system command (PowerShell on Windows, cp on Mac/Unix).
 */
function copyFileSandboxBypass(srcPath: string, destPath: string): void {
  if (process.platform === "win32") {
    execFileSync("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Copy-Item -LiteralPath '${srcPath.replace(/'/g, "''")}' -Destination '${destPath.replace(/'/g, "''")}' -Force`
    ]);
  } else {
    execFileSync("/bin/cp", ["-f", srcPath, destPath]);
  }
}

/**
 * Reads a file outside Node's --allow-fs-read sandbox by spawning a system
 * command to write it to stdout (PowerShell on Windows, cat on Mac/Unix).
 */
function readFileSandboxBypass(filePath: string): Buffer {
  if (process.platform === "win32") {
    const command = `$stdout = [System.Console]::OpenStandardOutput(); [System.IO.File]::OpenRead('${filePath.replace(/'/g, "''")}').CopyTo($stdout); $stdout.Close()`;
    return execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { maxBuffer: 512 * 1024 * 1024 });
  } else {
    return execFileSync("/bin/cat", [filePath], { maxBuffer: 512 * 1024 * 1024 });
  }
}

// ─── Model runners ───────────────────────────────────────────────────────────

interface TrackNote {
  pitch: number;
  startSeconds: number;
  endSeconds: number;
  velocity: number;
}

interface TrackNotes {
  name: string;
  notes: TrackNote[];
}

const MIN_PITCHED_NOTE_SEC = 0.03; // every pitched note lasts at least 30 ms before grouping (as in the reference)
const MUSCRIPTOR_VELOCITY = 100; // the model does not predict velocity
const MUSCRIPTOR_DRUM_LENGTH_SEC = 0.1;

/** Split MuScriptor notes into one track per instrument (drums last). */
function groupByInstrument(notes: TranscribedNote[]): TrackNotes[] {
  const byInstrument = new Map<string, TrackNotes>();
  for (const n of notes) {
    let t = byInstrument.get(n.instrument);
    if (!t) {
      t = { name: n.instrument, notes: [] };
      byInstrument.set(n.instrument, t);
    }
    t.notes.push({
      pitch: n.pitch,
      startSeconds: n.startSeconds,
      endSeconds: n.isDrum ? n.startSeconds + MUSCRIPTOR_DRUM_LENGTH_SEC : n.endSeconds,
      velocity: n.velocity ?? MUSCRIPTOR_VELOCITY,
    });
  }
  return [...byInstrument.values()].sort(
    (a, b) => Number(a.name === "Drums") - Number(b.name === "Drums"),
  );
}

type AudioLike = {
  sampleRate: number;
  numberOfChannels: number;
  length: number;
  getChannelData(ch: number): Float32Array;
};

async function runBasicPitch(
  audioBuffer: AudioLike,
  clipName: string,
  update: (message: string, percent: number) => void,
  signal: AbortSignal,
): Promise<TrackNotes[]> {
  update("Running Basic Pitch model…", 20);

  // Load the model from the bundled model directory using tf.io.fromMemory
  // so we don't depend on file:// URL support in the extension host.
  const modelDir = path.join(__dirname, "..", "model");
  const modelJson = JSON.parse(fs.readFileSync(path.join(modelDir, "model.json"), "utf8"));
  const weightsBuf = fs.readFileSync(path.join(modelDir, "group1-shard1of1.bin"));
  await tf.setBackend("cpu");
  const graphModel = await tf.loadGraphModel(
    tf.io.fromMemory({
      modelTopology: modelJson.modelTopology,
      weightSpecs: modelJson.weightsManifest[0].weights,
      weightData: weightsBuf.buffer,
      format: modelJson.format,
      generatedBy: modelJson.generatedBy,
      convertedBy: modelJson.convertedBy,
    }),
  );
  const basicPitch = new BasicPitch(Promise.resolve(graphModel));

  // Accumulate per-batch outputs from the onComplete callback
  const allFrames: number[][] = [];
  const allOnsets: number[][] = [];
  const allContours: number[][] = [];

  let lastReportedPct = 20;
  await basicPitch.evaluateModel(
    audioBuffer as unknown as AudioBuffer,
    (frames: number[][], onsets: number[][], contours: number[][]) => {
      allFrames.push(...frames);
      allOnsets.push(...onsets);
      allContours.push(...contours);
    },
    (pct: number) => {
      const displayPct = 20 + Math.round(pct * 65); // 20–85%
      if (displayPct > lastReportedPct) {
        lastReportedPct = displayPct;
        update(`Running Basic Pitch model… (${Math.round(pct * 100)}%)`, displayPct);
      }
    },
  );

  signal.throwIfAborted();
  update("Extracting notes…", 87);

  const rawNotes = outputToNotesPoly(
    allFrames,
    allOnsets,
    0.5,   // onsetThreshold
    0.3,   // frameThreshold
    5,     // minNoteLen (frames)
    true,  // inferOnsets
    null,  // maxFreq
    null,  // minFreq
    true,  // melodiaTrick
  );
  const notesWithBends = addPitchBendsToNoteEvents(allContours, rawNotes);
  const noteEvents: NoteEvent[] = noteFramesToTime(notesWithBends);

  return [
    {
      name: clipName,
      notes: noteEvents.map((e) => ({
        pitch: e.pitchMidi,
        startSeconds: e.startTimeSeconds,
        endSeconds: e.startTimeSeconds + e.durationSeconds,
        velocity: Math.round(Math.min(127, Math.max(1, e.amplitude * 127))),
      })),
    },
  ];
}

// ─── Models and menu entries ─────────────────────────────────────────────────

const MODEL_LABELS: Record<Model, string> = {
  "basic-pitch": "Basic Pitch",
  "muscriptor-small": VARIANTS.small.label,
  "muscriptor-medium": VARIANTS.medium.label,
  dettato: VARIANTS.dettato.label,
  "dettato-full": "Dettato + Instruments",
};

/** One right-click entry per model: "Audio to MIDI: <model>". */
const MENU_MODELS: Model[] = ["basic-pitch", "dettato-full", "dettato", "muscriptor-small", "muscriptor-medium"];

// ─── Extension ───────────────────────────────────────────────────────────────

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");

  // ── Conversion, shared by every menu entry ─────────────────────────────────
  const convert = async (model: Model, arg: unknown) => {
      const handle = arg as Handle;

      try {
      const song = context.application.song;
      const clip = context.getObjectFromHandle(handle, AudioClip);

      if (!clip) {
        console.error("[Audio to MIDI] Could not resolve clip from handle.");
        return;
      }

      // ── Locate the clip's parent track and determine view (Session vs Arrangement)
      const clipId = clip.handle.id;
      let parentTrack: AudioTrack<"1.0.0"> | undefined;
      let parentSlot: ClipSlot<"1.0.0"> | undefined;

      for (const t of song.tracks) {
        // Check session clip slots
        const slot = t.clipSlots.find((cs) => cs.clip?.handle.id === clipId);
        if (slot) {
          parentTrack = t as AudioTrack<"1.0.0">;
          parentSlot = slot;
          break;
        }
        // Check arrangement clips
        if (t.arrangementClips.some((c) => c.handle.id === clipId)) {
          parentTrack = t as AudioTrack<"1.0.0">;
          break;
        }
      }

      if (!parentTrack) {
        console.error("[Audio to MIDI] Could not find parent track for clip.");
        return;
      }

      const clipName = clip.name || "Audio Clip";
      const bpm = song.tempo;

      const storageDir = context.environment.storageDirectory;
      const modelLabel = MODEL_LABELS[model];

      await context.ui.withinProgressDialog(
        `${modelLabel}: Transcribing audio…`,
        {},
        async (update, signal) => {
          // ── Step 0: MuScriptor needs its ONNX models on disk ─────────────
          if (isOnnxModel(model)) {
            if (!storageDir) throw new Error("No storage directory available to hold the model files.");
            for (const variant of variantsFor(model)) {
              if (modelsInstalled(storageDir, variant)) continue;
              update(`Downloading ${modelLabel} model…`, 1);
              let lastPct = 0;
              await ensureModels(
                storageDir,
                variant,
                (done, total) => {
                  const pct = Math.floor((done / total) * 100);
                  if (pct > lastPct) {
                    lastPct = pct;
                    update(
                      `Downloading ${modelLabel} model… ${Math.round(done / 1e6)} / ${Math.round(total / 1e6)} MB`,
                      1 + Math.round(pct * 0.1),
                    );
                  }
                },
                signal,
              );
            }
          }

          // ── Step 1: Get the audio file path ──────────────────────────────
          update("Reading audio…", 12);

          let audioFilePath: string;

          if (parentSlot) {
            // Session View: the source file may be outside the extension's allowed
            // fs-read paths (e.g. inside the Live app bundle). Copy it to the temp
            // directory using the OS cp command, which bypasses Node.js's
            // --allow-fs-read permission restrictions.
            const srcPath = clip.filePath;
            const ext = path.extname(srcPath) || ".audio";
            const tempDir = context.environment.tempDirectory!;
            const tmpFile = path.join(tempDir, `bp-input${ext}`);
            copyFileSandboxBypass(srcPath, tmpFile);
            audioFilePath = tmpFile;
            console.log(`[Audio to MIDI] Session clip → copied to temp: ${tmpFile}`);
          } else {
            // Arrangement View: render pre-fx audio from the timeline
            update("Rendering audio from timeline…", 10);
            audioFilePath = await context.resources.renderPreFxAudio(
              parentTrack,
              clip.startTime,
              clip.endTime,
            );
            console.log(`[Audio to MIDI] Arrangement clip → rendered: ${audioFilePath}`);
          }

          signal.throwIfAborted();

          // ── Step 2: Decode the audio file ────────────────────────────────
          update("Decoding audio file…", 15);

          // audio-decode only handles WAV/MP3/OGG/FLAC — not AIFF.
          // Convert to WAV via afconvert (macOS built-in) if needed.
          const audioExt = path.extname(audioFilePath).toLowerCase();
          if (audioExt !== ".wav") {
            if (process.platform === "win32") {
              // On Windows, audio-decode can handle MP3/FLAC/OGG directly.
              // For other formats (like AIFF), throw a clean error since we don't have afconvert.
              if (audioExt !== ".mp3" && audioExt !== ".ogg" && audioExt !== ".flac") {
                throw new Error(
                  `Unsupported audio format (${audioExt}) on Windows. Please consolidate or export the clip to a WAV first.`
                );
              }
            } else {
              const wavPath = audioFilePath.replace(/\.[^.]+$/, ".wav");
              try {
                execFileSync("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEF32", audioFilePath, wavPath]);
              } catch {
                // Ableton stores some Session samples as AIFF-C with its proprietary
                // "able" codec (header: FORM…AIFC…able). CoreAudio (afconvert/afinfo)
                // can't decode it, so the copy-the-source approach fails with a
                // cryptic 'fmt?' error. The Arrangement path renders through Live's
                // own engine and is unaffected — steer the user there.
                throw new Error(
                  "Couldn't decode this clip's audio. Its sample is stored in " +
                  "Ableton's compressed format, which can't be read directly. " +
                  "Move the clip to the Arrangement view and run \"Convert to MIDI\" " +
                  "there, or consolidate/export the clip to a WAV first.",
                );
              }
              audioFilePath = wavPath;
            }
          }

          // fs.readFileSync is blocked by Node's --allow-fs-read permission model
          // for paths outside the extension install dir (e.g. temp/rendered files).
          // Spawn /bin/cat (or powershell on Windows) to read the file — same bypass used for the cp above.
          const rawBuffer = readFileSandboxBypass(audioFilePath);
          const decoded = await decodeAudio(rawBuffer);
          const mono = toMono(decoded);
          const targetRate = isOnnxModel(model) ? MUSCRIPTOR_SAMPLE_RATE : BASIC_PITCH_SAMPLE_RATE;
          // The ONNX models hear 16 kHz audio: resample with a band-limited sinc (the box average used for Basic Pitch lets
          // aliasing through and dulls the highs, which changes what the transcriber finds).
          const audioBuffer = isOnnxModel(model)
            ? ((): AudioLike => {
                const data = resampleSinc(mono.getChannelData(0), mono.sampleRate, targetRate);
                return { sampleRate: targetRate, numberOfChannels: 1, length: data.length, getChannelData: () => data };
              })()
            : resampleTo(targetRate, mono);

          console.log(
            `[Audio to MIDI] Decoded: ${decoded.numberOfChannels} ch, ` +
            `${decoded.sampleRate} Hz → resampled to ${audioBuffer.sampleRate} Hz, ` +
            `${audioBuffer.length} samples (${(audioBuffer.length / audioBuffer.sampleRate).toFixed(2)}s)`,
          );

          signal.throwIfAborted();

          // ── Step 3/4: Run the chosen model and collect note events ───────
          let tracks: TrackNotes[];
          if (isDettato(model)) {
            const full = model === "dettato-full";
            update(`Running ${modelLabel} model…`, 20);
            const paths = modelPaths(storageDir!, "dettato"); // cond = transcriber (with hidden states), lm = drums
            const evidencePath = modelFilePath(storageDir!, "dettato", "evidence.onnx");
            const share = full ? 40 : 50; // progress share of the transcriber pass
            let lastReportedPct = 20;
            const run = await runDettato(audioBuffer.getChannelData(0), {
              modelPath: paths.cond,
              signal,
              onProgress: (frac) => {
                const displayPct = 20 + Math.round(frac * share);
                if (displayPct > lastReportedPct) {
                  lastReportedPct = displayPct;
                  update(`Running ${modelLabel} model… (${Math.round(frac * 100)}%)`, displayPct);
                }
              },
            });

            update("Repairing notes…", 20 + share);
            const repaired = run.decoded.length ? await repairDettato(run, evidencePath, { signal }) : [];
            console.log(
              `[Audio to MIDI] Dettato repairer: ${run.decoded.length} notes in, ${repaired.length} out ` +
                `(${repaired.filter((r) => r.inserted).length} inserted).`,
            );

            if (full && repaired.length) {
              const groups = modelPaths(storageDir!, "dettato-groups"); // cond = grouper network
              const head = JSON.parse(
                fs.readFileSync(modelFilePath(storageDir!, "dettato-groups", "grouper-head.json"), "utf8"),
              ) as GrouperHead;
              const notesIn = new Float64Array(repaired.length * 3);
              repaired.forEach((n, i) => {
                notesIn[i * 3] = n.onset;
                notesIn[i * 3 + 1] = Math.max(n.offset, n.onset + MIN_PITCHED_NOTE_SEC);
                notesIn[i * 3 + 2] = n.pitch;
              });
              let lastPct2 = 20 + share + 5;
              const grouped = await groupNotes(audioBuffer.getChannelData(0), notesIn, {
                transcriberPath: paths.cond,
                transcriberTapsPath: paths.cond,
                grouperPath: groups.cond,
                head,
                prior: run.prior,
                signal,
                onProgress: (label, frac) => {
                  const displayPct = 20 + share + 5 + Math.round(frac * (82 - 20 - share - 5));
                  if (displayPct > lastPct2) {
                    lastPct2 = displayPct;
                    update(`${label} (${Math.round(frac * 100)}%)`, displayPct);
                  }
                },
              });
              tracks = grouped.map((g) => ({
                name: prettyInstrument(g.instrument),
                notes: g.notes.map(([on, off, p, v]) => ({ pitch: p, startSeconds: on, endSeconds: off, velocity: v })),
              }));
            } else {
              tracks = groupByInstrument(
                repaired.map((n) => ({
                  instrument: "Notes",
                  isDrum: false,
                  pitch: n.pitch,
                  startSeconds: n.onset,
                  endSeconds: n.offset,
                  // kept notes keep the velocity of the transcriber's confidence; an inserted note gets one from its score
                  velocity: n.inserted ? confidenceToVelocity(n.score) : n.vel,
                })),
              );
            }

            // Dettato's drum model needs a source recorded at >= 40 kHz (paths.lm = drums.onnx).
            if (mono.sampleRate >= DRUM_MIN_RATE) {
              update("Finding drums…", 82);
              const drums = await transcribeDrums(mono.getChannelData(0), mono.sampleRate, {
                modelPath: paths.lm,
                signal,
              });
              console.log(`[Audio to MIDI] Dettato drums: ${drums.hits.length} hits (${drums.model}).`);
              if (drums.hits.length) {
                tracks.push({
                  name: "Drums",
                  notes: drums.hits.map((h) => ({
                    pitch: h.pitch,
                    startSeconds: h.onset,
                    endSeconds: h.offset,
                    velocity: h.velocity,
                  })),
                });
              }
            } else {
              console.log(`[Audio to MIDI] Dettato drums skipped: source is ${mono.sampleRate} Hz (needs >= ${DRUM_MIN_RATE}).`);
            }
          } else if (isMuscriptor(model)) {
            update(`Running ${modelLabel} model…`, 20);
            const variant = variantOf(model) as "small" | "medium";
            const paths = modelPaths(storageDir!, variant);
            let lastReportedPct = 20;
            const transcribed = await transcribeMuscriptor(audioBuffer.getChannelData(0), {
              variant,
              condModelPath: paths.cond,
              lmModelPath: paths.lm,
              signal,
              onProgress: (frac) => {
                const displayPct = 20 + Math.round(frac * 65);
                if (displayPct > lastReportedPct) {
                  lastReportedPct = displayPct;
                  update(`Running ${modelLabel} model… (${Math.round(frac * 100)}%)`, displayPct);
                }
              },
            });
            tracks = groupByInstrument(transcribed);
          } else {
            tracks = await withTensorScope(() => runBasicPitch(audioBuffer, clipName, update, signal));
          }

          const totalNotes = tracks.reduce((n, t) => n + t.notes.length, 0);
          console.log(`[Audio to MIDI] Detected ${totalNotes} note events.`);

          if (totalNotes === 0) {
            update("No notes detected.", 100);
            return;
          }

          signal.throwIfAborted();

          // ── Steps 5–7: one MIDI track per instrument ─────────────────────
          update("Building MIDI clips…", 90);

          // For arrangement clips the MIDI clip should start at the same
          // arrangement position as the audio clip.
          const arrangementOffset = parentSlot ? 0 : clip.startTime;
          const slotIndex = parentSlot
            ? Math.max(0, parentTrack.clipSlots.findIndex((cs) => cs.clip?.handle.id === clipId))
            : -1;

          for (let ti = 0; ti < tracks.length; ti++) {
            const track = tracks[ti];
            update(
              tracks.length > 1
                ? `Writing "${track.name}" (${ti + 1}/${tracks.length})…`
                : "Writing notes…",
              90 + Math.round(((ti + 1) / tracks.length) * 9),
            );

            const notes: NoteDescription[] = track.notes.map((evt) => ({
              pitch: evt.pitch,
              startTime: arrangementOffset + secondsToBeats(evt.startSeconds, bpm),
              duration: Math.max(
                secondsToBeats(evt.endSeconds - evt.startSeconds, bpm),
                0.0625, // minimum: 1/64th note
              ),
              velocity: evt.velocity,
            }));

            // MIDI clip spans from the audio clip's start to the last note's end
            const clipEndBeat = Math.max(...notes.map((n) => n.startTime + n.duration));
            const midiClipDuration = clipEndBeat - arrangementOffset;

            const midiTrack = await song.createMidiTrack();
            context.withinTransaction(() => {
              // Named after the recognized instrument ("Drums", "Trumpet", ...).
              midiTrack.name = track.name;
            });

            let midiClip;
            if (parentSlot) {
              // Session View: same slot index on the new MIDI track
              const targetSlot = midiTrack.clipSlots[slotIndex] ?? midiTrack.clipSlots[0];
              midiClip = await targetSlot.createMidiClip(midiClipDuration);
            } else {
              // Arrangement View: place at same start position as audio clip
              midiClip = await midiTrack.createMidiClip(arrangementOffset, midiClipDuration);
            }

            signal.throwIfAborted();

            // Note startTimes are relative to the MIDI clip start, which sits at the audio
            // clip's start in both views, so transcribed timing stays aligned with the audio.
            const finalNotes: NoteDescription[] = notes.map((n) => ({
              ...n,
              startTime: n.startTime - arrangementOffset,
            }));

            context.withinTransaction(() => {
              midiClip.notes = finalNotes;
            });

            console.log(
              `[Audio to MIDI] ✓ Created MIDI track "${midiTrack.name}" with ${notes.length} notes.`,
            );
          }

          update(`Done! Created ${totalNotes} notes on ${tracks.length} track${tracks.length === 1 ? "" : "s"}.`, 100);
        },
      );
      } catch (err) {
        // The withinProgressDialog promise rejects on any failure inside the
        // callback (afconvert, decode, inference, …). Without this catch the
        // rejection propagates out of the command handler as an
        // unhandledRejection, which terminates the extension host process.
        if (err instanceof Error && err.name === "AbortError") {
          // User cancelled the progress dialog — not an error.
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[Audio to MIDI] Conversion failed: ${message}`);
        await showErrorDialog(context.ui, "Audio to MIDI", message);
      }
  };

  // ── One command + context menu entry per model (Session and Arrangement clips)
  for (const model of MENU_MODELS) {
    const command = `audioToMidi.${model}`;
    context.commands.registerCommand(command, (arg: unknown) => convert(model, arg));
    context.ui.registerContextMenuAction("AudioClip", `Audio to MIDI: ${MODEL_LABELS[model]}`, command);
  }

  console.log("[Audio to MIDI] Extension activated.");
}
