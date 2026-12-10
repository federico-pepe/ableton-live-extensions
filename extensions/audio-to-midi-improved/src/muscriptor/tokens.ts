/**
 * MuScriptor token vocabulary and chunk decoder.
 *
 * Port of the reference implementation (muscriptor/tokenizer + muscriptor/events.py).
 * Vocabulary layout (1393 tokens): PAD, EOS, UNK, shift[0..1000], pitch[0..127],
 * velocity[0..1], tie, program[0..129], drum[0..127].
 */

export const FRAME_RATE = 100;
export const DRUM_PROGRAM = 128;
export const MIN_NOTE_DURATION_SEC = 0.01;

export type EventType =
  | "special"
  | "shift"
  | "pitch"
  | "velocity"
  | "tie"
  | "program"
  | "drum";

export interface VocabEvent {
  type: EventType;
  value: number;
}

export const PAD_ID = 0;
export const EOS_ID = 1;
export const VOCAB_SIZE = 1393;
/** The decoder is primed with this id (== vocabulary size). */
export const INITIAL_TOKEN_ID = VOCAB_SIZE;

export function buildVocab(maxShiftSteps = 1001): VocabEvent[] {
  const vocab: VocabEvent[] = [];
  for (let i = 0; i < 3; i++) vocab.push({ type: "special", value: i });
  const ranges: [EventType, number][] = [
    ["shift", maxShiftSteps],
    ["pitch", 128],
    ["velocity", 2],
    ["tie", 1],
    ["program", 130],
    ["drum", 128],
  ];
  for (const [type, count] of ranges) {
    for (let v = 0; v < count; v++) vocab.push({ type, value: v });
  }
  return vocab;
}

export const VOCAB = buildVocab();

const TOKEN_INDEX = new Map<string, number>();
VOCAB.forEach((e, i) => TOKEN_INDEX.set(`${e.type}:${e.value}`, i));

export function tokenId(type: EventType, value: number): number {
  const id = TOKEN_INDEX.get(`${type}:${value}`);
  if (id === undefined) throw new Error(`No token for ${type}:${value}`);
  return id;
}

/** Token ids declaring `keys` ((program, pitch) pairs) as sustained, ending in `tie`. */
export function tieSectionTokenIds(keys: [number, number][]): number[] {
  const sorted = [...keys].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const tokens: number[] = [];
  let programState: number | null = null;
  for (const [program, pitch] of sorted) {
    if (program !== programState) {
      tokens.push(tokenId("program", program));
      programState = program;
    }
    tokens.push(tokenId("pitch", pitch));
  }
  tokens.push(tokenId("tie", 0));
  return tokens;
}

/** Representative (first) GM program of each MT3_FULL_PLUS group, and its name. */
export const PROGRAM_NAMES: Record<number, string> = {
  0: "Acoustic Piano",
  2: "Electric Piano",
  8: "Chromatic Percussion",
  16: "Organ",
  24: "Acoustic Guitar",
  26: "Clean Electric Guitar",
  29: "Distorted Electric Guitar",
  32: "Acoustic Bass",
  33: "Electric Bass",
  40: "Violin",
  41: "Viola",
  42: "Cello",
  43: "Contrabass",
  46: "Orchestral Harp",
  47: "Timpani",
  48: "String Ensemble",
  50: "Synth Strings",
  52: "Voice",
  55: "Orchestra Hit",
  56: "Trumpet",
  57: "Trombone",
  58: "Tuba",
  60: "French Horn",
  61: "Brass Section",
  64: "Soprano/Alto Sax",
  66: "Tenor Sax",
  67: "Baritone Sax",
  68: "Oboe",
  69: "English Horn",
  70: "Bassoon",
  71: "Clarinet",
  72: "Flute",
  80: "Synth Lead",
  88: "Synth Pad",
  100: "Synth Effects",
  101: "Synth Effects",
};

export function instrumentName(program: number): string {
  if (program === DRUM_PROGRAM) return "Drums";
  return PROGRAM_NAMES[program] ?? `Program ${program}`;
}

export interface TranscribedNote {
  /** Instrument label, e.g. "Acoustic Piano" or "Drums". */
  instrument: string;
  isDrum: boolean;
  pitch: number;
  startSeconds: number;
  endSeconds: number;
  /** MIDI velocity 1..127 when the model provides one. */
  velocity?: number;
}

export interface ChunkBoundary {
  seekTime: number;
  nextSeekTime: number | null;
}

type Action =
  | { kind: "start"; program: number; pitch: number; time: number }
  | { kind: "end"; program: number; pitch: number; time: number }
  | { kind: "drum"; pitch: number; time: number };

const keyOf = (program: number, pitch: number) => `${program}:${pitch}`;

/**
 * State machine for the model's token stream. Feed it chunk boundaries and token
 * ids in order; it returns the note actions each input implies.
 */
export class OpenNoteTracker {
  private open = new Map<string, { program: number; pitch: number; time: number }>();
  private seekTime = 0;
  private nextSeekTime: number | null = null;
  private startTick = 0;
  private tickState = 0;
  private program: number | null = null;
  private velocity: number | null = null;
  private inPrologue = true;
  private skipRest = false;
  private tieSet = new Set<string>();
  private chunkStarted = false;

  constructor(private readonly frameRate = FRAME_RATE) {}

  startChunk(b: ChunkBoundary): Action[] {
    let actions: Action[] = [];
    if (this.chunkStarted && this.inPrologue) actions = this.endAll(this.seekTime);
    this.seekTime = b.seekTime;
    this.nextSeekTime = b.nextSeekTime;
    this.startTick = Math.round(b.seekTime * this.frameRate);
    this.tickState = this.startTick;
    this.program = null;
    this.velocity = null;
    this.inPrologue = true;
    this.skipRest = false;
    this.tieSet = new Set();
    this.chunkStarted = true;
    return actions;
  }

  feed(token: number): Action[] {
    const ev = VOCAB[token];
    if (!ev) return [];

    if (this.inPrologue) {
      if (ev.type === "tie") {
        this.inPrologue = false;
        this.velocity = null;
        const ended: Action[] = [];
        for (const [k, v] of [...this.open]) {
          if (!this.tieSet.has(k)) {
            this.open.delete(k);
            ended.push({ kind: "end", program: v.program, pitch: v.pitch, time: this.seekTime });
          }
        }
        return ended;
      }
      if (ev.type === "shift") {
        this.inPrologue = false;
        this.skipRest = true;
        return this.endAll(this.seekTime);
      }
      if (ev.type === "program") this.program = ev.value;
      else if (ev.type === "pitch" && this.program !== null) {
        this.tieSet.add(keyOf(this.program, ev.value));
      }
      return [];
    }

    if (this.skipRest) return [];

    switch (ev.type) {
      case "shift":
        if (ev.value > 0) this.tickState = this.startTick + ev.value;
        return [];
      case "program":
        this.program = ev.value;
        return [];
      case "velocity":
        this.velocity = ev.value;
        return [];
      case "drum": {
        const time = this.tickState / this.frameRate;
        if (this.nextSeekTime === null || time < this.nextSeekTime) {
          return [{ kind: "drum", pitch: ev.value, time }];
        }
        return [];
      }
      case "pitch": {
        if (this.program === null || this.velocity === null) return [];
        const time = this.tickState / this.frameRate;
        if (this.nextSeekTime !== null && time >= this.nextSeekTime) return [];
        const k = keyOf(this.program, ev.value);
        const actions: Action[] = [];
        if (this.open.has(k)) {
          this.open.delete(k);
          actions.push({ kind: "end", program: this.program, pitch: ev.value, time });
        }
        if (this.velocity > 0) {
          this.open.set(k, { program: this.program, pitch: ev.value, time });
          actions.push({ kind: "start", program: this.program, pitch: ev.value, time });
        }
        return actions;
      }
      default:
        return [];
    }
  }

  finish(): Action[] {
    if (this.chunkStarted && this.inPrologue) return this.endAll(this.seekTime);
    const actions: Action[] = [...this.open.values()].map((v) => ({
      kind: "end" as const,
      program: v.program,
      pitch: v.pitch,
      time: v.time + MIN_NOTE_DURATION_SEC,
    }));
    this.open.clear();
    return actions;
  }

  /** Sorted (program, pitch) pairs currently held open. */
  openKeys(): [number, number][] {
    return [...this.open.values()]
      .map((v) => [v.program, v.pitch] as [number, number])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }

  private endAll(time: number): Action[] {
    const actions: Action[] = [...this.open.values()].map((v) => ({
      kind: "end" as const,
      program: v.program,
      pitch: v.pitch,
      time,
    }));
    this.open.clear();
    return actions;
  }
}

/** Collects tracker actions into finished notes. */
export class NoteCollector {
  readonly notes: TranscribedNote[] = [];
  private openStarts = new Map<string, TranscribedNote>();

  apply(actions: Action[]): void {
    for (const a of actions) {
      if (a.kind === "start") {
        const note: TranscribedNote = {
          instrument: instrumentName(a.program),
          isDrum: false,
          pitch: a.pitch,
          startSeconds: a.time,
          endSeconds: a.time + MIN_NOTE_DURATION_SEC,
        };
        this.openStarts.set(keyOf(a.program, a.pitch), note);
        this.notes.push(note);
      } else if (a.kind === "end") {
        const k = keyOf(a.program, a.pitch);
        const note = this.openStarts.get(k);
        if (note) {
          note.endSeconds = Math.max(a.time, note.startSeconds + MIN_NOTE_DURATION_SEC);
          this.openStarts.delete(k);
        }
      } else {
        this.notes.push({
          instrument: "Drums",
          isDrum: true,
          pitch: a.pitch,
          startSeconds: a.time,
          endSeconds: a.time + MIN_NOTE_DURATION_SEC,
        });
      }
    }
  }
}

/**
 * The reference's note cleanup (trim_overlapping_notes): on one instrument and pitch, a note ends where the next one starts,
 * and a note left with no length is dropped. Drum hits are left alone. Returns notes sorted by (start, pitch).
 */
export function trimOverlappingNotes(notes: TranscribedNote[]): TranscribedNote[] {
  const byKey = new Map<string, TranscribedNote[]>();
  for (const n of notes) {
    const k = `${n.instrument}:${n.pitch}`;
    const list = byKey.get(k);
    if (list) list.push(n);
    else byKey.set(k, [n]);
  }
  const out: TranscribedNote[] = [];
  for (const list of byKey.values()) {
    if (list[0].isDrum) {
      out.push(...list);
      continue;
    }
    list.sort((a, b) => a.startSeconds - b.startSeconds);
    for (let i = 1; i < list.length; i++) {
      if (list[i - 1].endSeconds > list[i].startSeconds) list[i - 1].endSeconds = list[i].startSeconds;
    }
    for (const n of list) if (n.startSeconds < n.endSeconds) out.push(n);
  }
  return out.sort((a, b) => a.startSeconds - b.startSeconds || a.pitch - b.pitch);
}
