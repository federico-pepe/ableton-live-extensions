import { describe, it, expect } from "vitest";
import { agglo, clusterWindow, hungarian, groupChain, type SongPrediction } from "./groupDecode.js";
import { songWindows, assignSlots, retuneRatio } from "./groupFeatures.js";
import { INSTRUMENTS, K, CREDIT } from "./instruments.js";

describe("hungarian", () => {
  it("finds the minimum-cost assignment (square and rectangular)", () => {
    const pairs = hungarian([
      [4, 1, 3],
      [2, 0, 5],
      [3, 2, 2],
    ]);
    const cost = pairs.reduce((s, [r, c]) => s + [[4, 1, 3], [2, 0, 5], [3, 2, 2]][r][c], 0);
    expect(cost).toBe(5); // 1 + 2 + 2
    const rect = hungarian([
      [-3, 0],
      [0, -2],
      [-1, -1],
    ]); // 3 rows, 2 cols: best = -3 + -2
    expect(rect.reduce((s, [r, c]) => s + [[-3, 0], [0, -2], [-1, -1]][r][c], 0)).toBe(-5);
    expect(hungarian([])).toEqual([]);
  });
});

describe("clusterWindow", () => {
  it("splits notes into groups whose embeddings point in different directions", () => {
    const E = 2;
    const e = Float32Array.from([1, 0, 1, 0, 0.99, 0.14, 0, 1, 0.05, 1, 0, 1]);
    const p = new Float32Array(6 * K).fill(1 / K);
    const lab = clusterWindow(e, p, 6, E, K, 0.1, 0.5);
    expect(lab[0]).toBe(lab[1]);
    expect(lab[3]).toBe(lab[4]);
    expect(lab[0]).not.toBe(lab[3]);
  });
});

describe("agglo", () => {
  it("merges close groups and keeps distant ones apart", () => {
    const means = Float64Array.from([1, 0, 0.99, 0.14, 0, 1]);
    const lab = agglo([{ means, cols: 2, weight: 1 }], Float64Array.from([10, 10, 10]), 0.1);
    expect(lab[0]).toBe(lab[1]);
    expect(lab[2]).not.toBe(lab[0]);
  });
});

describe("groupChain", () => {
  it("carries a track id across overlapping windows through shared notes", () => {
    const E = 2;
    const mk = (sel: number[]): { t0: number; sel: number[]; emb: Float32Array; probs: Float32Array } => ({
      t0: 0,
      sel,
      emb: Float32Array.from(sel.flatMap((i) => (i < 3 ? [1, 0] : [0, 1]))),
      probs: new Float32Array(sel.length * K).fill(1 / K),
    });
    const w1 = mk([0, 1, 2, 3, 4, 5]);
    const w2 = { ...mk([2, 3, 4, 5, 6, 7]), t0: 12 };
    const P: SongPrediction = {
      n: 8, E, K, D: 0,
      probs: new Float32Array(8 * K).fill(1 / K),
      emb: new Float32Array(16),
      h: null,
      wins: [w1, w2],
      W: 24,
    };
    const on = Float64Array.from({ length: 8 }, (_, i) => i * 2);
    const tr = groupChain(P, on, 0.1, 0.5);
    expect(tr[0]).toBe(tr[2]);
    expect(tr[3]).toBe(tr[7]);
    expect(tr[0]).not.toBe(tr[3]);
  });
});

describe("songWindows", () => {
  it("covers every note with 24 s windows hopping 12 s", () => {
    const on = Float64Array.from({ length: 60 }, (_, i) => i * 1); // 0..59 s
    const w = songWindows(on, 24, 12, 768);
    expect(w[0].t0).toBe(0);
    expect(w[1].t0).toBe(12);
    const covered = new Set(w.flatMap((x) => x.sel));
    expect(covered.size).toBe(60);
  });
});

describe("assignSlots", () => {
  it("sorts by onset then pitch, takes the nearest same-pitch voice and enforces 20 ms", () => {
    const notes = Float64Array.from([1, 1.001, 62, 0.5, 0.9, 60]);
    const out = assignSlots(notes, [{ onset: 1.02, offset: 1.5, pitch: 62, slot: 1 }]);
    expect(Array.from(out)).toEqual([0.5, 0.9, 60, 0, 1, 1.02, 62, 1]);
  });
});

describe("retuneRatio", () => {
  it("leaves a recording that sits on A440 alone", () => {
    const n = 16000 * 2;
    const y = Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 16000));
    const r = retuneRatio(y);
    expect(r.shift).toBe(0);
    expect(r.r).toBe(1);
  });
  it("detects a recording sharp by 30 cents", () => {
    const f = 440 * 2 ** (30 / 1200);
    const y = Float32Array.from({ length: 16000 * 3 }, (_, i) => Math.sin((2 * Math.PI * f * i) / 16000));
    const r = retuneRatio(y);
    expect(r.delta).toBeGreaterThan(25);
    expect(r.delta).toBeLessThan(35);
    expect(r.shift).toBeLessThan(0);
  });
});

describe("instruments", () => {
  it("has 73 instruments and a credit matrix with 1 on the diagonal and 0.5 for shared families", () => {
    expect(K).toBe(73);
    expect(CREDIT[0][0]).toBe(1);
    const piano = INSTRUMENTS.indexOf("piano");
    const harp = INSTRUMENTS.indexOf("harp");
    const tuba = INSTRUMENTS.indexOf("tuba");
    expect(CREDIT[piano][harp]).toBe(0.5); // both "keys"
    expect(CREDIT[piano][tuba]).toBe(0);
  });
});
