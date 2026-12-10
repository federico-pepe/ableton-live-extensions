/**
 * dettato grouper feature side: tuning normalisation, voice slots, per-note gathering of the transcriber's maps and
 * internal states, 24 s windows and aggregation of the grouper network's per-note outputs.
 * Port of dettato/grouper/{retune,core}.py (https://github.com/kobimusic/dettato, Apache-2.0).
 * The grouper network itself runs in ONNX (see tools/export_dettato_onnx.py).
 */

import { fft } from "./fft.js";
import { N_KEYS, PITCH_LO, THRESHOLDS, pyRound, type Head, type Layout, type MapAverager, HOP as FRAME_S, frameOffset } from "./transcriber.js";
import type { SongPrediction, WindowPrediction } from "./groupDecode.js";

export const SR = 16000;
export const PAD0 = 0.5; // a window's audio starts PAD0 before it ...
export const PAD1 = 1.0; // ... and ends PAD1 after it
export const SPAN_CAP = 50; // frames averaged for tap 1 (the note, <= 1 s)
export const STEM_SPAN = 10; // frames averaged for tap 2 (the attack, 200 ms)
export const SLOT_TOL = 0.1;
export const DEDUP = 0.03;
export const FEAT_DIM = 368;
export const META_DIM = 12;
export const MAX_NOTES = 768;

// ─── tuning ──────────────────────────────────────────────────────────────────

const MIN_CENTS = 10;
const MIN_STRENGTH = 0.12;

/** Offset from A440 in cents (in [-50, 50)) and a 0..1 strength; port of retune.tuning. */
export function tuning(y: Float32Array): { delta: number; strength: number } {
  const nFft = 8192;
  const hop = 1024;
  const H = 6;
  const fmin = 65;
  const fmax = 1000;
  const stepC = 5;
  const rel = 0.5;
  if (y.length < nFft) return { delta: 0, strength: 0 };
  const win = Float64Array.from({ length: nFft }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (nFft - 1)));
  const nfr = 1 + Math.floor((y.length - nFft) / hop);
  const c0 = 1200 * Math.log2(fmin / 440);
  const c1 = 1200 * Math.log2(fmax / 440);
  const nc = Math.ceil((c1 - c0) / stepC);
  const cents = Float64Array.from({ length: nc }, (_, i) => c0 + i * stepC);
  const f0 = cents.map((c) => 440 * 2 ** (c / 1200));
  const nb = nFft / 2 + 1;
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  const S = new Float32Array(nb);
  const sal = new Float32Array(nc);
  let sumRe = 0;
  let sumIm = 0;
  let sumW = 0;
  for (let t = 0; t < nfr; t++) {
    for (let i = 0; i < nFft; i++) {
      re[i] = y[t * hop + i] * win[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < nb; k++) S[k] = Math.sqrt(Math.hypot(re[k], im[k]));
    sal.fill(0);
    for (let h = 1; h <= H; h++) {
      const wh = 0.85 ** (h - 1);
      for (let c = 0; c < nc; c++) {
        const fb = (h * f0[c] * nFft) / SR;
        if (fb < nb - 2) {
          const i0 = Math.floor(fb);
          const w = fb - i0;
          sal[c] += wh * ((1 - w) * S[i0] + w * S[i0 + 1]);
        }
      }
    }
    let mx = 0;
    for (let c = 0; c < nc; c++) mx = Math.max(mx, sal[c]);
    if (mx <= 0) continue;
    for (let j = 0; j < nc - 2; j++) {
      const a = sal[j];
      const b = sal[j + 1];
      const cc = sal[j + 2];
      if (b > a && b >= cc && b > rel * mx) {
        const d = (0.5 * (a - cc)) / (a - 2 * b + cc - 1e-12);
        let v = cents[j + 1] + Math.min(1, Math.max(-1, d)) * stepC + 50;
        v = ((v % 100) + 100) % 100 - 50;
        sumRe += b * Math.cos((2 * Math.PI * v) / 100);
        sumIm += b * Math.sin((2 * Math.PI * v) / 100);
        sumW += b;
      }
    }
  }
  if (sumW <= 0) return { delta: 0, strength: 0 };
  const zr = sumRe / sumW;
  const zi = sumIm / sumW;
  return { delta: (Math.atan2(zi, zr) * 100) / (2 * Math.PI), strength: Math.hypot(zr, zi) };
}

export function retuneRatio(y: Float32Array): { delta: number; strength: number; shift: number; r: number } {
  const { delta, strength } = tuning(y);
  const shift = Math.abs(delta) >= MIN_CENTS && strength >= MIN_STRENGTH ? -delta : 0;
  return { delta, strength, shift, r: 2 ** (shift / 1200) };
}

// ─── slots ───────────────────────────────────────────────────────────────────

export interface TNote {
  onset: number;
  offset: number;
  pitch: number;
  /** 0 = first voice, 1 = second voice */
  slot: number;
}

/** Notes (onset, offset, pitch) + the transcriber's own notes -> [N, 4] sorted by (onset, pitch): end >= onset + 20 ms, slot. */
export function assignSlots(notes: Float64Array, tnotes: TNote[]): Float64Array {
  const N = notes.length / 3;
  const slot = new Float64Array(N);
  const byPitch = new Map<number, TNote[]>();
  for (const t of tnotes) byPitch.set(t.pitch, [...(byPitch.get(t.pitch) ?? []), t]);
  for (let i = 0; i < N; i++) {
    const cand = byPitch.get(notes[i * 3 + 2]);
    if (!cand) continue;
    let best = Infinity;
    let bj = 0;
    cand.forEach((c, j) => {
      const d = Math.abs(notes[i * 3] - c.onset);
      if (d < best) {
        best = d;
        bj = j;
      }
    });
    slot[i] = best <= SLOT_TOL ? cand[bj].slot : 0;
  }
  const order = Array.from({ length: N }, (_, i) => i).sort(
    (a, b) => notes[a * 3] - notes[b * 3] || notes[a * 3 + 2] - notes[b * 3 + 2],
  );
  const out = new Float64Array(N * 4);
  order.forEach((i, q) => {
    out[q * 4] = notes[i * 3];
    out[q * 4 + 1] = Math.max(notes[i * 3 + 1], notes[i * 3] + 0.02);
    out[q * 4 + 2] = notes[i * 3 + 2];
    out[q * 4 + 3] = slot[i];
  });
  return out;
}

// ─── per-note gathering ──────────────────────────────────────────────────────

export interface NoteIndex {
  n: number;
  lane: Int32Array;
  t0: Int32Array;
  te: Int32Array;
  /** end (exclusive) of the frames averaged for the hidden state / the stem */
  hEnd: Int32Array;
  sEnd: Int32Array;
}

export function indexNotes(nt: Float64Array, T: number): NoteIndex {
  const n = nt.length / 4;
  const lane = new Int32Array(n);
  const t0 = new Int32Array(n);
  const te = new Int32Array(n);
  const hEnd = new Int32Array(n);
  const sEnd = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    lane[i] = Math.min(Math.max(pyRound(nt[i * 4 + 2]) - PITCH_LO, 0), N_KEYS - 1);
    t0[i] = Math.min(Math.max(pyRound(nt[i * 4] / FRAME_S), 0), T - 1);
    te[i] = Math.min(Math.max(Math.ceil(nt[i * 4 + 1] / FRAME_S), t0[i] + 1), T);
    hEnd[i] = Math.min(te[i], t0[i] + SPAN_CAP);
    sEnd[i] = Math.min(te[i], t0[i] + STEM_SPAN);
  }
  return { n, lane, t0, te, hEnd, sEnd };
}

/** meta [N, 12]: onset, offset, pitch, slot, onset probs, frame probs (at onset / mean), offset probs of both voices. */
export function gatherMeta(maps: Record<Head, Float32Array>, T: number, nt: Float64Array, ix: NoteIndex): Float32Array {
  const meta = new Float32Array(ix.n * META_DIM);
  const at = (m: Float32Array, t: number, l: number) => m[Math.min(Math.max(t, 0), T - 1) * N_KEYS + l];
  const mx3 = (m: Float32Array, t: number, l: number) => Math.max(at(m, t - 1, l), at(m, t, l), at(m, t + 1, l));
  const spanMean = (m: Float32Array, a: number, b: number, l: number) => {
    let s = 0;
    for (let t = a; t < b; t++) s += m[t * N_KEYS + l];
    return s / Math.max(b - a, 1);
  };
  for (let i = 0; i < ix.n; i++) {
    const l = ix.lane[i];
    const t0 = ix.t0[i];
    const te = ix.te[i];
    const o = i * META_DIM;
    meta[o] = nt[i * 4];
    meta[o + 1] = nt[i * 4 + 1];
    meta[o + 2] = nt[i * 4 + 2];
    meta[o + 3] = nt[i * 4 + 3];
    meta[o + 4] = mx3(maps.onset, t0, l);
    meta[o + 5] = mx3(maps.onset2, t0, l);
    meta[o + 6] = at(maps.frame, t0, l);
    meta[o + 7] = at(maps.frame2, t0, l);
    meta[o + 8] = spanMean(maps.frame, t0, te, l);
    meta[o + 9] = spanMean(maps.frame2, t0, te, l);
    meta[o + 10] = mx3(maps.offset, te - 1, l);
    meta[o + 11] = mx3(maps.offset2, te - 1, l);
  }
  return meta;
}

/** Accumulates the transcriber's hidden / stem states at the notes, window by window (the Hann-weighted average over windows). */
export class TapGatherer {
  /** [N, 3, 368]: H at the onset, H over the note (<= 1 s), stem over the first 200 ms. */
  readonly acc: Float64Array;
  constructor(
    private ix: NoteIndex,
    private T: number,
    private wsum: Float32Array,
    private hann: Float32Array,
  ) {
    this.acc = new Float64Array(ix.n * 3 * FEAT_DIM);
  }

  /**
   * hidden: [368, 400, 88], stem: [368, 400, 96] (one window's graph outputs); g0 = the window's first song frame.
   */
  addWindow(g0: number, winFrames: number, hidden: Float32Array, stem: Float32Array): void {
    const { ix, T, wsum, hann, acc } = this;
    const a = Math.max(0, g0);
    const b = Math.min(T, g0 + winFrames);
    if (b <= a) return;
    for (let i = 0; i < ix.n; i++) {
      const l = ix.lane[i];
      const t0 = ix.t0[i];
      const hEnd = ix.hEnd[i];
      if (t0 >= b || hEnd <= a) continue;
      const base = i * 3 * FEAT_DIM;
      if (t0 >= a) {
        const c = hann[t0 - g0] / wsum[t0];
        const o = (t0 - g0) * N_KEYS + l;
        for (let ch = 0; ch < FEAT_DIM; ch++) acc[base + ch] += c * hidden[ch * winFrames * N_KEYS + o];
      }
      const cntH = hEnd - t0;
      for (let t = Math.max(t0, a); t < Math.min(hEnd, b); t++) {
        const c = hann[t - g0] / wsum[t] / cntH;
        const o = (t - g0) * N_KEYS + l;
        for (let ch = 0; ch < FEAT_DIM; ch++) acc[base + FEAT_DIM + ch] += c * hidden[ch * winFrames * N_KEYS + o];
      }
      const sEnd = ix.sEnd[i];
      const cntS = sEnd - t0;
      const stemStride = winFrames * 96;
      for (let t = Math.max(t0, a); t < Math.min(sEnd, b); t++) {
        const c = hann[t - g0] / wsum[t] / cntS;
        const o = (t - g0) * 96 + l;
        for (let ch = 0; ch < FEAT_DIM; ch++) acc[base + 2 * FEAT_DIM + ch] += c * stem[ch * stemStride + o];
      }
    }
  }

  /** int8-quantised features with one scale per (note, tap), as the reference stores them; returns the decoded values. */
  finish(): { feat: Float32Array; scale: Float32Array } {
    return quantizeFeatures(this.acc, this.ix.n);
  }
}

// ─── windows ─────────────────────────────────────────────────────────────────

/** Windows covering every note (onsets sorted): fixed time hop; an overfull window is followed by one starting at its first uncovered note. */
export function songWindows(on: Float64Array, W: number, hop: number, nmax: number): { t0: number; sel: number[] }[] {
  const out: { t0: number; sel: number[] }[] = [];
  const n = on.length;
  if (n === 0) return out;
  const end = on[n - 1];
  const lowerBound = (x: number) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (on[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  let t0 = 0;
  for (;;) {
    const a = lowerBound(t0);
    const b = lowerBound(t0 + W);
    const sel: number[] = [];
    for (let i = a; i < Math.min(b, a + nmax); i++) sel.push(i);
    if (sel.length >= 1) out.push({ t0, sel });
    if (b >= n && a + nmax >= b) break;
    if (b - a > nmax) t0 = Math.max(t0 + 0.25 * hop, on[a + (nmax >> 1)]);
    else t0 += hop;
    if (t0 > end) break;
  }
  return out;
}

export interface GroupWindowInput {
  audio: Float32Array;
  /** [768, 12] */
  notes: Float32Array;
  mask: Float32Array;
  /** [768, 3, 368] */
  feat: Float32Array;
  count: number;
}

/** One window's network inputs, or null if it holds fewer than 4 notes. */
export function buildWindow(
  audio16: Int16Array,
  meta: Float32Array,
  feat: Float32Array,
  t0: number,
  W: number,
  sel: number[],
): GroupWindowInput | null {
  if (sel.length < 4) return null;
  const L = Math.round((PAD0 + W + PAD1) * SR);
  const a = new Float32Array(L);
  const s0 = pyRound((t0 - PAD0) * SR);
  const lo = Math.max(s0, 0);
  const hi = Math.min(s0 + L, audio16.length);
  for (let i = lo; i < hi; i++) a[i - s0] = audio16[i] / 32768;
  const n = Math.min(MAX_NOTES, sel.length);
  const notes = new Float32Array(MAX_NOTES * META_DIM);
  for (let r = 0; r < MAX_NOTES; r++) notes[r * META_DIM + 2] = 60;
  const mask = new Float32Array(MAX_NOTES);
  const f = new Float32Array(MAX_NOTES * 3 * FEAT_DIM);
  for (let r = 0; r < n; r++) {
    const src = sel[r];
    for (let c = 0; c < META_DIM; c++) notes[r * META_DIM + c] = meta[src * META_DIM + c];
    notes[r * META_DIM] -= t0;
    notes[r * META_DIM + 1] = Math.min(notes[r * META_DIM + 1] - t0, W + PAD1);
    mask[r] = 1;
    f.set(feat.subarray(src * 3 * FEAT_DIM, (src + 1) * 3 * FEAT_DIM), r * 3 * FEAT_DIM);
  }
  return { audio: a, notes, mask, feat: f, count: n };
}

export function toInt16(y: Float32Array): Int16Array {
  const out = new Int16Array(y.length);
  for (let i = 0; i < y.length; i++) out[i] = Math.min(32767, Math.max(-32768, pyRound(y[i] * 32768)));
  return out;
}

/** Collects the per-window network outputs into the song-level prediction. */
export class PredictionAggregator {
  private acc: Float64Array;
  private wsum: Float64Array;
  private best: Float64Array;
  private eacc: Float64Array;
  private h: Float32Array;
  readonly wins: WindowPrediction[] = [];
  constructor(
    private on: Float64Array,
    private W: number,
    private K: number,
    private E: number,
    private D: number,
  ) {
    const n = on.length;
    this.acc = new Float64Array(n * K);
    this.wsum = new Float64Array(n);
    this.best = new Float64Array(n).fill(-1);
    this.eacc = new Float64Array(n * E);
    this.h = new Float32Array(n * D);
  }

  /** logits [768, K], emb [768, E], h [768, D] for the window's first `sel.length` notes. */
  add(t0: number, sel: number[], logits: Float32Array, emb: Float32Array, h: Float32Array): void {
    const { K, E, D, W } = this;
    const m = sel.length;
    const probs = new Float32Array(m * K);
    for (let r = 0; r < m; r++) {
      let mx = -Infinity;
      for (let k = 0; k < K; k++) mx = Math.max(mx, logits[r * K + k]);
      let s = 0;
      for (let k = 0; k < K; k++) {
        const v = Math.exp(logits[r * K + k] - mx);
        probs[r * K + k] = v;
        s += v;
      }
      for (let k = 0; k < K; k++) probs[r * K + k] /= s;
    }
    for (let r = 0; r < m; r++) {
      const i = sel[r];
      const w = Math.min(1, Math.max(0.05, 1 - Math.abs((this.on[i] - t0) / W - 0.5) * 2));
      for (let k = 0; k < K; k++) this.acc[i * K + k] += probs[r * K + k] * w;
      this.wsum[i] += w;
      for (let c = 0; c < E; c++) this.eacc[i * E + c] += emb[r * E + c] * w;
      if (w > this.best[i]) {
        this.h.set(h.subarray(r * D, (r + 1) * D), i * D);
        this.best[i] = w;
      }
    }
    this.wins.push({ t0, sel, emb: Float32Array.from(emb.subarray(0, m * E)), probs });
  }

  finish(): SongPrediction {
    const { K, E, D } = this;
    const n = this.on.length;
    const probs = new Float32Array(n * K);
    const emb = new Float32Array(n * E);
    for (let i = 0; i < n; i++) {
      const ws = Math.max(this.wsum[i], 1e-9);
      for (let k = 0; k < K; k++) probs[i * K + k] = this.acc[i * K + k] / ws;
      let s = 0;
      for (let c = 0; c < E; c++) s += this.eacc[i * E + c] ** 2;
      const nrm = Math.max(Math.sqrt(s), 1e-9);
      for (let c = 0; c < E; c++) emb[i * E + c] = this.eacc[i * E + c] / nrm;
    }
    return { n, E, K, D, probs, emb, h: this.h, wins: this.wins, W: this.W };
  }
}

// ─── single-pass gathering ───────────────────────────────────────────────────

/** Frames of hidden state kept per onset candidate (frames start-1 .. start+50) and of stem (start-1 .. start+10). */
const PROFILE_H = 52;
const PROFILE_S = 12;
const RING = 800;
/** More candidates than this and the single pass gives up (memory); the caller falls back to a second pass. */
export const MAX_CANDIDATES = 4000;

interface Candidate {
  lane: number;
  /** Peak frame. */
  peak: number;
  /** First stored frame (peak - 1, at least 0). */
  start: number;
  h: Float32Array | null;
  s: Float32Array | null;
}

/**
 * Collects the transcriber's hidden / stem states around every onset candidate while the windows stream in, instead of a
 * second pass over the audio. The Hann weights are known up front, so each window's contribution is added straight into a
 * rolling buffer of per-frame averages; onset peaks are detected on the maps once their frames are final, and a short profile
 * is copied for each. After all windows, notes look their profile up with `featuresFor`.
 */
export class TapStream {
  private ringH = new Float32Array(RING * N_KEYS * FEAT_DIM);
  private ringS = new Float32Array(RING * N_KEYS * FEAT_DIM);
  private high = 0; // frames [0, high) have been zeroed / started
  private cLo = 0;
  private pending: Candidate[] = [];
  private byLane: Map<number, Candidate[]> = new Map();
  count = 0;
  overflow = false;

  constructor(
    private lay: Layout,
    private starts: number[],
    private wsum: Float32Array,
    private hann: Float32Array,
    private avg: MapAverager,
  ) {}

  /** Call after `avg.add(s0, maps)` with the same window's hidden [368,400,88] and stem [368,400,96]. */
  addWindow(wi: number, hidden: Float32Array, stem: Float32Array, winFrames: number): void {
    if (this.overflow) return;
    const { lay } = this;
    const T = lay.frames;
    const g0 = frameOffset(this.starts[wi], lay.gPad);
    const a = Math.max(0, g0);
    const b = Math.min(T, g0 + winFrames);
    // zero ring slots of frames that start being covered
    for (let t = this.high; t < b; t++) {
      const o = (t % RING) * N_KEYS * FEAT_DIM;
      this.ringH.fill(0, o, o + N_KEYS * FEAT_DIM);
      this.ringS.fill(0, o, o + N_KEYS * FEAT_DIM);
    }
    this.high = Math.max(this.high, b);
    if (b > a) {
      for (let c = 0; c < FEAT_DIM; c++) {
        for (let t = a; t < b; t++) {
          const w = this.hann[t - g0] / this.wsum[t];
          const base = (t % RING) * N_KEYS * FEAT_DIM + c;
          const hs = (c * winFrames + (t - g0)) * N_KEYS;
          const ss = (c * winFrames + (t - g0)) * 96;
          for (let l = 0; l < N_KEYS; l++) {
            this.ringH[base + l * FEAT_DIM] += w * hidden[hs + l];
            this.ringS[base + l * FEAT_DIM] += w * stem[ss + l];
          }
        }
      }
    }
    const last = wi === this.starts.length - 1;
    const F = last ? T : Math.min(T, frameOffset(this.starts[wi + 1], lay.gPad));
    this.detect(Math.max(this.cLo, 0), last ? T : Math.max(this.cLo, F - 1), T);
    this.cLo = last ? T : Math.max(this.cLo, F - 1);
    this.complete(F, T, last);
  }

  /** Onset peaks (before NMS) of either voice in frames [from, to), on frames that are final. */
  private detect(from: number, to: number, T: number): void {
    const v: [Head, number][] = [
      ["onset", THRESHOLDS.onTh],
      ["onset2", THRESHOLDS.v2Th],
    ];
    for (let t = from; t < to; t++) {
      for (let l = 0; l < N_KEYS; l++) {
        for (const [head, th] of v) {
          const x = this.avg.valueAt(head, t, l);
          if (x < th) continue;
          const left = t > 0 ? this.avg.valueAt(head, t - 1, l) : -1;
          const right = t + 1 < T ? this.avg.valueAt(head, t + 1, l) : -1;
          if (!(x > left && x >= right)) continue;
          const lane = this.byLane.get(l) ?? [];
          if (lane.some((c) => c.peak === t)) continue;
          const cand: Candidate = { lane: l, peak: t, start: Math.max(t - 1, 0), h: null, s: null };
          lane.push(cand);
          this.byLane.set(l, lane);
          this.pending.push(cand);
          if (++this.count > MAX_CANDIDATES) {
            this.overflow = true;
            return;
          }
        }
      }
    }
  }

  /** Copies the profile of every pending candidate whose frames are final. */
  private complete(F: number, T: number, last: boolean): void {
    const still: Candidate[] = [];
    for (const c of this.pending) {
      const needH = Math.min(c.start + PROFILE_H, T);
      if (!last && needH > F) {
        still.push(c);
        continue;
      }
      const h = new Float32Array(PROFILE_H * FEAT_DIM);
      const s = new Float32Array(PROFILE_S * FEAT_DIM);
      for (let j = 0; j < PROFILE_H && c.start + j < T; j++) {
        const o = ((c.start + j) % RING) * N_KEYS * FEAT_DIM + c.lane * FEAT_DIM;
        h.set(this.ringH.subarray(o, o + FEAT_DIM), j * FEAT_DIM);
        if (j < PROFILE_S) s.set(this.ringS.subarray(o, o + FEAT_DIM), j * FEAT_DIM);
      }
      c.h = h;
      c.s = s;
    }
    this.pending = still;
  }

  /**
   * The gatherer's output for the given notes, or null if a note has no candidate (the caller then falls back to a second pass).
   * Same layout as TapGatherer: [N, 3, 368] = hidden at the onset, hidden over the note (<= 1 s), stem over the first 200 ms.
   */
  featuresFor(nt: Float64Array, ix: NoteIndex): { feat: Float32Array; scale: Float32Array } | null {
    if (this.overflow) return null;
    const n = ix.n;
    const acc = new Float64Array(n * 3 * FEAT_DIM);
    for (let i = 0; i < n; i++) {
      const cands = this.byLane.get(ix.lane[i]);
      const target = nt[i * 4] / FRAME_S;
      let best: Candidate | null = null;
      let bd = Infinity;
      for (const c of cands ?? []) {
        const d = Math.abs(c.peak - target);
        if (d < bd) {
          bd = d;
          best = c;
        }
      }
      if (!best || bd > 0.75 || !best.h || !best.s) return null;
      const t0 = ix.t0[i];
      const hEnd = ix.hEnd[i];
      const sEnd = ix.sEnd[i];
      if (t0 < best.start || hEnd - best.start > PROFILE_H || sEnd - best.start > PROFILE_S) return null;
      const base = i * 3 * FEAT_DIM;
      for (let c = 0; c < FEAT_DIM; c++) acc[base + c] = best.h[(t0 - best.start) * FEAT_DIM + c];
      for (let t = t0; t < hEnd; t++) {
        for (let c = 0; c < FEAT_DIM; c++) acc[base + FEAT_DIM + c] += best.h[(t - best.start) * FEAT_DIM + c] / (hEnd - t0);
      }
      for (let t = t0; t < sEnd; t++) {
        for (let c = 0; c < FEAT_DIM; c++) acc[base + 2 * FEAT_DIM + c] += best.s[(t - best.start) * FEAT_DIM + c] / (sEnd - t0);
      }
    }
    return quantizeFeatures(acc, n);
  }
}

/** int8-quantises [n, 3, 368] accumulated features with one scale per (note, tap), as the reference stores them. */
export function quantizeFeatures(acc: Float64Array, n: number): { feat: Float32Array; scale: Float32Array } {
  const feat = new Float32Array(n * 3 * FEAT_DIM);
  const scale = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let tap = 0; tap < 3; tap++) {
      const o = (i * 3 + tap) * FEAT_DIM;
      let mx = 0;
      for (let c = 0; c < FEAT_DIM; c++) mx = Math.max(mx, Math.abs(acc[o + c]));
      const sc = Math.max(mx, 1e-6) / 127;
      scale[i * 3 + tap] = sc;
      for (let c = 0; c < FEAT_DIM; c++) {
        feat[o + c] = Math.min(127, Math.max(-127, pyRound(acc[o + c] / sc))) * sc;
      }
    }
  }
  return { feat, scale };
}
