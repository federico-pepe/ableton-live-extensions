/**
 * dettato transcriber inference over ONNX Runtime (https://github.com/kobimusic/dettato, Apache-2.0).
 * 16 kHz mono audio is run through the network in overlapping 8 s windows; the probability maps are
 * averaged with a Hann weight and decoded to notes (see transcriber.ts).
 */

import type { TranscribedNote } from "../muscriptor/tokens.js";
import { getRealm, loadOrt } from "../muscriptor/engine.js";
import { withSession } from "../release.js";
import {
  HiddenHarvest,
  applyEdits,
  assembleEvidence,
  mapEvidence,
  repairEdits,
  repairInput,
  type RepairedNote,
} from "./evidence.js";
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
  /** The transcriber graph with hidden/stem outputs (transcriber-taps.onnx). */
  modelPath: string;
  signal?: AbortSignal;
  /** Called after each window with a 0..1 fraction. */
  onProgress?: (fraction: number) => void;
  /** Window hop as a fraction of the 8 s window (0.25 = reference, 0.5 = twice as fast; default 0.25). */
  hopFrac?: number;
}

/** Windows quieter than this (peak) are skipped: they produce no notes. */
const SILENCE_PEAK = 1e-5;

/** Confidence (onset probability, 0.25..1) -> MIDI velocity, as in the reference grouper. */
export function confidenceToVelocity(conf: number): number {
  return Math.min(127, Math.max(1, Math.round(20 + 107 * conf)));
}

/**
 * What the grouper can reuse from this pass instead of running the transcriber again. Like the reference, the grouper reads
 * the maps averaged over every other window (the 4 s sub-hop), not the maps the notes were decoded from.
 */
export interface DettatoPrior {
  hopFrac: number;
  lay: Layout;
  /** Window starts the maps average over (the sub-hop windows that were not digital silence). */
  active: number[];
  maps: Record<Head, Float32Array>;
  wsum: Float32Array;
  hann: Float32Array;
}

export interface DettatoRun {
  decoded: DecodedNote[];
  /** The maps (averaged over every window) the notes were decoded from; the repairer reads its evidence here. */
  maps: Record<Head, Float32Array>;
  prior: DettatoPrior;
  /** The transcriber's hidden states where notes can be, for the evidence repairer. */
  harvest: HiddenHarvest;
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
  const sub = subWindows(active);
  const subAvg = new MapAverager(lay);
  let subIndex = 0;
  const fw = finalWeights(lay, active);
  const harvest = new HiddenHarvest(lay, active, fw.wsum, fw.hann, avg);

  await withSession(ort, opts.modelPath, async (session) => {
    for (let w = 0; w < active.length; w++) {
      opts.signal?.throwIfAborted();
      const s0 = active[w];
      windowAudio(samples, lay, s0, buf);
      const input = new realm.Float32Array(WIN_SAMPLES);
      input.set(buf);
      const out = await session.run({ audio: new ort.Tensor("float32", input, [1, WIN_SAMPLES]) });
      avg.add(s0, out.maps.data as Float32Array);
      if (sub[subIndex] === s0) {
        subAvg.add(s0, out.maps.data as Float32Array);
        subIndex++;
      }
      harvest.addWindow(w, out.hidden.data as Float32Array);
      opts.onProgress?.((w + 1) / Math.max(active.length, 1));
    }
  });

  const { wsum, hann } = subAvg.weights();
  const maps = avg.finish() as Record<Head, Float32Array>;
  const subMaps = subAvg.finish() as Record<Head, Float32Array>;
  const decoded = notesFromMaps(maps, lay.frames);
  return { decoded, maps, prior: { hopFrac, lay, active: sub, maps: subMaps, wsum, hann }, harvest };
}

/**
 * Runs the evidence repairer over the notes of a pass: drops wrong notes, corrects onsets and ends, inserts missed notes.
 * Needs `run.harvest` (the hidden states collected during the pass) and the repairer graph (evidence.onnx).
 */
export async function repairDettato(
  run: DettatoRun,
  evidenceModelPath: string,
  opts: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {},
): Promise<RepairedNote[]> {
  const ort = await loadOrt();
  const T = run.prior.lay.frames;
  const inp = repairInput(run.decoded, T);
  const mf = mapEvidence(run.maps, T, inp);
  const { at, mean } = run.harvest.gather(inp);
  const ev = assembleEvidence(mf, at, mean, inp.n);
  const edits = await withSession(ort, evidenceModelPath, (session) => repairEdits(ort, session, inp, ev, opts));
  return applyEdits(inp, edits);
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
  opts.signal?.throwIfAborted();

  const f44 = new realm.Float32Array(a44.length);
  f44.set(a44);
  const f16 = new realm.Float32Array(a16.length);
  f16.set(a16);
  const frames = featureFrames(a44.length, a16.length);
  const out: Record<string, { data: unknown; dims: readonly number[] }> = await withSession(ort, opts.modelPath, (session) =>
    session.run({
      audio44: new ort.Tensor("float32", f44, [1, f44.length]),
      audio16: new ort.Tensor("float32", f16, [1, f16.length]),
      frames: new ort.Tensor("int64", realm.BigInt64Array.from([BigInt(frames)]), []),
    }),
  );
  const get = (k: string) => out[k].data as Float32Array;
  const T = (out.kit.dims[1]) ?? 0;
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
