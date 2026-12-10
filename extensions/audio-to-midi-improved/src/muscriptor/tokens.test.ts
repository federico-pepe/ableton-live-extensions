import { describe, it, expect } from "vitest";
import {
  NoteCollector,
  OpenNoteTracker,
  VOCAB,
  VOCAB_SIZE,
  tieSectionTokenIds,
  tokenId,
  trimOverlappingNotes,
} from "./tokens.js";

const run = (tokens: number[], chunks: { seekTime: number; nextSeekTime: number | null }[]) => {
  const tracker = new OpenNoteTracker();
  const c = new NoteCollector();
  // tokens: numbers, or -1 as a chunk boundary marker consuming the next entry of `chunks`
  let ci = 0;
  for (const t of tokens) {
    if (t === -1) c.apply(tracker.startChunk(chunks[ci++]));
    else c.apply(tracker.feed(t));
  }
  c.apply(tracker.finish());
  return c.notes;
};

describe("vocabulary", () => {
  it("has the 1393-token layout", () => {
    expect(VOCAB.length).toBe(VOCAB_SIZE);
    expect(tokenId("shift", 0)).toBe(3);
    expect(tokenId("pitch", 0)).toBe(1004);
    expect(tokenId("tie", 0)).toBe(1134);
    expect(tokenId("program", 0)).toBe(1135);
    expect(tokenId("drum", 127)).toBe(1392);
  });
});

describe("tieSectionTokenIds", () => {
  it("groups pitches under one program token and ends with tie", () => {
    const ids = tieSectionTokenIds([
      [33, 40],
      [0, 64],
      [0, 60],
    ]);
    expect(ids).toEqual([
      tokenId("program", 0),
      tokenId("pitch", 60),
      tokenId("pitch", 64),
      tokenId("program", 33),
      tokenId("pitch", 40),
      tokenId("tie", 0),
    ]);
  });
});

describe("OpenNoteTracker", () => {
  const chunk = [{ seekTime: 0, nextSeekTime: null }];

  it("decodes a note with onset and offset", () => {
    const notes = run(
      [
        -1,
        tokenId("tie", 0),
        tokenId("shift", 50),
        tokenId("program", 0),
        tokenId("velocity", 1),
        tokenId("pitch", 60),
        tokenId("shift", 150),
        tokenId("velocity", 0),
        tokenId("pitch", 60),
      ],
      chunk,
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ pitch: 60, startSeconds: 0.5, endSeconds: 1.5, instrument: "Acoustic Piano" });
  });

  it("emits drum hits with minimal duration", () => {
    const notes = run([-1, tokenId("tie", 0), tokenId("shift", 100), tokenId("drum", 36)], chunk);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ isDrum: true, pitch: 36, startSeconds: 1 });
  });

  it("closes a note at the chunk boundary when the tie section omits it", () => {
    const notes = run(
      [
        -1,
        tokenId("tie", 0),
        tokenId("shift", 400),
        tokenId("program", 0),
        tokenId("velocity", 1),
        tokenId("pitch", 60),
        -1,
        tokenId("tie", 0), // empty tie: note 60 is not sustained
      ],
      [
        { seekTime: 0, nextSeekTime: 5 },
        { seekTime: 5, nextSeekTime: null },
      ],
    );
    expect(notes).toHaveLength(1);
    expect(notes[0].endSeconds).toBe(5);
  });

  it("keeps a note sustained across chunks when the tie section declares it", () => {
    const tracker = new OpenNoteTracker();
    const c = new NoteCollector();
    c.apply(tracker.startChunk({ seekTime: 0, nextSeekTime: 5 }));
    for (const t of [
      tokenId("tie", 0),
      tokenId("shift", 400),
      tokenId("program", 0),
      tokenId("velocity", 1),
      tokenId("pitch", 60),
    ]) {
      c.apply(tracker.feed(t));
    }
    c.apply(tracker.startChunk({ seekTime: 5, nextSeekTime: null }));
    expect(tracker.openKeys()).toEqual([[0, 60]]);
    for (const t of tieSectionTokenIds(tracker.openKeys())) c.apply(tracker.feed(t));
    for (const t of [tokenId("shift", 100), tokenId("velocity", 0), tokenId("program", 0), tokenId("pitch", 60)]) {
      c.apply(tracker.feed(t));
    }
    c.apply(tracker.finish());
    expect(c.notes).toHaveLength(1);
    expect(c.notes[0]).toMatchObject({ startSeconds: 4, endSeconds: 6 });
  });
});

describe("trimOverlappingNotes", () => {
  const note = (pitch: number, a: number, b: number, instrument = "Piano", isDrum = false) => ({
    instrument,
    isDrum,
    pitch,
    startSeconds: a,
    endSeconds: b,
  });
  it("ends a note where the next one on the same key starts", () => {
    const out = trimOverlappingNotes([note(60, 0, 2), note(60, 1, 3), note(62, 0.5, 1)]);
    expect(out.map((n) => [n.pitch, n.startSeconds, n.endSeconds])).toEqual([
      [60, 0, 1],
      [62, 0.5, 1],
      [60, 1, 3],
    ]);
  });
  it("drops a note with no length left and keeps other instruments and drums", () => {
    const out = trimOverlappingNotes([
      note(60, 1, 2),
      note(60, 1, 3),
      note(60, 1, 3, "Violin"),
      note(36, 0, 0.1, "Drums", true),
      note(36, 0, 0.1, "Drums", true),
    ]);
    expect(out.filter((n) => n.instrument === "Piano")).toHaveLength(1);
    expect(out.filter((n) => n.instrument === "Violin")).toHaveLength(1);
    expect(out.filter((n) => n.isDrum)).toHaveLength(2);
  });
});
