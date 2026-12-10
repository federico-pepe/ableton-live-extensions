/**
 * dettato grouper: notes + audio -> instrument-named tracks, over ONNX Runtime.
 * Port of dettato/grouper/core.py (https://github.com/kobimusic/dettato, Apache-2.0).
 *
 *   tuning normalisation -> transcriber maps (hop 0.25) -> voice slots -> per-note gathering of the transcriber's maps and
 *   internal states (second pass over the windows) -> grouper network over 24 s windows -> cluster-then-name decode.
 */

import { getRealm, loadOrt } from "../muscriptor/engine.js";
import { INSTRUMENTS, K, PROGRAM } from "./instruments.js";
import { decodeTracks, type DecodeParams, type TrackHeadLayer } from "./groupDecode.js";
import {
  DEDUP,
  FEAT_DIM,
  MAX_NOTES,
  META_DIM,
  PredictionAggregator,
  SR,
  TapGatherer,
  assignSlots,
  buildWindow,
  gatherMeta,
  indexNotes,
  retuneRatio,
  songWindows,
  toInt16,
  type TNote,
} from "./groupFeatures.js";
import { resampleSinc } from "./drums.js";
import type { DettatoPrior } from "./engine.js";
import {
  MapAverager,
  WIN_FRAMES,
  WIN_SAMPLES,
  finalWeights,
  frameOffset,
  layout,
  notesFromMaps,
  windowAudio,
  type Head,
  subWindows,
} from "./transcriber.js";

export interface GrouperHead {
  window_s: number;
  window_hop: number;
  max_notes: number;
  decode: DecodeParams;
  emb: number;
  d: number;
  th: { out: number; in: number; w: number[]; b: number[] }[];
}

export interface GroupedTrack {
  instrument: string;
  program: number;
  /** [onset s, offset s, MIDI pitch, velocity 1..127], sorted by onset. */
  notes: [number, number, number, number][];
}

export interface GroupOptions {
  transcriberPath: string;
  transcriberTapsPath: string;
  grouperPath: string;
  head: GrouperHead;
  signal?: AbortSignal;
  /** Called with (phase label, 0..1 overall fraction). */
  onProgress?: (label: string, fraction: number) => void;
  hopFrac?: number;
  /** The transcriber pass already run on the same audio (reused when no re-tuning is needed). */
  prior?: DettatoPrior;
}

const SILENCE_PEAK = 1e-5;

export interface Diagnostics {
  /** True when the features came from the first pass (no second pass over the audio). */
  singlePass?: boolean;
  tuning: { delta: number; strength: number; shift: number; r: number };
  meta?: Float32Array;
  feat?: Float32Array;
  nIn: number;
}

export async function groupNotes(
  audio16: Float32Array,
  notesIn: Float64Array,
  opts: GroupOptions,
  diag?: Diagnostics,
): Promise<GroupedTrack[]> {
  const ort = await loadOrt();
  const realm = getRealm();
  const sessOpts = { executionProviders: ["cpu"], graphOptimizationLevel: "all" };
  const progress = (label: string, f: number) => opts.onProgress?.(label, f);
  const hopFrac = opts.hopFrac ?? 0.25;

  // 1. tuning normalisation
  const tun = retuneRatio(audio16);
  if (diag) diag.tuning = tun;
  const y = tun.shift ? resampleSinc(audio16, SR, SR / tun.r) : audio16;
  const nin = Float64Array.from(notesIn);
  for (let i = 0; i < nin.length / 3; i++) {
    nin[i * 3] /= tun.r;
    nin[i * 3 + 1] /= tun.r;
  }

  // 2. transcriber maps on y (windows that are digital silence are skipped, as in transcribeDettato)
  const buf = new Float32Array(WIN_SAMPLES);
  const reuse = opts.prior && !tun.shift && opts.prior.hopFrac === hopFrac ? opts.prior : null;
  const lay = reuse ? reuse.lay : layout(y.length, hopFrac);
  let active: number[];
  let maps: Record<Head, Float32Array>;
  let wsum: Float32Array;
  let hann: Float32Array;
  let done = 0;
  let totalWindows: number;
  if (reuse) {
    active = reuse.active;
    ({ maps, wsum, hann } = reuse);
    totalWindows = active.length + 1;
  } else {
    active = [];
    for (const s0 of lay.starts) {
      windowAudio(y, lay, s0, buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
      if (peak >= SILENCE_PEAK) active.push(s0);
    }
    totalWindows = active.length * 2 + 1;
    const session = await ort.InferenceSession.create(opts.transcriberPath, sessOpts);
    const avg = new MapAverager(lay);
    for (const s0 of active) {
      opts.signal?.throwIfAborted();
      windowAudio(y, lay, s0, buf);
      const input = new realm.Float32Array(WIN_SAMPLES);
      input.set(buf);
      const out = await session.run({ audio: new ort.Tensor("float32", input, [1, WIN_SAMPLES]) });
      avg.add(s0, out.maps.data as Float32Array);
      progress("Reading notes…", ++done / totalWindows);
    }
    ({ wsum, hann } = avg.weights());
    maps = avg.finish() as Record<Head, Float32Array>;
  }
  const T = lay.frames;

  // 3. voice slots from the transcriber's own notes, then per-note scalars
  const own: TNote[] = notesFromMaps(maps, T).map((n) => ({
    onset: n.onset,
    offset: n.offset,
    pitch: n.pitch,
    slot: n.slot - 1,
  }));
  const nt = assignSlots(nin, own);
  const ix = indexNotes(nt, T);
  const meta = gatherMeta(maps, T, nt, ix);
  if (diag) {
    diag.meta = meta;
    diag.nIn = ix.n;
  }
  if (ix.n === 0) return [];

  // 4. transcriber internal states at the notes: from the first pass when it collected them, else a second pass
  const streamed = reuse?.taps ? reuse.taps.featuresFor(nt, ix) : null;
  let feat: Float32Array;
  if (streamed) {
    feat = streamed.feat;
    if (diag) diag.singlePass = true;
  } else {
    const tapsSession = await ort.InferenceSession.create(opts.transcriberTapsPath, sessOpts);
    // the grouper reads every other window's states (the reference's 4 s sub-hop)
    const subActive = subWindows(active);
    const subW = finalWeights(lay, subActive);
    const gatherer = new TapGatherer(ix, T, subW.wsum, subW.hann);
    totalWindows = done + subActive.length + 1;
    for (const s0 of subActive) {
      opts.signal?.throwIfAborted();
      windowAudio(y, lay, s0, buf);
      const input = new realm.Float32Array(WIN_SAMPLES);
      input.set(buf);
      const out = await tapsSession.run({ audio: new ort.Tensor("float32", input, [1, WIN_SAMPLES]) });
      gatherer.addWindow(frameOffset(s0, lay.gPad), WIN_FRAMES, out.hidden.data as Float32Array, out.stem.data as Float32Array);
      progress("Reading note features…", ++done / totalWindows);
    }
    feat = gatherer.finish().feat;
  }
  if (diag) diag.feat = feat;

  // 5. grouper network over 24 s windows
  const head = opts.head;
  const W = head.window_s;
  const on = Float64Array.from({ length: ix.n }, (_, i) => meta[i * META_DIM]);
  const off = Float64Array.from({ length: ix.n }, (_, i) => meta[i * META_DIM + 1]);
  const pitch = Float64Array.from({ length: ix.n }, (_, i) => Math.round(meta[i * META_DIM + 2]));
  const audioI16 = toInt16(y);
  const grouper = await ort.InferenceSession.create(opts.grouperPath, sessOpts);
  const agg = new PredictionAggregator(on, W, K, head.emb, head.d);
  const jobs = songWindows(on, W, W * head.window_hop, Math.min(head.max_notes, MAX_NOTES));
  for (let w = 0; w < jobs.length; w++) {
    opts.signal?.throwIfAborted();
    const { t0, sel } = jobs[w];
    const item =
      buildWindow(audioI16, meta, feat, t0, W, sel) ??
      buildWindow(audioI16, meta, feat, t0, W, [...sel, ...sel, ...sel, ...sel].slice(0, 4));
    if (!item) continue;
    // onnxruntime checks typed arrays against its own realm (see getRealm)
    const inRealm = (x: Float32Array) => {
      const c = new realm.Float32Array(x.length);
      c.set(x);
      return c;
    };
    const out = await grouper.run({
      audio: new ort.Tensor("float32", inRealm(item.audio), [1, item.audio.length]),
      notes: new ort.Tensor("float32", inRealm(item.notes), [1, MAX_NOTES, META_DIM]),
      mask: new ort.Tensor("float32", inRealm(item.mask), [1, MAX_NOTES]),
      feat: new ort.Tensor("float32", inRealm(item.feat), [1, MAX_NOTES, 3, FEAT_DIM]),
    });
    agg.add(t0, sel, out.inst.data as Float32Array, out.emb.data as Float32Array, out.h.data as Float32Array);
    progress("Grouping instruments…", (done + (w + 1) / jobs.length) / totalWindows);
  }
  const pred = agg.finish();

  // 6. decode
  const th: TrackHeadLayer[] = head.th.map((l) => ({
    w: Float64Array.from(l.w),
    b: Float64Array.from(l.b),
    out: l.out,
    inp: l.in,
  }));
  const groups = decodeTracks(pred, { on, off, pitch }, th, head.decode);

  // 7. tracks, mapped back onto the source time axis
  const conf = Float64Array.from({ length: ix.n }, (_, i) =>
    meta[i * META_DIM + 3] > 0.5 ? meta[i * META_DIM + 5] : meta[i * META_DIM + 4],
  );
  const r = tun.r;
  return groups
    .sort((a, b) => b.ids.length - a.ids.length)
    .map(({ instrument, ids }) => {
      const order = [...ids].sort((a, b) => pitch[a] - pitch[b] || on[a] - on[b]);
      const keep: number[] = [];
      let last = -1;
      for (const i of order) {
        if (last >= 0 && pitch[i] === pitch[last] && on[i] - on[last] <= DEDUP) continue;
        keep.push(i);
        last = i;
      }
      const notes = keep
        .sort((a, b) => on[a] - on[b])
        .map((i): [number, number, number, number] => [
          on[i] * r,
          Math.max(off[i], on[i] + 0.02) * r,
          pitch[i],
          Math.trunc(Math.min(127, Math.max(1, 20 + 107 * conf[i]))),
        ]);
      return { instrument: INSTRUMENTS[instrument], program: PROGRAM[instrument], notes };
    });
}
