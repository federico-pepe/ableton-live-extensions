import { describe, it, expect } from "vitest";
import {
  HEADS,
  MapAverager,
  N_KEYS,
  PITCH_LO,
  WIN_FRAMES,
  WIN_SAMPLES,
  decodeVoice,
  layout,
  notesFromMaps,
  pyRound,
  windowAudio,
} from "./transcriber.js";

describe("pyRound", () => {
  it("rounds halves to even like Python", () => {
    expect([0.5, 1.5, 2.5, 3.5, -0.5, 2.4, 2.6].map(pyRound)).toEqual([0, 2, 2, 4, -0, 2, 3]);
  });
});

describe("layout", () => {
  it("covers the recording with 8 s windows hopping 2 s (hop 0.25)", () => {
    const lay = layout(16000 * 10, 0.25);
    expect(lay.frames).toBe(500);
    expect(lay.pad).toBe(64000);
    expect(lay.gPad).toBe(200);
    expect(lay.starts.slice(0, 3)).toEqual([0, 32000, 64000]);
    expect(lay.starts[lay.starts.length - 1]).toBeLessThan(16000 * 10 + 64000);
  });
});

describe("windowAudio", () => {
  it("places the audio after the pad and zero-fills outside", () => {
    const audio = Float32Array.from({ length: 1000 }, (_, i) => i + 1);
    const lay = layout(audio.length, 0.25);
    const buf = new Float32Array(WIN_SAMPLES);
    windowAudio(audio, lay, 0, buf);
    expect(buf[0]).toBe(0);
    expect(buf[lay.pad - 1]).toBe(0);
    expect(buf[lay.pad]).toBe(1);
    expect(buf[lay.pad + 999]).toBe(1000);
    expect(buf[lay.pad + 1000]).toBe(0);
  });
});

describe("MapAverager", () => {
  it("averages a constant map back to the same constant", () => {
    const lay = layout(16000 * 12, 0.25);
    const avg = new MapAverager(lay);
    const win = new Float32Array(HEADS.length * WIN_FRAMES * N_KEYS).fill(0.5);
    for (const s0 of lay.starts) avg.add(s0, win);
    const maps = avg.finish();
    for (const t of [0, 100, lay.frames - 1]) expect(maps.onset[t * N_KEYS + 10]).toBeCloseTo(0.5, 5);
  });
});

describe("decodeVoice", () => {
  const T = 100;
  const zeros = () => new Float32Array(T * N_KEYS);
  const opts = { onTh: 0.25, offTh: 0.3, frTh: 0.4, frLowFrames: 2, onNms: 3 };

  it("turns an onset peak, sustained frames and an offset peak into one note", () => {
    const on = zeros();
    const fr = zeros();
    const off = zeros();
    const l = 60 - PITCH_LO;
    on[10 * N_KEYS + l] = 0.9;
    for (let t = 10; t < 30; t++) fr[t * N_KEYS + l] = 0.8;
    off[30 * N_KEYS + l] = 0.7;
    const notes = decodeVoice(on, fr, off, T, opts);
    expect(notes).toHaveLength(1);
    const [onS, offS, pitch] = notes[0];
    expect(pitch).toBe(60);
    expect(onS).toBeCloseTo(10 * 0.02, 3);
    expect(offS).toBeCloseTo(30 * 0.02, 3);
  });

  it("ends a note when the frame probability stays low if there is no offset peak", () => {
    const on = zeros();
    const fr = zeros();
    const l = 70 - PITCH_LO;
    on[5 * N_KEYS + l] = 0.8;
    for (let t = 5; t < 15; t++) fr[t * N_KEYS + l] = 0.9;
    const notes = decodeVoice(on, fr, zeros(), T, opts);
    expect(notes).toHaveLength(1);
    expect(notes[0][1]).toBeCloseTo((15 - 0.5) * 0.02, 3);
  });

  it("drops weaker onset peaks within the NMS window", () => {
    const on = zeros();
    const l = 50 - PITCH_LO;
    on[10 * N_KEYS + l] = 0.9;
    on[12 * N_KEYS + l] = 0.5;
    const notes = decodeVoice(on, zeros(), zeros(), T, opts);
    expect(notes).toHaveLength(1);
  });
});

describe("notesFromMaps", () => {
  it("reports the second voice with slot 2 and the onset probability as confidence", () => {
    const T = 60;
    const maps = Object.fromEntries(HEADS.map((h) => [h, new Float32Array(T * N_KEYS)])) as Record<
      (typeof HEADS)[number],
      Float32Array
    >;
    const l = 64 - PITCH_LO;
    maps.onset2[8 * N_KEYS + l] = 0.6;
    for (let t = 8; t < 20; t++) maps.frame2[t * N_KEYS + l] = 0.7;
    const notes = notesFromMaps(maps, T);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ pitch: 64, slot: 2 });
    expect(notes[0].conf).toBeCloseTo(0.6, 5);
  });
});
