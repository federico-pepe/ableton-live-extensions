/**
 * dettato drum stage glue: resampling for the model inputs and decoding of the drum probability maps.
 * Port of dettato/drums/{features,infer}.py (https://github.com/kobimusic/dettato, Apache-2.0).
 * The network and its three log-spectrogram front ends run in ONNX (see tools/export_dettato_onnx.py).
 */

export const DRUM_SR = 44100;
/** Sources recorded below this rate are not transcribed (the model reads the 7.8-20 kHz band). */
export const MIN_SOURCE_RATE = 40000;
export const FPS = 50;
export const HIT_LENGTH_S = 0.1;
/** Drum keys of the drum logits (GM numbering 27..87). */
export const KEYS = Array.from({ length: 61 }, (_, i) => 27 + i);
export const TIMPANI_KEYS = Array.from({ length: 13 }, (_, i) => 41 + i);
export const TH = { kit: 0.5, orchestralDrum: 0.5, timpani: 0.5, router: 0.5 };

// ─── resampling ──────────────────────────────────────────────────────────────

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

/**
 * Band-limited resampling with a Kaiser-windowed sinc (cutoff just below the lower Nyquist). Used to feed the
 * drum model, which reads close to 8 kHz in its 16 kHz branch.
 */
export function resampleSinc(x: Float32Array, from: number, to: number, zeroCrossings = 24, beta = 8.6): Float32Array {
  if (from === to) return x;
  const ratio = from / to;
  const outLen = Math.floor(x.length / ratio);
  const out = new Float32Array(outLen);
  const cutoff = Math.min(1, to / from) * 0.97; // fraction of the input Nyquist
  const half = Math.ceil((zeroCrossings / cutoff) * Math.max(1, ratio > 1 ? 1 : 1));
  const norm = besselI0(beta);
  for (let i = 0; i < outLen; i++) {
    const center = i * ratio;
    const lo = Math.max(0, Math.ceil(center - half));
    const hi = Math.min(x.length - 1, Math.floor(center + half));
    let acc = 0;
    for (let j = lo; j <= hi; j++) {
      const d = j - center;
      const arg = d * cutoff;
      const sinc = arg === 0 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg);
      const r = d / half;
      const win = Math.abs(r) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / norm;
      acc += x[j] * sinc * win;
    }
    out[i] = acc * cutoff;
  }
  return out;
}

/** Feature frames the graph keeps: min(len16 // 160, frames of the 1411-point STFT at hop 441). */
export function featureFrames(n44: number, n16: number): number {
  return Math.min(Math.floor(n16 / 160), Math.floor((n44 - 1) / 441) + 1);
}

// ─── decoding ────────────────────────────────────────────────────────────────

/** (T, L) onset probabilities -> [frame, lane] of local maxima >= th, at least `gap` frames apart per lane. */
export function peaks(prob: Float32Array, T: number, L: number, th: number, gap = 3): [number, number][] {
  const last = new Int32Array(L).fill(-10);
  const out: [number, number][] = [];
  for (let t = 0; t < T; t++) {
    for (let l = 0; l < L; l++) {
      const v = prob[t * L + l];
      if (v < th) continue;
      const left = prob[(t > 0 ? t - 1 : 0) * L + l];
      const right = prob[(t + 1 < T ? t + 1 : T - 1) * L + l];
      if (v >= left && v >= right && t - last[l] > gap - 1) {
        out.push([t, l]);
        last[l] = t;
      }
    }
  }
  return out;
}

export interface DrumMaps {
  router: number;
  frames: number;
  kit: Float32Array; // [T, 61]
  kitVel: Float32Array;
  drum: Float32Array;
  timpani: Float32Array; // [T, 13]
  vel: Float32Array;
}

export interface DrumHit {
  onset: number;
  offset: number;
  /** GM drum key. */
  pitch: number;
  /** MIDI velocity 1..127. */
  velocity: number;
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
const toVelocity = (v: number) => Math.max(1, Math.min(127, Math.round(round3(Math.min(1, Math.max(0.05, v))) * 127)));

export function decodeDrums(P: DrumMaps): { hits: DrumHit[]; model: "drum-kit" | "orchestral" } {
  const K = KEYS.length;
  const T = P.frames;
  const mk = (frame: number, key: number, vel: number): DrumHit => ({
    onset: Math.round((frame / FPS) * 1e4) / 1e4,
    offset: Math.round((frame / FPS + HIT_LENGTH_S) * 1e4) / 1e4,
    pitch: key,
    velocity: toVelocity(vel),
  });

  if (P.router < TH.router) {
    const hits = peaks(P.kit, T, K, TH.kit).map(([f, l]) => mk(f, KEYS[l], P.kitVel[f * K + l]));
    return { hits, model: "drum-kit" };
  }
  const items: { on: number; key: number; vel: number }[] = [];
  const seen = new Map<number, number[]>();
  for (const [f, l] of peaks(P.drum, T, K, TH.orchestralDrum)) {
    const on = f / FPS;
    items.push({ on, key: KEYS[l], vel: P.vel[f * K + l] });
    seen.set(KEYS[l], [...(seen.get(KEYS[l]) ?? []), on]);
  }
  const NT = TIMPANI_KEYS.length;
  for (const [f, l] of peaks(P.timpani, T, NT, TH.timpani)) {
    const on = f / FPS;
    const key = TIMPANI_KEYS[l];
    if ((seen.get(key) ?? []).some((q) => Math.abs(on - q) <= 0.04)) continue;
    items.push({ on, key, vel: Math.min(1, Math.max(0.3, P.timpani[f * NT + l])) });
  }
  items.sort((a, b) => a.on - b.on); // stable
  return { hits: items.map((i) => mk(Math.round(i.on * FPS), i.key, i.vel)), model: "orchestral" };
}
