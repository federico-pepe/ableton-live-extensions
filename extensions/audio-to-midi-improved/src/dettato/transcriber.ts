/**
 * dettato transcriber glue: 8 s windows -> Hann-weighted probability maps -> notes.
 * Port of dettato/transcriber/{core,decode}.py (https://github.com/kobimusic/dettato, Apache-2.0).
 * The network itself runs in ONNX (see tools/export_dettato_onnx.py).
 */

export const SR = 16000;
export const N_KEYS = 88;
export const PITCH_LO = 21;
export const WIN_S = 8;
export const HOP = 0.02; // seconds per output frame
export const WIN_SAMPLES = WIN_S * SR;
export const WIN_FRAMES = Math.round(WIN_S / HOP); // 400
export const HEADS = ["onset", "frame", "offset", "onset2", "frame2", "offset2"] as const;
export type Head = (typeof HEADS)[number];

export const THRESHOLDS = {
  onTh: 0.25,
  offTh: 0.3,
  frTh: 0.4,
  frLowFrames: 2,
  onNms: 3,
  v2Th: 0.3,
};

/** Python's round(): halves go to the even neighbour. */
export function pyRound(x: number): number {
  const r = Math.round(x);
  if (Math.abs(x % 1) === 0.5 && r % 2 !== 0) return r - 1;
  return r;
}

export interface Layout {
  /** Frames in the whole recording. */
  frames: number;
  /** Padded-sample start of each window. */
  starts: number[];
  pad: number;
  gPad: number;
}

export function layout(nSamples: number, hopFrac = 0.25): Layout {
  const frames = Math.ceil(nSamples / SR / HOP);
  const step = Math.max(1, pyRound(WIN_SAMPLES * hopFrac));
  const pad = WIN_SAMPLES / 2;
  const starts: number[] = [];
  for (let s = 0; s < nSamples + pad; s += step) starts.push(s);
  return { frames, starts, pad, gPad: pyRound(pad / SR / HOP) };
}

export function frameOffset(s0: number, gPad: number): number {
  return pyRound(s0 / SR / HOP) - gPad;
}

/** The window of padded audio starting at `s0` (zeros outside the recording). */
export function windowAudio(audio: Float32Array, lay: Layout, s0: number, out: Float32Array): Float32Array {
  out.fill(0);
  // padded[i] = audio[i - pad]
  const from = s0 - lay.pad;
  const lo = Math.max(0, from);
  const hi = Math.min(audio.length, from + WIN_SAMPLES);
  if (hi > lo) out.set(audio.subarray(lo, hi), lo - from);
  return out;
}

/** Accumulates per-window probability maps into Hann-weighted per-frame means. */
export class MapAverager {
  readonly maps: Float32Array[];
  private wsum: Float32Array;
  private hann: Float32Array;
  constructor(private lay: Layout) {
    this.maps = HEADS.map(() => new Float32Array(lay.frames * N_KEYS));
    this.wsum = new Float32Array(lay.frames);
    this.hann = new Float32Array(WIN_FRAMES);
    for (let i = 0; i < WIN_FRAMES; i++) {
      this.hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 1)) / (WIN_FRAMES + 1));
    }
  }

  /** `window` is the graph output for one window: [6, 400, 88] flattened. */
  add(s0: number, window: Float32Array): void {
    const g0 = frameOffset(s0, this.lay.gPad);
    const a = Math.max(0, g0);
    const b = Math.min(this.lay.frames, g0 + WIN_FRAMES);
    if (b <= a) return;
    for (let h = 0; h < HEADS.length; h++) {
      const dst = this.maps[h];
      const base = h * WIN_FRAMES * N_KEYS;
      for (let t = a; t < b; t++) {
        const w = this.hann[t - g0];
        const so = base + (t - g0) * N_KEYS;
        const dofs = t * N_KEYS;
        for (let k = 0; k < N_KEYS; k++) dst[dofs + k] += window[so + k] * w;
      }
    }
    for (let t = a; t < b; t++) this.wsum[t] += this.hann[t - g0];
  }

  /** Current averaged value of one head at (frame, lane): only final once every window covering the frame has been added. */
  valueAt(head: Head, t: number, lane: number): number {
    const h = HEADS.indexOf(head);
    return this.maps[h][t * N_KEYS + lane] / Math.max(this.wsum[t], 1e-6);
  }

  /** Per-frame sum of the Hann weights of the windows added so far (and the window taper), for gathering further states. */
  weights(): { wsum: Float32Array; hann: Float32Array } {
    return { wsum: Float32Array.from(this.wsum, (w) => Math.max(w, 1e-6)), hann: this.hann };
  }

  /** Divide by the weight sum; returns the six maps [frames, 88] by head name. */
  finish(): Record<Head, Float32Array> {
    const out = {} as Record<Head, Float32Array>;
    HEADS.forEach((name, h) => {
      const m = this.maps[h];
      for (let t = 0; t < this.lay.frames; t++) {
        const w = Math.max(this.wsum[t], 1e-6);
        for (let k = 0; k < N_KEYS; k++) m[t * N_KEYS + k] /= w;
      }
      out[name] = m;
    });
    return out;
  }
}

// ─── Decoding (probability maps -> notes) ────────────────────────────────────

export interface DecodedNote {
  onset: number;
  offset: number;
  pitch: number;
  conf: number;
  slot: 1 | 2;
}

/** local maxima >= th along time (plateaus: first frame). */
function peaks(p: Float32Array, T: number, th: number): Uint8Array {
  const out = new Uint8Array(T * N_KEYS);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < N_KEYS; k++) {
      const v = p[t * N_KEYS + k];
      const left = t > 0 ? p[(t - 1) * N_KEYS + k] : -1;
      const right = t + 1 < T ? p[(t + 1) * N_KEYS + k] : -1;
      if (v >= th && v > left && v >= right) out[t * N_KEYS + k] = 1;
    }
  }
  return out;
}

function refine(p: Float32Array, T: number, t: number, l: number): number {
  const C = p[t * N_KEYS + l];
  const A = t > 0 ? p[(t - 1) * N_KEYS + l] : C;
  const B = t + 1 < T ? p[(t + 1) * N_KEYS + l] : C;
  const den = 2 * (C - Math.min(A, B));
  if (den <= 1e-6) return 0;
  return Math.min(0.5, Math.max(-0.5, (B - A) / den));
}

function lowerBound(arr: number[], x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface DecodeOpts {
  onTh: number;
  offTh: number;
  frTh: number;
  frLowFrames: number;
  onNms: number;
  minDur?: number;
  offMinFrames?: number;
}

/** One voice's maps (each [T, 88]) -> notes [onset s, offset s, MIDI pitch]. */
export function decodeVoice(
  on: Float32Array,
  fr: Float32Array,
  off: Float32Array,
  T: number,
  o: DecodeOpts,
): [number, number, number][] {
  const minDur = o.minDur ?? 0.02;
  const offMinFrames = o.offMinFrames ?? 2;
  const pkOn = peaks(on, T, o.onTh);
  const pkOff = peaks(off, T, o.offTh);
  // run[t, l]: frame prob below frTh for frLowFrames consecutive frames starting at t
  const low = new Uint8Array(T * N_KEYS);
  for (let i = 0; i < low.length; i++) low[i] = fr[i] < o.frTh ? 1 : 0;
  const run = Uint8Array.from(low);
  for (let k = 1; k < o.frLowFrames; k++) {
    for (let t = 0; t < T - k; t++) {
      for (let l = 0; l < N_KEYS; l++) run[t * N_KEYS + l] &= low[(t + k) * N_KEYS + l];
    }
  }

  const notes: [number, number, number][] = [];
  for (let l = 0; l < N_KEYS; l++) {
    let ons: number[] = [];
    const offs: number[] = [];
    const lows: number[] = [];
    for (let t = 0; t < T; t++) {
      if (pkOn[t * N_KEYS + l]) ons.push(t);
      if (pkOff[t * N_KEYS + l]) offs.push(t);
      if (run[t * N_KEYS + l]) lows.push(t);
    }
    if (ons.length === 0) continue;
    if (o.onNms > 0 && ons.length > 1) {
      const keep = new Array(ons.length).fill(true);
      const order = ons.map((_, i) => i).sort((a, b) => on[ons[b] * N_KEYS + l] - on[ons[a] * N_KEYS + l] || a - b);
      for (const oi of order) {
        if (!keep[oi]) continue;
        for (let j = 0; j < ons.length; j++) {
          if (j !== oi && Math.abs(ons[j] - ons[oi]) <= o.onNms) keep[j] = false;
        }
      }
      ons = ons.filter((_, i) => keep[i]);
    }
    for (let i = 0; i < ons.length; i++) {
      const t0 = ons[i];
      const u0 = t0 + refine(on, T, t0, l);
      const nxt = i + 1 < ons.length ? ons[i + 1] : T;
      let j = lowerBound(lows, t0 + 1);
      const eFr = j < lows.length ? lows[j] : T;
      j = lowerBound(offs, t0 + offMinFrames);
      const eOff = j < offs.length ? offs[j] : T;
      let u1: number;
      if (eOff < T && eOff <= Math.min(eFr, nxt)) u1 = eOff + refine(off, T, eOff, l);
      else if (eFr <= nxt) u1 = eFr - 0.5;
      else u1 = nxt + (nxt < T ? refine(on, T, nxt, l) : 0);
      const onS = u0 * HOP;
      const offS = Math.max(u1 * HOP, u0 * HOP + minDur);
      notes.push([onS, offS, PITCH_LO + l]);
    }
  }
  notes.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return notes;
}

/** Both voices -> notes sorted by (onset, offset, pitch); conf = the voice's onset probability at the onset frame. */
export function notesFromMaps(maps: Record<Head, Float32Array>, T: number): DecodedNote[] {
  const th = THRESHOLDS;
  const rows: DecodedNote[] = [];
  const voices: [1 | 2, Head, Head, Head, number][] = [
    [1, "onset", "frame", "offset", th.onTh],
    [2, "onset2", "frame2", "offset2", th.v2Th],
  ];
  for (const [slot, a, b, c, onTh] of voices) {
    const on = maps[a];
    const found = decodeVoice(on, maps[b], maps[c], T, {
      onTh,
      offTh: th.offTh,
      frTh: th.frTh,
      frLowFrames: th.frLowFrames,
      onNms: th.onNms,
    });
    for (const [u0, u1, p] of found) {
      const t = Math.min(Math.max(pyRound(u0 / HOP), 0), T - 1);
      rows.push({ onset: u0, offset: u1, pitch: p, conf: on[t * N_KEYS + (p - PITCH_LO)], slot });
    }
  }
  rows.sort((x, y) => x.onset - y.onset || x.offset - y.offset || x.pitch - y.pitch);
  return rows;
}

/** Final per-frame Hann weight sums for a set of window starts (known before any window is run). */
export function finalWeights(lay: Layout, starts: number[]): { wsum: Float32Array; hann: Float32Array } {
  const hann = new Float32Array(WIN_FRAMES);
  for (let i = 0; i < WIN_FRAMES; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 1)) / (WIN_FRAMES + 1));
  const wsum = new Float32Array(lay.frames);
  for (const s0 of starts) {
    const g0 = frameOffset(s0, lay.gPad);
    const a = Math.max(0, g0);
    const b = Math.min(lay.frames, g0 + WIN_FRAMES);
    for (let t = a; t < b; t++) wsum[t] += hann[t - g0];
  }
  for (let t = 0; t < wsum.length; t++) wsum[t] = Math.max(wsum[t], 1e-6);
  return { wsum, hann };
}

/**
 * The windows the grouper reads its features from: every other window of the reference's 2 s hop (a 4 s hop), taken from the
 * windows that were run. A coarser main hop than 4 s uses all windows.
 */
export function subWindows(active: number[]): number[] {
  const step = pyRound(WIN_SAMPLES * 0.5);
  const sub = active.filter((s0) => s0 % step === 0);
  return sub.length ? sub : active;
}
