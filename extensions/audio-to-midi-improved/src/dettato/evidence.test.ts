import { describe, it, expect } from "vitest";
import { applyEdits, boxArgmax, contextFeatures, gridFeatures, roundF16, type Edits, type RepairInput } from "./evidence.js";

describe("roundF16", () => {
  it("rounds to the nearest half-precision value", () => {
    expect(roundF16(1)).toBe(1);
    expect(roundF16(1 + 2 ** -11)).toBe(1); // tie goes to even
    expect(roundF16(1 + 3 * 2 ** -11)).toBe(1 + 2 ** -9);
    expect(roundF16(0.1)).toBeCloseTo(0.0999755859375, 12);
    expect(roundF16(-3.14159)).toBeCloseTo(-3.140625, 12);
    expect(roundF16(0)).toBe(0);
  });
});

describe("boxArgmax", () => {
  it("finds the centre of the heaviest window, first on ties", () => {
    const p = Float32Array.from([0, 0.1, 0.5, 0.1, 0, 0, 0.2, 0.2, 0.2, 0]);
    expect(boxArgmax(p, 0, p.length, 1)).toBe(2);
    expect(boxArgmax(Float32Array.from([1, 1, 1]), 0, 3, 0)).toBe(0);
  });
  it("pads with zeros at the edges", () => {
    const p = Float32Array.from([0.3, 0.3, 0, 0, 0, 0.5]);
    expect(boxArgmax(p, 0, p.length, 1)).toBe(0); // 0.6 at the left edge beats 0.5
  });
});

describe("contextFeatures", () => {
  it("measures gaps to neighbours on the same key", () => {
    const on = Float32Array.from([0, 1, 1.5]);
    const dur = Float32Array.from([0.5, 1, 0.2]);
    const f = contextFeatures(on, dur, Int32Array.from([60, 60, 62]));
    const slog = (x: number) => Math.sign(x) * Math.log1p(Math.abs(x) * 20);
    // note 1: previous same-key note starts 1 s earlier and ended 0.5 s before it; there is no next one
    expect(f[8]).toBeCloseTo(slog(1), 5);
    expect(f[9]).toBeCloseTo(slog(0.5), 5);
    expect(f[10]).toBeCloseTo(slog(10), 5);
    expect(f[11]).toBeCloseTo(slog(-10), 5);
    // note 0: next same-key note starts 1 s later; the note ends 0.5 s before it, so the overlap is -0.5
    expect(f[2]).toBeCloseTo(slog(1), 5);
    expect(f[3]).toBeCloseTo(slog(-0.5), 5);
    // chord size counts the note itself
    expect(f[4]).toBeCloseTo(Math.log1p(1), 5);
  });
});

describe("gridFeatures", () => {
  it("is finite and locks onto a regular pulse", () => {
    const on = Float32Array.from({ length: 16 }, (_, i) => i * 0.5);
    const g = gridFeatures(on);
    expect(g.length).toBe(16 * 28);
    expect(Array.from(g).every(Number.isFinite)).toBe(true);
    // the strongest period is a multiple of 0.5 s (or close): every note sits at the same phase, so sin/cos repeat
    expect(g[0]).toBeCloseTo(g[28 * 2], 3);
  });
  it("handles no notes", () => {
    expect(gridFeatures(new Float32Array(0)).length).toBe(0);
  });
});

describe("applyEdits", () => {
  const inp = (pitches: number[], ons: number[]): RepairInput => {
    const n = pitches.length;
    return {
      n,
      on: Float64Array.from(ons),
      off: Float64Array.from(ons.map((o) => o + 0.5)),
      pitch: Int32Array.from(pitches),
      vel: Int32Array.from(pitches.map(() => 80)),
      slot: new Uint8Array(n).fill(1),
      lane: Int32Array.from(pitches.map((p) => p - 21)),
      A: new Int32Array(n),
      B: new Int32Array(n),
    };
  };
  const edits = (pk: number[], onR: number[], offR: number[], ins: Edits["ins"] = []): Edits => ({
    pk: Float64Array.from(pk),
    onR: Float64Array.from(onR),
    offR: Float64Array.from(offR),
    ins,
  });

  it("drops notes below the keep threshold and moves the rest", () => {
    const i = inp([60, 62, 64], [0, 1, 2]);
    const out = applyEdits(i, edits([0.9, 0.2, 0.5], [0.05, 1, 2.1], [0.6, 1.5, 2.7]));
    expect(out.map((n) => n.pitch)).toEqual([60, 64]);
    expect(out[0].onset).toBe(0.05);
    expect(out[1].offset).toBe(2.7);
  });
  it("passes notes of unprocessed windows through unchanged", () => {
    const i = inp([60], [3]);
    const out = applyEdits(i, edits([NaN], [NaN], [NaN]));
    expect(out).toHaveLength(1);
    expect(out[0].onset).toBe(3);
  });
  it("adds insertions at or above 0.6 but never next to a kept note of the same pitch", () => {
    const i = inp([60], [0]);
    const out = applyEdits(
      i,
      edits([0.9], [0], [0.5], [
        { on: 0.01, off: 0.4, pitch: 60, score: 0.9 }, // within 30 ms of the kept note: dropped
        { on: 2, off: 2.5, pitch: 67, score: 0.7 },
        { on: 3, off: 3.5, pitch: 69, score: 0.5 }, // below the threshold
      ]),
    );
    expect(out.map((n) => [n.pitch, n.inserted])).toEqual([
      [60, false],
      [67, true],
    ]);
  });
  it("keeps the higher-scored of two close insertions", () => {
    const i = inp([], []);
    const out = applyEdits(i, edits([], [], [], [
      { on: 1, off: 1.5, pitch: 70, score: 0.7 },
      { on: 1.02, off: 1.5, pitch: 70, score: 0.9 },
    ]));
    expect(out).toHaveLength(1);
    expect(out[0].score).toBeCloseTo(0.9, 5);
  });
});
