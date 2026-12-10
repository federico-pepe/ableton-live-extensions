/**
 * dettato transcriber inference over ONNX Runtime (https://github.com/kobimusic/dettato, Apache-2.0).
 * 16 kHz mono audio is run through the network in overlapping 8 s windows; the probability maps are
 * averaged with a Hann weight and decoded to notes (see transcriber.ts).
 */

import type { TranscribedNote } from "../muscriptor/tokens.js";
import { getRealm, loadOrt } from "../muscriptor/engine.js";
import { TapStream } from "./groupFeatures.js";
import {
  MapAverager,
  WIN_FRAMES,
  WIN_SAMPLES,
  finalWeights,
  layout,
  notesFromMaps,
  windowAudio,
  type DecodedNote,
  type Head,
  type Layout,
  subWindows,
} from "./transcriber.js";

export interface DettatoOptions {
  modelPath: string;
  signal?: AbortSignal;
  /** Called after each window with a 0..1 fraction. */
  onProgress?: (fraction: number) => void;
  /** Window hop as a fraction of the 8 s window (0.25 = reference, 0.5 = twice as fast; default 0.25). */
  hopFrac?: number;
  /**
   * Path of the transcriber graph with hidden/stem outputs. When set, this pass also collects the internal states the grouper
   * reads at the notes (see TapStream), so the grouper does not need a second pass. `modelPath` is then ignored.
   */
  tapsModelPath?: string;
}

/** Windows quieter than this (peak) are skipped: they produce no notes. */
const SILENCE_PEAK = 1e-5;

/** Confidence (onset probability, 0.25..1) -> MIDI velocity, as in the reference grouper. */
export function confidenceToVelocity(conf: number): number {
  return Math.min(127, Math.max(1, Math.round(20 + 107 * conf)));
}

/** What the grouper can reuse from this pass instead of running the transcriber again. */
export interface DettatoPrior {
  hopFrac: number;
  lay: Layout;
  /** Window starts that were run (the rest were digital silence). */
  active: number[];
  maps: Record<Head, Float32Array>;
  wsum: Float32Array;
  hann: Float32Array;
  /** Internal states collected during the pass (only with `tapsModelPath`). */
  taps?: TapStream;
}

export interface DettatoRun {
  decoded: DecodedNote[];
  prior: DettatoPrior;
}

export async function transcribeDettato(
  samples: Float32Array,
  opts: DettatoOptions,
): Promise<TranscribedNote[]> {
  const { decoded } = await runDettato(samples, opts);
  return decoded.map((n) => ({
    instrument: "Dettato",
    isDrum: false,
    pitch: n.pitch,
    startSeconds: n.onset,
    endSeconds: n.offset,
    velocity: confidenceToVelocity(n.conf),
  }));
}

export async function runDettato(samples: Float32Array, opts: DettatoOptions): Promise<DettatoRun> {
  const ort = await loadOrt();
  const realm = getRealm();
  const withTaps = !!opts.tapsModelPath;
  const session = await ort.InferenceSession.create(opts.tapsModelPath ?? opts.modelPath, {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
  });

  const hopFrac = opts.hopFrac ?? 0.25;
  const lay = layout(samples.length, hopFrac);
  const buf = new Float32Array(WIN_SAMPLES);

  // windows that are digital silence are skipped
  const active: number[] = [];
  for (const s0 of lay.starts) {
    windowAudio(samples, lay, s0, buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
    if (peak >= SILENCE_PEAK) active.push(s0);
  }

  const avg = new MapAverager(lay);
  // The grouper reads the internal states of every other window (the reference's 4 s sub-hop); the maps use all windows.
  const sub = subWindows(active);
  const fw = withTaps ? finalWeights(lay, sub) : null;
  const stream = fw ? new TapStream(lay, sub, fw.wsum, fw.hann, avg) : null;
  // A sub-window is handed to the stream once the next window has been averaged in, so the maps it reads are final.
  let pending: { wi: number; hidden: Float32Array; stem: Float32Array } | null = null;
  let subIndex = 0;

  for (let w = 0; w < active.length; w++) {
    opts.signal?.throwIfAborted();
    const s0 = active[w];
    windowAudio(samples, lay, s0, buf);
    const input = new realm.Float32Array(WIN_SAMPLES);
    input.set(buf);
    const out = await session.run({ audio: new ort.Tensor("float32", input, [1, WIN_SAMPLES]) });
    avg.add(s0, out.maps.data as Float32Array);
    if (stream) {
      if (pending) {
        stream.addWindow(pending.wi, pending.hidden, pending.stem, WIN_FRAMES);
        pending = null;
      }
      if (sub[subIndex] === s0) {
        pending = {
          wi: subIndex++,
          hidden: Float32Array.from(out.hidden.data as Float32Array),
          stem: Float32Array.from(out.stem.data as Float32Array),
        };
        // The last window has no follower.
        if (w === active.length - 1) {
          stream.addWindow(pending.wi, pending.hidden, pending.stem, WIN_FRAMES);
          pending = null;
        }
      }
    }
    opts.onProgress?.((w + 1) / Math.max(active.length, 1));
  }

  const { wsum, hann } = avg.weights();
  const maps = avg.finish() as Record<Head, Float32Array>;
  const decoded = notesFromMaps(maps, lay.frames);
  return { decoded, prior: { hopFrac, lay, active, maps, wsum, hann, taps: stream ?? undefined } };
}

// ─── drums ───────────────────────────────────────────────────────────────────

import { DRUM_SR, decodeDrums, featureFrames, resampleSinc, type DrumHit } from "./drums.js";

export interface DrumOptions {
  modelPath: string;
  signal?: AbortSignal;
}

/**
 * Drum hits from mono audio recorded at >= 40 kHz (any rate; resampled to 44.1 kHz first).
 * Returns the hits and which sub-model ran ("drum-kit" or "orchestral").
 */
export async function transcribeDrums(
  samples: Float32Array,
  sampleRate: number,
  opts: DrumOptions,
): Promise<{ hits: DrumHit[]; model: "drum-kit" | "orchestral" }> {
  const a44 = resampleSinc(samples, sampleRate, DRUM_SR);
  if (a44.length < DRUM_SR / 10) return { hits: [], model: "drum-kit" };
  const a16 = resampleSinc(a44, DRUM_SR, 16000);
  const ort = await loadOrt();
  const realm = getRealm();
  const session = await ort.InferenceSession.create(opts.modelPath, {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
  });
  opts.signal?.throwIfAborted();

  const f44 = new realm.Float32Array(a44.length);
  f44.set(a44);
  const f16 = new realm.Float32Array(a16.length);
  f16.set(a16);
  const frames = featureFrames(a44.length, a16.length);
  const out = await session.run({
    audio44: new ort.Tensor("float32", f44, [1, f44.length]),
    audio16: new ort.Tensor("float32", f16, [1, f16.length]),
    frames: new ort.Tensor("int64", realm.BigInt64Array.from([BigInt(frames)]), []),
  });
  const get = (k: string) => out[k].data as Float32Array;
  const T = (out.kit.dims[1] as number) ?? 0;
  return decodeDrums({
    router: get("router")[0],
    frames: T,
    kit: get("kit"),
    kitVel: get("kit_vel"),
    drum: get("drum"),
    timpani: get("timpani"),
    vel: get("vel"),
  });
}
