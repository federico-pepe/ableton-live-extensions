/**
 * dettato grouper decode: per-note predictions -> instrument tracks ("cluster, then name").
 * Port of dettato/grouper/decode.py (https://github.com/kobimusic/dettato, Apache-2.0).
 *
 * 1. Per-window average-linkage clusters on (1 - embedding cosine) + lam (1 - instrument-distribution cosine), cut at tau,
 *    chained across overlapping windows by Hungarian matching on shared notes.
 * 2. Tracklets merged by size-weighted average linkage until the closest pair is farther than tau2.
 * 3. k-means style refinement passes; small tracks folded into the most similar big one.
 * 4. Stray tracks absorbed into larger ones unless clearly their own instrument.
 * 5. Naming by expected credit over the instrument vocabulary.
 */

import { CREDIT } from "./instruments.js";

export interface WindowPrediction {
  t0: number;
  /** Indices (into the song's notes) of the window's notes. */
  sel: number[];
  /** Track embeddings, [sel.length, E] row-major. */
  emb: Float32Array;
  /** Instrument probabilities, [sel.length, K]. */
  probs: Float32Array;
}

export interface SongPrediction {
  n: number;
  E: number;
  K: number;
  /** [n, K] */
  probs: Float32Array;
  /** [n, E] unit vectors */
  emb: Float32Array;
  /** [n, D] note states (for the track head), or null */
  h: Float32Array | null;
  D: number;
  wins: WindowPrediction[];
  W: number;
}

export interface TrackHeadLayer {
  /** [out, in] row-major */
  w: Float64Array;
  b: Float64Array;
  out: number;
  inp: number;
}

export interface DecodeParams {
  tau: number;
  tau2: number;
  lam: number;
  min_notes: number;
  refine: number;
  alpha: number;
  ec: boolean;
  merge: boolean;
  absorb: number;
  absorb_frac: number;
}

// ─── small numeric helpers ───────────────────────────────────────────────────

function rowNormalize(m: Float64Array, rows: number, cols: number, eps = 1e-9): Float64Array {
  const out = new Float64Array(m.length);
  for (let i = 0; i < rows; i++) {
    let s = 0;
    for (let j = 0; j < cols; j++) s += m[i * cols + j] ** 2;
    const n = Math.max(Math.sqrt(s), eps);
    for (let j = 0; j < cols; j++) out[i * cols + j] = m[i * cols + j] / n;
  }
  return out;
}

function dot(a: Float64Array, ai: number, b: Float64Array, bi: number, cols: number): number {
  let s = 0;
  for (let j = 0; j < cols; j++) s += a[ai * cols + j] * b[bi * cols + j];
  return s;
}

/** erf with a Taylor series (|x| < 3.5) — accurate to ~1e-12, enough for the GELU of the track head. */
function erf(x: number): number {
  const ax = Math.abs(x);
  if (ax > 5.5) return Math.sign(x);
  let term = ax;
  let sum = ax;
  for (let n = 1; n < 120; n++) {
    term *= (-ax * ax) / n;
    const add = term / (2 * n + 1);
    sum += add;
    if (Math.abs(add) < 1e-16) break;
  }
  return (Math.sign(x) * 2 * sum) / Math.sqrt(Math.PI);
}

/** Min-cost assignment on an n x m matrix (rows <= cols after transposing). Returns [row, col] pairs. */
export function hungarian(cost: number[][]): [number, number][] {
  const n0 = cost.length;
  const m0 = n0 ? cost[0].length : 0;
  if (!n0 || !m0) return [];
  const transposed = n0 > m0;
  const n = transposed ? m0 : n0;
  const m = transposed ? n0 : m0;
  const a = (i: number, j: number) => (transposed ? cost[j - 1][i - 1] : cost[i - 1][j - 1]);
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1);
  const way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(m + 1).fill(Infinity);
    const used = new Uint8Array(m + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = a(i0, j) - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const out: [number, number][] = [];
  for (let j = 1; j <= m; j++) {
    if (p[j]) out.push(transposed ? [j - 1, p[j] - 1] : [p[j] - 1, j - 1]);
  }
  return out;
}

// ─── step 1: per-window clusters, chained across windows ─────────────────────

/** Average-linkage clusters of m notes cut at distance tau (like scipy linkage("average") + fcluster("distance")). */
export function clusterWindow(
  e: Float32Array,
  p: Float32Array,
  m: number,
  E: number,
  K: number,
  tau: number,
  lam: number,
): Int32Array {
  if (m === 1) return new Int32Array(1);
  const D = new Float64Array(m * m);
  const pn = new Float64Array(m * K);
  if (lam > 0) {
    for (let i = 0; i < m; i++) {
      let s = 0;
      for (let k = 0; k < K; k++) s += p[i * K + k] ** 2;
      const n = Math.max(Math.sqrt(s), 1e-9);
      for (let k = 0; k < K; k++) pn[i * K + k] = p[i * K + k] / n;
    }
  }
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      let d = 0;
      for (let c = 0; c < E; c++) d += e[i * E + c] * e[j * E + c];
      let dist = 1 - d;
      if (lam > 0) {
        let dp = 0;
        for (let k = 0; k < K; k++) dp += pn[i * K + k] * pn[j * K + k];
        dist += lam * (1 - dp);
      }
      dist = Math.max(0, dist);
      D[i * m + j] = dist;
      D[j * m + i] = dist;
    }
  }
  const size = new Float64Array(m).fill(1);
  const alive = new Uint8Array(m).fill(1);
  const parent = Int32Array.from({ length: m }, (_, i) => i);
  const nn = new Int32Array(m);
  const nnd = new Float64Array(m);
  const recompute = (i: number) => {
    let best = Infinity;
    let bj = -1;
    for (let j = 0; j < m; j++) {
      if (j === i || !alive[j]) continue;
      const d = D[i * m + j];
      if (d < best) {
        best = d;
        bj = j;
      }
    }
    nn[i] = bj;
    nnd[i] = best;
  };
  for (let i = 0; i < m; i++) recompute(i);
  for (;;) {
    let bi = -1;
    let bd = Infinity;
    for (let i = 0; i < m; i++) {
      if (alive[i] && nnd[i] < bd) {
        bd = nnd[i];
        bi = i;
      }
    }
    if (bi < 0 || bd > tau) break;
    const i = bi;
    const j = nn[i];
    const si = size[i];
    const sj = size[j];
    for (let k = 0; k < m; k++) {
      if (!alive[k] || k === i || k === j) continue;
      const d = (si * D[i * m + k] + sj * D[j * m + k]) / (si + sj);
      D[i * m + k] = d;
      D[k * m + i] = d;
    }
    size[i] = si + sj;
    alive[j] = 0;
    for (let k = 0; k < m; k++) if (parent[k] === j) parent[k] = i;
    recompute(i);
    for (let k = 0; k < m; k++) {
      if (!alive[k] || k === i) continue;
      if (nn[k] === i || nn[k] === j) recompute(k);
      else if (D[k * m + i] < nnd[k]) {
        nnd[k] = D[k * m + i];
        nn[k] = i;
      }
    }
  }
  const ids = new Map<number, number>();
  const lab = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const r = parent[i];
    if (!ids.has(r)) ids.set(r, ids.size);
    lab[i] = ids.get(r)!;
  }
  return lab;
}

/** Per-window clusters chained across windows by shared notes -> tracklet id per note (-1 = none). */
export function groupChain(P: SongPrediction, on: Float64Array, tau: number, lam: number): Int32Array {
  const n = on.length;
  const track = new Int32Array(n).fill(-1);
  const bestW = new Float64Array(n).fill(-1);
  const owner = new Int32Array(n).fill(-1);
  let nGlob = 0;
  const { E, K, W } = P;
  const wins = [...P.wins].sort((a, b) => a.t0 - b.t0);
  for (const { t0, sel, emb, probs } of wins) {
    const m = sel.length;
    if (m === 0) continue;
    const lab = clusterWindow(emb, probs, m, E, K, tau, lam);
    let nl = 0;
    for (const l of lab) nl = Math.max(nl, l + 1);
    const globOf = new Int32Array(nl).fill(-1);
    const prevIdx: number[] = [];
    for (let i = 0; i < m; i++) if (owner[sel[i]] >= 0) prevIdx.push(i);
    if (prevIdx.length) {
      const gids = [...new Set(prevIdx.map((i) => owner[sel[i]]))].sort((a, b) => a - b);
      const gpos = new Map(gids.map((g, i) => [g, i]));
      const ov: number[][] = Array.from({ length: nl }, () => new Array(gids.length).fill(0));
      for (const i of prevIdx) ov[lab[i]][gpos.get(owner[sel[i]])!] += 1;
      for (const [a, b] of hungarian(ov.map((r) => r.map((v) => -v)))) {
        if (ov[a][b] > 0) globOf[a] = gids[b];
      }
    }
    for (let l = 0; l < nl; l++) if (globOf[l] < 0) globOf[l] = nGlob++;
    for (let i = 0; i < m; i++) {
      const ni = sel[i];
      const g = globOf[lab[i]];
      owner[ni] = g;
      const w = Math.min(1, Math.max(0.05, 1 - Math.abs((on[ni] - t0) / W - 0.5) * 2));
      if (w > bestW[ni]) {
        track[ni] = g;
        bestW[ni] = w;
      }
    }
  }
  return track;
}

// ─── step 2: merge tracklets ─────────────────────────────────────────────────

/** Size-weighted average linkage of M groups over weighted spaces; returns a label per group. */
export function agglo(
  spaces: { means: Float64Array; cols: number; weight: number }[],
  size0: Float64Array,
  tau2: number,
  cap = 600,
): Int32Array {
  const sp = spaces.filter((s) => s.weight > 0).map((s) => ({ ...s, means: Float64Array.from(s.means) }));
  const size = Float64Array.from(size0);
  const M = size.length;
  const lab = Int32Array.from({ length: M }, (_, i) => i);
  if (M < 2) return lab;
  const D = new Float64Array(M * M);
  for (const s of sp) {
    for (let i = 0; i < M; i++) {
      for (let j = 0; j < M; j++) D[i * M + j] += s.weight * (1 - dot(s.means, i, s.means, j, s.cols));
    }
  }
  for (let i = 0; i < M; i++) D[i * M + i] = Infinity;
  const alive = new Uint8Array(M).fill(1);
  if (M > cap) {
    const order = Array.from({ length: M }, (_, i) => i).sort((a, b) => size[b] - size[a]);
    for (const s of order.slice(cap)) {
      for (let k = 0; k < M; k++) {
        D[s * M + k] = Infinity;
        D[k * M + s] = Infinity;
      }
    }
  }
  for (;;) {
    let bk = 0;
    let bd = Infinity;
    for (let k = 0; k < D.length; k++) {
      if (D[k] < bd) {
        bd = D[k];
        bk = k;
      }
    }
    if (!Number.isFinite(bd) || bd > tau2) break;
    const i = Math.floor(bk / M);
    const j = bk % M;
    const si = size[i];
    const sj = size[j];
    for (const s of sp) {
      for (let c = 0; c < s.cols; c++) s.means[i * s.cols + c] = (si * s.means[i * s.cols + c] + sj * s.means[j * s.cols + c]) / (si + sj);
    }
    size[i] = si + sj;
    alive[j] = 0;
    for (let k = 0; k < M; k++) if (lab[k] === j) lab[k] = i;
    for (let k = 0; k < M; k++) {
      D[j * M + k] = Infinity;
      D[k * M + j] = Infinity;
    }
    for (let k = 0; k < M; k++) {
      if (!alive[k] || k === i) {
        D[i * M + k] = Infinity;
        D[k * M + i] = Infinity;
        continue;
      }
      let d = 0;
      for (const s of sp) d += s.weight * (1 - dot(s.means, k, s.means, i, s.cols));
      D[i * M + k] = d;
      D[k * M + i] = d;
    }
  }
  return lab;
}

function groupTracklet(P: SongPrediction, on: Float64Array, tau1: number, tau2: number, lam: number): Int32Array {
  const tr = groupChain(P, on, tau1, lam);
  const idx: number[] = [];
  for (let i = 0; i < tr.length; i++) if (tr[i] >= 0) idx.push(i);
  if (!idx.length) return tr;
  const tids = [...new Set(idx.map((i) => tr[i]))].sort((a, b) => a - b);
  const M = tids.length;
  if (M === 1) return tr;
  const pos = new Map(tids.map((t, i) => [t, i]));
  const inv = idx.map((i) => pos.get(tr[i])!);
  const { E, K } = P;
  const size = new Float64Array(M);
  const me = new Float64Array(M * E);
  const pm = new Float64Array(M * K);
  idx.forEach((ni, q) => {
    const t = inv[q];
    size[t] += 1;
    for (let c = 0; c < E; c++) me[t * E + c] += P.emb[ni * E + c];
    let s = 0;
    for (let k = 0; k < K; k++) s += P.probs[ni * K + k] ** 2;
    const nrm = Math.max(Math.sqrt(s), 1e-9);
    for (let k = 0; k < K; k++) pm[t * K + k] += P.probs[ni * K + k] / nrm;
  });
  for (let t = 0; t < M; t++) {
    for (let c = 0; c < E; c++) me[t * E + c] /= size[t];
    for (let k = 0; k < K; k++) pm[t * K + k] /= size[t];
  }
  const lab = agglo(
    [
      { means: me, cols: E, weight: 1 },
      { means: pm, cols: K, weight: lam },
    ],
    size,
    tau2,
  );
  const out = new Int32Array(tr.length).fill(-1);
  idx.forEach((ni, q) => (out[ni] = lab[inv[q]]));
  return out;
}

// ─── steps 4-5 ───────────────────────────────────────────────────────────────

function trackStats(on: number[], off: number[], pitch: number[]): number[] {
  const n = pitch.length;
  const p = pitch.map((x) => x / 64 - 1);
  const mean = p.reduce((s, v) => s + v, 0) / n;
  const std = Math.sqrt(p.reduce((s, v) => s + (v - mean) ** 2, 0) / n);
  let poly = 0;
  if (n <= 3000) {
    // overlap count per note: notes that overlap another note by more than 30 ms
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => on[a] - on[b]);
    let overlapping = 0;
    for (let a = 0; a < n; a++) {
      let c = 0;
      for (let b = 0; b < n; b++) {
        if (Math.min(off[a], off[b]) > Math.max(on[a], on[b]) + 0.03) c++;
      }
      if (c > 1.5) overlapping++;
    }
    void order;
    poly = overlapping / n;
  }
  return [mean, std, Math.min(...p), Math.max(...p), Math.log1p(n) / 5, poly];
}

function absorbSmall(
  inv0: Int32Array,
  emb: Float64Array,
  E: number,
  frac: number,
  tauA: number,
): Int32Array {
  const inv = Int32Array.from(inv0);
  const n = inv.length;
  if (n === 0 || frac <= 0 || tauA <= 0) return inv;
  const e = rowNormalize(emb, n, E);
  for (;;) {
    const tids = [...new Set(inv)].sort((a, b) => a - b);
    const M = tids.length;
    if (M < 2) break;
    const pos = new Map(tids.map((t, i) => [t, i]));
    const lab = Array.from(inv, (t) => pos.get(t)!);
    const size = new Float64Array(M);
    const cen = new Float64Array(M * E);
    lab.forEach((t, i) => {
      size[t] += 1;
      for (let c = 0; c < E; c++) cen[t * E + c] += e[i * E + c];
    });
    for (let t = 0; t < M; t++) for (let c = 0; c < E; c++) cen[t * E + c] /= size[t];
    let done = true;
    const order = Array.from({ length: M }, (_, i) => i).sort((a, b) => size[a] - size[b] || a - b);
    for (const t of order) {
      const s = size[t] / n;
      if (s >= frac) break;
      const big: number[] = [];
      for (let b = 0; b < M; b++) if (size[b] > size[t]) big.push(b);
      if (!big.length) continue;
      const thr = tauA * (1 - s / frac);
      let hit = false;
      for (const b of big) {
        if (1 - dot(cen, b, cen, t, E) - thr < 0) hit = true;
      }
      if (hit) {
        const cu = rowNormalize(Float64Array.from(big.flatMap((b) => Array.from(cen.subarray(b * E, (b + 1) * E)))), big.length, E);
        for (let i = 0; i < n; i++) {
          if (lab[i] !== t) continue;
          let bestB = 0;
          let bestS = -Infinity;
          for (let q = 0; q < big.length; q++) {
            const sc = dot(e, i, cu, q, E);
            if (sc > bestS) {
              bestS = sc;
              bestB = q;
            }
          }
          inv[i] = tids[big[bestB]];
        }
        done = false;
        break;
      }
    }
    if (done) break;
  }
  return inv;
}

function trackLogits(
  ids: number[],
  P: SongPrediction,
  notes: { on: Float64Array; off: Float64Array; pitch: Float64Array },
  th: TrackHeadLayer[] | null,
  alpha: number,
): Float64Array {
  const { K, D } = P;
  const pn = new Float64Array(K);
  for (const i of ids) for (let k = 0; k < K; k++) pn[k] += P.probs[i * K + k];
  let total = 0;
  for (let k = 0; k < K; k++) total += pn[k];
  const ln = Float64Array.from(pn, (v) => Math.log(Math.max(v / total, 1e-9)));
  if (!th || alpha <= 0 || !P.h) return ln;
  const hmean = new Float64Array(D);
  for (const i of ids) for (let c = 0; c < D; c++) hmean[c] += P.h[i * D + c];
  for (let c = 0; c < D; c++) hmean[c] /= ids.length;
  const stats = trackStats(
    ids.map((i) => notes.on[i]),
    ids.map((i) => Math.max(notes.off[i], notes.on[i] + 0.02)),
    ids.map((i) => notes.pitch[i]),
  );
  let x = Float64Array.from([...hmean, ...stats]);
  th.forEach((layer, li) => {
    const y = new Float64Array(layer.out);
    for (let o = 0; o < layer.out; o++) {
      let s = layer.b[o];
      for (let c = 0; c < layer.inp; c++) s += layer.w[o * layer.inp + c] * x[c];
      y[o] = li < th.length - 1 ? 0.5 * s * (1 + erf(s / Math.SQRT2)) : s;
    }
    x = y;
  });
  let mx = -Infinity;
  for (const v of x) mx = Math.max(mx, v);
  let z = 0;
  for (const v of x) z += Math.exp(v - mx);
  const lse = Math.log(z);
  return Float64Array.from(x, (v, k) => alpha * (v - mx - lse) + (1 - alpha) * ln[k]);
}

export interface Group {
  instrument: number;
  /** Sorted note ids. */
  ids: number[];
}

export function decodeTracks(
  P: SongPrediction,
  notes: { on: Float64Array; off: Float64Array; pitch: Float64Array },
  th: TrackHeadLayer[] | null,
  prm: DecodeParams,
): Group[] {
  const { on } = notes;
  if (on.length === 0) return [];
  const { E, K } = P;
  const track = groupTracklet(P, on, prm.tau, prm.tau2, prm.lam);
  const idx: number[] = [];
  for (let i = 0; i < track.length; i++) if (track[i] >= 0) idx.push(i);
  if (!idx.length) return [];
  const tids = [...new Set(idx.map((i) => track[i]))].sort((a, b) => a - b);
  const T = tids.length;
  const tpos = new Map(tids.map((t, i) => [t, i]));
  let inv: Int32Array = Int32Array.from(idx.map((i) => tpos.get(track[i])!));
  const bincount = (arr: Int32Array, len: number) => {
    const c = new Float64Array(len);
    for (const v of arr) c[v] += 1;
    return c;
  };
  let size = bincount(inv, T);
  const mn = prm.min_notes;
  const emb = new Float64Array(idx.length * E);
  idx.forEach((ni, q) => {
    for (let c = 0; c < E; c++) emb[q * E + c] = P.emb[ni * E + c];
  });
  const probsIdx = new Float64Array(idx.length * K);
  idx.forEach((ni, q) => {
    for (let k = 0; k < K; k++) probsIdx[q * K + k] = P.probs[ni * K + k];
  });
  const pnIdx = rowNormalize(probsIdx, idx.length, K);

  for (let it = 0; it < prm.refine; it++) {
    const keepc: number[] = [];
    for (let t = 0; t < T; t++) if (size[t] >= mn) keepc.push(t);
    if (keepc.length < 2) break;
    const cen = new Float64Array(T * E);
    inv.forEach((t, q) => {
      for (let c = 0; c < E; c++) cen[t * E + c] += emb[q * E + c];
    });
    const cenK = rowNormalize(Float64Array.from(keepc.flatMap((t) => Array.from(cen.subarray(t * E, (t + 1) * E)))), keepc.length, E);
    let pmK: Float64Array | null = null;
    if (prm.lam > 0) {
      const pm = new Float64Array(T * K);
      inv.forEach((t, q) => {
        for (let k = 0; k < K; k++) pm[t * K + k] += probsIdx[q * K + k];
      });
      pmK = rowNormalize(Float64Array.from(keepc.flatMap((t) => Array.from(pm.subarray(t * K, (t + 1) * K)))), keepc.length, K);
    }
    const next = new Int32Array(inv.length);
    for (let q = 0; q < inv.length; q++) {
      let best = 0;
      let bs = -Infinity;
      for (let c = 0; c < keepc.length; c++) {
        let sc = dot(emb, q, cenK, c, E);
        if (pmK) sc += prm.lam * dot(pnIdx, q, pmK, c, K);
        if (sc > bs) {
          bs = sc;
          best = c;
        }
      }
      next[q] = keepc[best];
    }
    inv = next;
    size = bincount(inv, T);
  }

  const mass = new Float64Array(T * K);
  inv.forEach((t, q) => {
    for (let k = 0; k < K; k++) mass[t * K + k] += probsIdx[q * K + k];
  });
  let big: number[] = [];
  for (let t = 0; t < T; t++) if (size[t] >= mn) big.push(t);
  if (!big.length) {
    let bi = 0;
    for (let t = 1; t < T; t++) if (size[t] > size[bi]) bi = t;
    big = [bi];
  }
  const isBig = new Uint8Array(T);
  for (const b of big) isBig[b] = 1;
  const bigN = rowNormalize(Float64Array.from(big.flatMap((t) => Array.from(mass.subarray(t * K, (t + 1) * K)))), big.length, K);
  const srcV = rowNormalize(mass, T, K);
  for (let t = 0; t < T; t++) {
    if (!isBig[t] && size[t] > 0) {
      let best = 0;
      let bs = -Infinity;
      for (let c = 0; c < big.length; c++) {
        const sc = dot(bigN, c, srcV, t, K);
        if (sc > bs) {
          bs = sc;
          best = c;
        }
      }
      for (let q = 0; q < inv.length; q++) if (inv[q] === t) inv[q] = big[best];
    }
  }
  if (prm.absorb > 0 && prm.absorb_frac > 0) inv = absorbSmall(inv, emb, E, prm.absorb_frac, prm.absorb);

  const out = new Map<number, number[]>();
  const uniq = [...new Set(inv)].sort((a, b) => a - b);
  for (const t of uniq) {
    const ids: number[] = [];
    inv.forEach((v, q) => {
      if (v === t) ids.push(idx[q]);
    });
    const z = trackLogits(ids, P, notes, th, prm.alpha);
    let k = 0;
    if (prm.ec) {
      let mx = -Infinity;
      for (const v of z) mx = Math.max(mx, v);
      const q = Float64Array.from(z, (v) => Math.exp(v - mx));
      let s = 0;
      for (const v of q) s += v;
      let bs = -Infinity;
      for (let a = 0; a < K; a++) {
        let c = 0;
        for (let b = 0; b < K; b++) c += CREDIT[a][b] * (q[b] / s);
        if (c > bs) {
          bs = c;
          k = a;
        }
      }
    } else {
      for (let a = 1; a < K; a++) if (z[a] > z[k]) k = a;
    }
    if (prm.merge && out.has(k)) out.get(k)!.push(...ids);
    else out.set(prm.merge ? k : k * 100000 + t, ids);
  }
  return [...out.entries()].map(([k, ids]) => ({
    instrument: prm.merge ? k : Math.floor(k / 100000),
    ids: ids.sort((a, b) => a - b),
  }));
}
