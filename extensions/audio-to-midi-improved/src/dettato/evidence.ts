/**
 * dettato evidence repairer: edits the transcriber's notes using its own evidence (probability maps around each note and its
 * last hidden state). Port of dettato/evidence/{features,repair,model}.py (https://github.com/kobimusic/dettato, Apache-2.0).
 * The note transformer runs in ONNX (see tools/export_evidence_onnx.py); the per-note evidence vector, the neighbourhood
 * features and the decoding of the network's outputs are done here.
 */

import { getRealm } from "../muscriptor/engine.js";
import {
  HOP,
  N_KEYS,
  PITCH_LO,
  WIN_FRAMES,
  frameOffset,
  pyRound,
  type DecodedNote,
  type Head,
  type Layout,
  type MapAverager,
} from "./transcriber.js";

// ─── constants ───────────────────────────────────────────────────────────────

export const C_H = 368;
const N_MAP = 33;
export const N_EV = N_MAP + 2 * C_H; // 769
const Q = 32;
export const L_WIN = 8; // seconds of notes per repairer window
const MAX_WIN = 4096; // windows with more notes pass through unchanged
const KEEP_TH = 0.4;
const INSERT_TH = 0.6;
const DEDUP_S = 0.03;
const ONSET_TH = 0.25;

const DON_STEP = 0.005;
const DON_MAX = 0.5;
const N_DON = Math.round((2 * DON_MAX) / DON_STEP) + 1; // 201
const N_DUR = 128;
const DR_STEP = 0.05;
const DR_MAX = 4;
const N_DR = Math.round((2 * DR_MAX) / DR_STEP) + 1; // 161
const INS_T_STEP = 0.01;
const INS_T_MIN = -1;
const INS_T_MAX = 3;
const N_INS_T = Math.round((INS_T_MAX - INS_T_MIN) / INS_T_STEP) + 1; // 401
const INS_P_MAX = 24;
const N_INS_P = 2 * INS_P_MAX + 1; // 49
const N_SLOT = 2;
const INS_W = 1 + N_INS_P + N_INS_T + N_DUR; // 579

const DUR_CENT = (() => {
  const lo = Math.log(0.01);
  const hi = Math.log(16);
  const edges = Array.from({ length: N_DUR + 1 }, (_, i) => Math.exp(lo + ((hi - lo) * i) / N_DUR));
  return Float32Array.from({ length: N_DUR }, (_, i) => Math.sqrt(edges[i] * edges[i + 1]));
})();

/** W[i][j] = 1 when bin j's duration lies within bin i's tolerance (the reference's duration-bin smoothing). */
const DUR_W = (() => {
  const w = new Float32Array(N_DUR * N_DUR);
  for (let i = 0; i < N_DUR; i++) {
    const tol = Math.max(0.2 * DUR_CENT[i], 0.05);
    for (let j = 0; j < N_DUR; j++) if (Math.abs(DUR_CENT[j] - DUR_CENT[i]) <= tol) w[i * N_DUR + j] = 1;
  }
  return w;
})();

// ─── small numeric helpers ───────────────────────────────────────────────────

/** Rounds to the nearest float16 value (the reference stores the first 33 evidence numbers as float16). */
export function roundF16(x: number): number {
  if (x === 0 || !Number.isFinite(x)) return x;
  const a = Math.abs(x);
  let e = Math.floor(Math.log2(a));
  if (2 ** (e + 1) <= a) e++;
  if (2 ** e > a) e--;
  if (e < -14) e = -14;
  const step = 2 ** (e - 10);
  return Math.sign(x) * pyRound(a / step) * step;
}

function lowerBound(arr: Float64Array, x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** argmax (first maximum) of a sliding box sum of width 2*half+1 with zero padding. */
export function boxArgmax(p: Float32Array, off: number, len: number, half: number): number {
  let best = -1;
  let bestV = -Infinity;
  let s = 0;
  for (let j = 0; j <= Math.min(half, len - 1); j++) s += p[off + j]; // window of index 0
  for (let i = 0; i < len; i++) {
    if (s > bestV) {
      bestV = s;
      best = i;
    }
    const add = i + half + 1;
    const del = i - half;
    if (add < len) s += p[off + add];
    if (del >= 0) s -= p[off + del];
  }
  return best;
}

function softmaxInto(src: Float32Array, off: number, len: number, out: Float32Array): void {
  let mx = -Infinity;
  for (let i = 0; i < len; i++) mx = Math.max(mx, src[off + i]);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const v = Math.exp(src[off + i] - mx);
    out[i] = v;
    sum += v;
  }
  for (let i = 0; i < len; i++) out[i] /= sum;
}

// ─── the notes the repairer reads ────────────────────────────────────────────

/** Transcriber notes in the repairer's order (by rounded onset, then pitch) with everything its evidence needs. */
export interface RepairInput {
  n: number;
  /** Onset / offset in seconds, rounded to 4 decimals; offset >= onset + 1 ms. */
  on: Float64Array;
  off: Float64Array;
  pitch: Int32Array;
  vel: Int32Array;
  /** Voice (1 or 2) of each note. */
  slot: Uint8Array;
  /** Frame index of the onset / end (the evidence reads the maps there). */
  lane: Int32Array;
  A: Int32Array;
  B: Int32Array;
}

/** conf (onset probability, 0.25..1) -> velocity 1..127. */
function confVel(conf: number): number {
  const x = (conf - ONSET_TH) / (1 - ONSET_TH);
  return Math.min(127, Math.max(1, pyRound(1 + 126 * x)));
}

export function repairInput(decoded: DecodedNote[], T: number): RepairInput {
  const rows = decoded.map((d) => {
    const on = Math.round(d.onset * 1e4) / 1e4;
    const off = Math.round(d.offset * 1e4) / 1e4;
    return { d, on, off: Math.max(off, on + 1e-3) };
  });
  rows.sort((a, b) => a.on - b.on || a.d.pitch - b.d.pitch);
  const n = rows.length;
  const out: RepairInput = {
    n,
    on: new Float64Array(n),
    off: new Float64Array(n),
    pitch: new Int32Array(n),
    vel: new Int32Array(n),
    slot: new Uint8Array(n),
    lane: new Int32Array(n),
    A: new Int32Array(n),
    B: new Int32Array(n),
  };
  rows.forEach((r, i) => {
    out.on[i] = r.on;
    out.off[i] = r.off;
    out.pitch[i] = r.d.pitch;
    out.vel[i] = confVel(r.d.conf);
    out.slot[i] = r.d.slot;
    out.lane[i] = r.d.pitch - PITCH_LO;
    // frame indices come from the transcriber's own (unrounded) times
    const a = Math.min(Math.max(pyRound(r.d.onset / HOP), 0), T - 1);
    out.A[i] = a;
    out.B[i] = Math.min(Math.max(pyRound(r.d.offset / HOP), a + 1), T);
  });
  return out;
}

// ─── evidence vector ─────────────────────────────────────────────────────────

/** The 31 probability-map numbers of every note (the two hidden-state spreads are appended by `assembleEvidence`). */
export function mapEvidence(maps: Record<Head, Float32Array>, T: number, inp: RepairInput): Float32Array {
  const M = N_MAP - 2; // 31
  const out = new Float32Array(inp.n * M);
  const c = (t: number) => Math.min(Math.max(t, 0), T - 1);
  const on1 = maps.onset;
  for (let i = 0; i < inp.n; i++) {
    const L = inp.lane[i];
    const A = inp.A[i];
    const B = inp.B[i];
    const two = inp.slot[i] === 2;
    const own = two ? [maps.onset2, maps.frame2, maps.offset2] : [maps.onset, maps.frame, maps.offset];
    const oth = two ? [maps.onset, maps.frame, maps.offset] : [maps.onset2, maps.frame2, maps.offset2];
    const [on, fr, off] = own;
    const span = Math.max(B - A, 1);
    const f: number[] = [];
    for (let d = -2; d <= 2; d++) f.push(on[c(A + d) * N_KEYS + L]);
    for (let j = 0; j < 8; j++) f.push(fr[c(A + Math.floor((j * span) / 8)) * N_KEYS + L]);
    for (const k of [1, 3, 6, 12]) f.push(fr[c(B - 1 + k) * N_KEYS + L]);
    let pre = 0;
    for (let k = 1; k <= 5; k++) pre = Math.max(pre, A - k >= 0 ? fr[c(A - k) * N_KEYS + L] : 0);
    f.push(pre);
    let om = 0;
    let opos = 0;
    const lo = A + 1;
    const hi = Math.min(B + 12, T);
    if (hi > lo) {
      let bj = 0;
      let bv = -Infinity;
      for (let t = lo; t < hi; t++) {
        const v = off[t * N_KEYS + L];
        if (v > bv) {
          bv = v;
          bj = t - lo;
        }
      }
      om = bv;
      opos = Math.min((bj + 1) / span, 2);
    }
    f.push(om, opos, off[c(B - 1) * N_KEYS + L]);
    const [o_on, o_fr] = oth;
    f.push(Math.max(o_on[c(A - 1) * N_KEYS + L], o_on[c(A) * N_KEYS + L], o_on[c(A + 1) * N_KEYS + L]));
    f.push(o_fr[c(A) * N_KEYS + L]);
    let m4 = 0;
    for (let j = 0; j < 4; j++) m4 += o_fr[c(A + Math.floor((j * span) / 4)) * N_KEYS + L];
    f.push(m4 / 4);
    f.push(two ? 1 : 0);
    for (const dl of [-1, 1, -12, 12, 19, 24]) {
      const l2 = L + dl;
      if (l2 < 0 || l2 >= N_KEYS) {
        f.push(0);
        continue;
      }
      f.push(Math.max(on1[c(A - 1) * N_KEYS + l2], on1[c(A) * N_KEYS + l2], on1[c(A + 1) * N_KEYS + l2]));
    }
    out.set(f, i * M);
  }
  return out;
}

/** Standardises one 368-vector, clips and quantises it to steps of 1/32; returns the log of its spread. */
function stdQ(x: Float32Array | Float64Array, off: number, dst: Float32Array, dOff: number): number {
  let mu = 0;
  for (let c = 0; c < C_H; c++) mu += x[off + c];
  mu /= C_H;
  let v = 0;
  for (let c = 0; c < C_H; c++) v += (x[off + c] - mu) ** 2;
  const sd = Math.sqrt(v / C_H) + 1e-6;
  for (let c = 0; c < C_H; c++) {
    const z = Math.min(3.96, Math.max(-3.96, (x[off + c] - mu) / sd));
    dst[dOff + c] = pyRound(z * Q) / Q;
  }
  return Math.log(sd);
}

/** [n, 769] evidence from the map numbers and each note's hidden state at its onset and its mean over the note. */
export function assembleEvidence(mf: Float32Array, at: Float32Array, mean: Float32Array, n: number): Float32Array {
  const M = N_MAP - 2;
  const ev = new Float32Array(n * N_EV);
  for (let i = 0; i < n; i++) {
    const o = i * N_EV;
    for (let k = 0; k < M; k++) ev[o + k] = roundF16(mf[i * M + k]);
    ev[o + M] = roundF16(stdQ(at, i * C_H, ev, o + N_MAP));
    ev[o + M + 1] = roundF16(stdQ(mean, i * C_H, ev, o + N_MAP + C_H));
  }
  return ev;
}

// ─── hidden-state harvest (single pass) ──────────────────────────────────────

const RING = 520;
const PAGE = 1024; // cells per page
/** Hidden vectors are kept where the lane shows any activity; a lane below this on every map is not stored. */
const HARVEST_TH = 0.2;

/**
 * Collects the transcriber's last hidden state where notes can be, while the windows stream in (no second pass over the audio).
 * Each window's Hann-weighted share is added into a rolling buffer of per-frame averages; once a frame is final, the vectors of
 * the lanes that show any onset / frame probability are copied out. After the last window, `gather` reads the vectors at a
 * note's onset and their mean over the note.
 */
export class HiddenHarvest {
  private ring = new Float32Array(RING * N_KEYS * C_H);
  private high = 0;
  private done = 0; // frames [0, done) have been harvested
  private cell: Int32Array;
  private pages: Float32Array[] = [];
  private cells = 0;

  constructor(
    private lay: Layout,
    private starts: number[],
    private wsum: Float32Array,
    private hann: Float32Array,
    private avg: MapAverager,
  ) {
    this.cell = new Int32Array(lay.frames * N_KEYS).fill(-1);
  }

  get cellCount(): number {
    return this.cells;
  }

  /** Call after `avg.add(s0, maps)` with the same window's hidden [368,400,88]. */
  addWindow(wi: number, hidden: Float32Array): void {
    const { lay } = this;
    const T = lay.frames;
    const g0 = frameOffset(this.starts[wi], lay.gPad);
    const a = Math.max(0, g0);
    const b = Math.min(T, g0 + WIN_FRAMES);
    for (let t = this.high; t < b; t++) {
      const o = (t % RING) * N_KEYS * C_H;
      this.ring.fill(0, o, o + N_KEYS * C_H);
    }
    this.high = Math.max(this.high, b);
    if (b > a) {
      for (let c = 0; c < C_H; c++) {
        for (let t = a; t < b; t++) {
          const w = this.hann[t - g0] / this.wsum[t];
          const base = (t % RING) * N_KEYS * C_H + c;
          const hs = (c * WIN_FRAMES + (t - g0)) * N_KEYS;
          for (let l = 0; l < N_KEYS; l++) this.ring[base + l * C_H] += w * hidden[hs + l];
        }
      }
    }
    const last = wi === this.starts.length - 1;
    const F = last ? T : Math.min(T, frameOffset(this.starts[wi + 1], lay.gPad));
    for (let t = this.done; t < F; t++) this.harvestFrame(t);
    this.done = Math.max(this.done, F);
  }

  private harvestFrame(t: number): void {
    const { avg } = this;
    const heads: Head[] = ["onset", "frame", "offset", "onset2", "frame2", "offset2"];
    for (let l = 0; l < N_KEYS; l++) {
      let hot = false;
      for (const h of heads) {
        if (avg.valueAt(h, t, l) >= HARVEST_TH) {
          hot = true;
          break;
        }
      }
      if (!hot) continue;
      const id = this.cells++;
      if ((id >> 10) >= this.pages.length) this.pages.push(new Float32Array(PAGE * C_H));
      const src = (t % RING) * N_KEYS * C_H + l * C_H;
      this.pages[id >> 10].set(this.ring.subarray(src, src + C_H), (id & (PAGE - 1)) * C_H);
      this.cell[t * N_KEYS + l] = id;
    }
  }

  /** Per note: the vector at its onset frame, and the mean over [A, B) (missing cells count as zero, as sub-threshold frames). */
  gather(inp: RepairInput): { at: Float32Array; mean: Float32Array } {
    const at = new Float32Array(inp.n * C_H);
    const mean = new Float32Array(inp.n * C_H);
    for (let i = 0; i < inp.n; i++) {
      const L = inp.lane[i];
      const A = inp.A[i];
      const B = inp.B[i];
      const id0 = this.cell[A * N_KEYS + L];
      if (id0 >= 0) at.set(this.pages[id0 >> 10].subarray((id0 & (PAGE - 1)) * C_H, ((id0 & (PAGE - 1)) + 1) * C_H), i * C_H);
      for (let t = A; t < B; t++) {
        const id = this.cell[t * N_KEYS + L];
        if (id < 0) continue;
        const pg = this.pages[id >> 10];
        const o = (id & (PAGE - 1)) * C_H;
        for (let c = 0; c < C_H; c++) mean[i * C_H + c] += pg[o + c];
      }
      const inv = 1 / Math.max(B - A, 1);
      for (let c = 0; c < C_H; c++) mean[i * C_H + c] *= inv;
    }
    return { at, mean };
  }
}

// ─── neighbourhood features (inputs of the network) ──────────────────────────

const BIG = 10;
const slog = (x: number) => Math.sign(x) * Math.log1p(Math.abs(x) * 20);

/** [n, 8]: gaps to the previous / next note on the same key, overlap with the next one, chord size and note densities. */
export function contextFeatures(on: Float32Array, dur: Float32Array, pitch: Int32Array): Float32Array {
  const n = on.length;
  const out = new Float32Array(n * 8);
  const off = new Float32Array(n);
  for (let i = 0; i < n; i++) off[i] = on[i] + dur[i];
  for (let i = 0; i < n; i++) {
    let prevDt = BIG;
    let prevIdx = 0;
    let nextDt = BIG;
    let chord = 0;
    let dens = 0;
    let near = 0;
    for (let j = 0; j < n; j++) {
      const dt = on[j] - on[i];
      const adt = Math.abs(dt);
      if (adt < 0.035) chord++;
      if (adt < 0.5) dens++;
      if (j === i || pitch[j] !== pitch[i]) continue;
      if (dt <= 0 && -dt < prevDt) {
        prevDt = -dt;
        prevIdx = j;
      }
      if (dt > 0 && dt < nextDt) nextDt = dt;
      if (adt < 0.25) near++;
    }
    const prevOff = off[prevIdx];
    const prevGapOff = prevDt < BIG ? on[i] - prevOff : BIG;
    const nextOverlap = nextDt < BIG ? off[i] - (on[i] + nextDt) : -BIG;
    const o = i * 8;
    out[o] = slog(prevDt);
    out[o + 1] = slog(prevGapOff);
    out[o + 2] = slog(nextDt);
    out[o + 3] = slog(nextOverlap);
    out[o + 4] = Math.log1p(chord);
    out[o + 5] = Math.log1p(dens);
    out[o + 6] = Math.log1p(dens);
    out[o + 7] = Math.log1p(near);
  }
  return out;
}

const GRID_P = Float64Array.from({ length: 72 }, (_, i) => Math.exp(Math.log(0.18) + ((Math.log(1.5) - Math.log(0.18)) * i) / 71));
const SUBDIV = [1, 2, 3, 4, 6, 8];

/** [n, 28]: phase of each note on the window's two strongest beat periods (comb filter over 72 periods of 0.18-1.5 s). */
export function gridFeatures(on: Float32Array): Float32Array {
  const n = on.length;
  const out = new Float32Array(n * 28);
  if (n === 0) return out;
  const P = GRID_P.length;
  const R = new Float64Array(P);
  const phase = new Float64Array(P);
  for (let p = 0; p < P; p++) {
    let zr = 0;
    let zi = 0;
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * on[i]) / GRID_P[p];
      zr += Math.cos(a);
      zi += Math.sin(a);
    }
    R[p] = Math.sqrt(zr * zr + zi * zi) / Math.max(n, 1);
    phase[p] = Math.atan2(zi, zr);
  }
  const Rm = Float64Array.from(R);
  for (let rep = 0; rep < 2; rep++) {
    let k = 0;
    for (let p = 1; p < P; p++) if (Rm[p] > Rm[k]) k = p;
    const Pk = GRID_P[k];
    for (let i = 0; i < n; i++) {
      const base = (2 * Math.PI * on[i]) / Pk - phase[k];
      let o = i * 28 + rep * 14;
      for (const m of SUBDIV) {
        out[o++] = Math.sin(m * base);
        out[o++] = Math.cos(m * base);
      }
      out[o++] = R[k];
      out[o++] = Math.log(Pk);
    }
    for (let p = 0; p < P; p++) if (Math.abs(p - k) <= 3) Rm[p] = -1;
  }
  return out;
}

// ─── running the network ─────────────────────────────────────────────────────

/** Per input note: P(keep) and the corrected onset / end (NaN = its window passed through), and the insertion proposals. */
export interface Edits {
  pk: Float64Array;
  onR: Float64Array;
  offR: Float64Array;
  ins: { on: number; off: number; pitch: number; score: number }[];
}

type OrtLike = {
  Tensor: new (type: string, data: ArrayBufferView, dims: number[]) => unknown;
};
type SessionLike = {
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayBufferView }>>;
};

export async function repairEdits(
  ort: OrtLike,
  session: SessionLike,
  inp: RepairInput,
  ev: Float32Array,
  opts: { signal?: AbortSignal; onProgress?: (frac: number) => void } = {},
): Promise<Edits> {
  const n = inp.n;
  const edits: Edits = {
    pk: new Float64Array(n).fill(NaN),
    onR: new Float64Array(n).fill(NaN),
    offR: new Float64Array(n).fill(NaN),
    ins: [],
  };
  if (!n) return edits;
  const realm = getRealm();
  let end = 0;
  for (let i = 0; i < n; i++) end = Math.max(end, inp.off[i]);
  const nWin = Math.ceil((end + L_WIN) / L_WIN);
  const pb = new Float32Array(N_DON);
  const prb = new Float32Array(N_DR);
  const ptb = new Float32Array(N_INS_T);
  const pdb = new Float32Array(N_DUR);
  for (let w = 0; w < nWin; w++) {
    opts.signal?.throwIfAborted();
    opts.onProgress?.(w / nWin);
    const t0 = w * L_WIN;
    const lo = lowerBound(inp.on, t0);
    const hi = lowerBound(inp.on, t0 + L_WIN);
    const m = hi - lo;
    if (m <= 0 || m > MAX_WIN) continue;
    const feed = (T: "float32" | "int64", dims: number[], len: number) => {
      const data = T === "int64" ? new realm.BigInt64Array(len) : new realm.Float32Array(len);
      return data as unknown as { [i: number]: number | bigint } & ArrayBufferView;
    };
    const instT = feed("int64", [1, m], m);
    const pitchT = feed("int64", [1, m], m);
    const velT = feed("int64", [1, m], m);
    const onT = new realm.Float32Array(m);
    const durT = new realm.Float32Array(m);
    const evT = new realm.Float32Array(m * N_EV);
    for (let i = 0; i < m; i++) {
      const s = lo + i;
      instT[i] = 0n;
      pitchT[i] = BigInt(inp.pitch[s]);
      velT[i] = BigInt(inp.vel[s]);
      onT[i] = inp.on[s] - t0;
      durT[i] = Math.max(inp.off[s] - inp.on[s], 0);
    }
    evT.set(ev.subarray(lo * N_EV, hi * N_EV));
    const ctx = contextFeatures(onT, durT, inp.pitch.subarray(lo, hi));
    const grid = gridFeatures(onT);
    const ctxT = new realm.Float32Array(m * 8);
    ctxT.set(ctx);
    const gridT = new realm.Float32Array(m * 28);
    gridT.set(grid);
    const out = await session.run({
      inst: new ort.Tensor("int64", instT, [1, m]),
      pitch: new ort.Tensor("int64", pitchT, [1, m]),
      vel: new ort.Tensor("int64", velT, [1, m]),
      on: new ort.Tensor("float32", onT, [1, m]),
      dur: new ort.Tensor("float32", durT, [1, m]),
      ev: new ort.Tensor("float32", evT, [1, m, N_EV]),
      ctx: new ort.Tensor("float32", ctxT, [1, m, 8]),
      grid: new ort.Tensor("float32", gridT, [1, m, 28]),
    });
    const keep = out.keep.data as Float32Array;
    const don = out.don.data as Float32Array;
    const durR = out.dur_ratio.data as Float32Array;
    const ins = out.ins.data as Float32Array;
    for (let i = 0; i < m; i++) {
      const s = lo + i;
      const pk = 1 / (1 + Math.exp(-keep[i]));
      softmaxInto(don, i * N_DON, N_DON, pb);
      const donB = boxArgmax(pb, 0, N_DON, Math.round(0.05 / DON_STEP));
      softmaxInto(durR, i * N_DR, N_DR, prb);
      const rb = boxArgmax(prb, 0, N_DR, 3);
      const dur = Math.max(durT[i], 1e-4) * Math.exp(rb * DR_STEP - DR_MAX);
      const onK = onT[i] + (donB * DON_STEP - DON_MAX);
      // a note whose corrected onset leaves the window is dropped
      const ok = onK >= 0 && onK < L_WIN;
      edits.pk[s] = ok ? pk : -1;
      edits.onR[s] = onK + t0;
      edits.offR[s] = onK + dur + t0;
      for (let k = 0; k < N_SLOT; k++) {
        const o = (i * N_SLOT + k) * INS_W;
        const score = 1 / (1 + Math.exp(-ins[o]));
        let ip = 0;
        let ipv = -Infinity;
        for (let q = 0; q < N_INS_P; q++) {
          if (ins[o + 1 + q] > ipv) {
            ipv = ins[o + 1 + q];
            ip = q;
          }
        }
        ip -= INS_P_MAX;
        softmaxInto(ins, o + 1 + N_INS_P, N_INS_T, ptb);
        const it = boxArgmax(ptb, 0, N_INS_T, Math.round(0.05 / INS_T_STEP));
        softmaxInto(ins, o + 1 + N_INS_P + N_INS_T, N_DUR, pdb);
        let idd = 0;
        let idv = -Infinity;
        for (let j = 0; j < N_DUR; j++) {
          let acc = 0;
          for (let q = 0; q < N_DUR; q++) acc += pdb[q] * DUR_W[q * N_DUR + j];
          if (acc > idv) {
            idv = acc;
            idd = j;
          }
        }
        const onI = onT[i] + (it * INS_T_STEP + INS_T_MIN);
        if (onI >= 0 && onI < L_WIN) {
          edits.ins.push({
            on: onI + t0,
            off: onI + DUR_CENT[idd] + t0,
            pitch: Math.min(127, Math.max(0, inp.pitch[s] + ip)),
            score,
          });
        }
      }
    }
  }
  opts.onProgress?.(1);
  return edits;
}

// ─── applying the edits ──────────────────────────────────────────────────────

export interface RepairedNote {
  onset: number;
  offset: number;
  pitch: number;
  /** True for a note the repairer added. */
  inserted: boolean;
  /** For a kept note: the velocity the transcriber's confidence gave it. */
  vel: number;
  score: number;
}

interface Cand {
  pitch: number;
  on: number;
  off: number;
  score: number;
  kind: 0 | 1;
  vel: number;
}

/** Same pitch within `DEDUP_S`: keep the higher score. */
function dedupIdx(c: Cand[], idx: number[]): number[] {
  if (idx.length < 2) return idx;
  const o = [...idx].sort((a, b) => c[a].pitch - c[b].pitch || c[a].on - c[b].on);
  const keep = new Array(o.length).fill(true);
  for (let j = 0; j + 1 < o.length; j++) {
    const a = c[o[j]];
    const b = c[o[j + 1]];
    if (a.pitch === b.pitch && b.on - a.on < DEDUP_S) {
      if (!keep[j]) continue;
      if (a.score >= b.score) keep[j + 1] = false;
      else keep[j] = false;
    }
  }
  return o.filter((_, j) => keep[j]);
}

/** A kept note is never removed: an insertion goes when a kept note of its pitch starts within tolerance. */
function safeDedup(c: Cand[]): Cand[] {
  const kept: number[] = [];
  const ins: number[] = [];
  c.forEach((x, i) => (x.kind === 0 ? kept : ins).push(i));
  if (!ins.length) return c;
  const byPitch = new Map<number, number[]>();
  for (const q of kept) {
    const l = byPitch.get(c[q].pitch);
    if (l) l.push(c[q].on);
    else byPitch.set(c[q].pitch, [c[q].on]);
  }
  for (const l of byPitch.values()) l.sort((a, b) => a - b);
  const ok = ins.filter((q) => {
    const v = byPitch.get(c[q].pitch);
    if (!v) return true;
    return !v.some((t) => Math.abs(t - c[q].on) < DEDUP_S);
  });
  const insOk = dedupIdx(c, ok);
  return [...kept, ...insOk].sort((a, b) => a - b).map((i) => c[i]);
}

export function applyEdits(inp: RepairInput, e: Edits): RepairedNote[] {
  const rows: Cand[] = [];
  for (let j = 0; j < inp.n; j++) {
    if (Number.isNaN(e.pk[j])) {
      rows.push({ pitch: inp.pitch[j], on: inp.on[j], off: inp.off[j], score: 1, kind: 0, vel: inp.vel[j] });
    } else if (e.pk[j] >= KEEP_TH) {
      rows.push({ pitch: inp.pitch[j], on: e.onR[j], off: e.offR[j], score: e.pk[j], kind: 0, vel: inp.vel[j] });
    }
  }
  for (const x of e.ins) {
    if (x.score >= INSERT_TH) rows.push({ pitch: x.pitch, on: x.on, off: x.off, score: x.score, kind: 1, vel: 0 });
  }
  const c = safeDedup(rows);
  const out = c.map((x) => {
    const on = Math.round(x.on * 1e4) / 1e4;
    return {
      onset: on,
      offset: Math.round(Math.max(x.off, x.on + 0.01) * 1e4) / 1e4,
      pitch: x.pitch,
      inserted: x.kind === 1,
      vel: x.vel,
      score: x.score,
    } as RepairedNote;
  });
  return out.sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
}
