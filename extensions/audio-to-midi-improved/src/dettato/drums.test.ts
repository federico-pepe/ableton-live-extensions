import { describe, it, expect } from "vitest";
import { KEYS, decodeDrums, featureFrames, peaks, resampleSinc, type DrumMaps } from "./drums.js";

describe("featureFrames", () => {
  it("is limited by the 16 kHz frame count or the 1411-point STFT at 44.1 kHz", () => {
    expect(featureFrames(44100 * 10, 16000 * 10)).toBe(1000);
    expect(featureFrames(44100, 16000)).toBe(100);
  });
});

describe("resampleSinc", () => {
  it("keeps a low tone and removes one above the new Nyquist", () => {
    const n = 44100;
    const tone = (f: number) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * f * i) / 44100));
    const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
    const keep = resampleSinc(tone(1000), 44100, 16000);
    const drop = resampleSinc(tone(12000), 44100, 16000);
    expect(keep.length).toBe(16000);
    expect(rms(keep.subarray(500, 15500))).toBeCloseTo(Math.SQRT1_2, 1);
    expect(rms(drop.subarray(500, 15500))).toBeLessThan(0.01);
  });
});

describe("peaks", () => {
  it("finds local maxima above the threshold and enforces the gap per lane", () => {
    const T = 20;
    const L = 3;
    const p = new Float32Array(T * L);
    p[5 * L + 1] = 0.9;
    p[6 * L + 1] = 0.8; // within gap of the previous peak and not a maximum
    p[8 * L + 1] = 0.7; // far enough from frame 5 (gap 3)
    p[5 * L + 2] = 0.4; // below threshold
    expect(peaks(p, T, L, 0.5)).toEqual([[5, 1], [8, 1]]);
  });
});

describe("decodeDrums", () => {
  const T = 50;
  const K = KEYS.length;
  const empty = (): DrumMaps => ({
    router: 0,
    frames: T,
    kit: new Float32Array(T * K),
    kitVel: new Float32Array(T * K).fill(0.5),
    drum: new Float32Array(T * K),
    timpani: new Float32Array(T * 13),
    vel: new Float32Array(T * K).fill(0.5),
  });

  it("uses the drum-kit model below the router threshold and maps lanes to GM keys", () => {
    const m = empty();
    m.kit[10 * K + (36 - 27)] = 0.9; // kick
    m.kitVel[10 * K + (36 - 27)] = 1;
    const { hits, model } = decodeDrums(m);
    expect(model).toBe("drum-kit");
    expect(hits).toEqual([{ onset: 0.2, offset: 0.3, pitch: 36, velocity: 127 }]);
  });

  it("uses the orchestral model above the threshold and drops a timpani hit that repeats a drum key", () => {
    const m = empty();
    m.router = 0.9;
    m.drum[5 * K + (45 - 27)] = 0.8;
    m.timpani[6 * 13 + (45 - 41)] = 0.9; // same key within 40 ms -> dropped
    m.timpani[20 * 13 + (43 - 41)] = 0.9; // kept
    const { hits, model } = decodeDrums(m);
    expect(model).toBe("orchestral");
    expect(hits.map((h) => [h.onset, h.pitch])).toEqual([[0.1, 45], [0.4, 43]]);
  });
});
