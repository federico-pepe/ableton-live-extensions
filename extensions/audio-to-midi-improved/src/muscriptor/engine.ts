/**
 * MuScriptor inference (small / medium) over ONNX Runtime.
 *
 * Audio is split into 5 s chunks at 16 kHz and decoded greedily, one chunk at a time.
 * Each chunk after the first is primed with a tie prologue built from the notes
 * still sounding at the previous chunk's end ("prelude forcing").
 */

import * as path from "path";
import { createRequire } from "module";
import { withSession } from "../release.js";
import {
  EOS_ID,
  NoteCollector,
  trimOverlappingNotes,
  OpenNoteTracker,
  VOCAB_SIZE,
  tieSectionTokenIds,
  type TranscribedNote,
} from "./tokens.js";

export const SAMPLE_RATE = 16000;
export const SEGMENT_SECONDS = 5;
const SEGMENT_SAMPLES = SEGMENT_SECONDS * SAMPLE_RATE;
const MAX_GEN_LEN = 2000;
const HEAD_DIM = 64;

export type Variant = "small" | "medium";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ort = any;

let ortModule: Ort | undefined;

/**
 * Typed-array constructors from the realm onnxruntime-node runs in. The Extension
 * Host evaluates the bundle in its own vm context, so `new Float32Array()` here is
 * not `instanceof` the Float32Array ORT checks against. ort/realm.cjs (written by
 * build.ts) is loaded through the same require as ORT and exports that realm's ones.
 */
let realm: {
  Float32Array: Float32ArrayConstructor;
  Int32Array: Int32ArrayConstructor;
  BigInt64Array: BigInt64ArrayConstructor;
} = {
  Float32Array,
  Int32Array,
  BigInt64Array,
};

/**
 * Load onnxruntime-node. In a packaged extension it is staged next to the bundle
 * under `ort/` (see build.ts); in development it comes from node_modules.
 */
export async function loadOrt(): Promise<Ort> {
  if (ortModule) return ortModule;
  const staged = path.join(__dirname, "..", "ort", "onnxruntime-node");
  const req = createRequire(path.join(__dirname, "extension.js"));
  try {
    ortModule = req(staged);
    realm = req(path.join(__dirname, "..", "ort", "realm.cjs"));
  } catch {
    ortModule = req("onnxruntime-node");
  }
  return ortModule;
}

/** Typed-array constructors from onnxruntime's realm (call after loadOrt()). */
export function getRealm() {
  return realm;
}

export interface TranscribeOptions {
  variant: Variant;
  condModelPath: string;
  lmModelPath: string;
  signal?: AbortSignal;
  /** Called after each chunk with a 0..1 fraction. */
  onProgress?: (fraction: number) => void;
}

/** One decoder session driving a single 5 s chunk: encode audio, then step tokens. */
interface ChunkRunner {
  /** Token that primes the decoder. */
  readonly initialToken: number;
  begin(chunk: Float32Array): Promise<void>;
  /** Feed tokens, return logits for the last position. */
  step(tokens: number[]): Promise<Float32Array>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Session = any;

/** Architecture per size (see tools/export_muscriptor_onnx.py). */
const ARCH: Record<Variant, { layers: number; heads: number; dim: number; card: number }> = {
  small: { layers: 14, heads: 12, dim: 768, card: 1393 },
  medium: { layers: 24, heads: 16, dim: 1024, card: 1395 },
};

/**
 * Both sizes share one graph interface:
 *   cond: audio[1,80000] + instrument[1,K] + dataset[1,1] -> prefix[1,P,dim]
 *   lm:   tokens + prefix + past_k/past_v[L,1,T,H,64] -> logits[1,card] + present_k/present_v
 * The log-mel front end lives inside `cond`. Instrument and dataset ids are raw
 * group ids; -1 means unconditional.
 */
class OnnxRunner implements ChunkRunner {
  readonly initialToken: number;
  private prefix: Ort;
  private first = true;
  private pastK: Ort;
  private pastV: Ort;
  constructor(
    private ort: Ort,
    private cond: Session,
    private lm: Session,
    private arch: (typeof ARCH)[Variant],
  ) {
    this.initialToken = arch.card;
  }

  private emptyCache() {
    return new this.ort.Tensor("float32", new realm.Float32Array(0), [this.arch.layers, 1, 0, this.arch.heads, HEAD_DIM]);
  }

  async begin(chunk: Float32Array) {
    const ort = this.ort;
    const audio = new realm.Float32Array(SEGMENT_SAMPLES);
    audio.set(chunk);
    const out = await this.cond.run({
      audio: new ort.Tensor("float32", audio, [1, SEGMENT_SAMPLES]),
      instrument: new ort.Tensor("int64", realm.BigInt64Array.from([-1n]), [1, 1]),
      dataset: new ort.Tensor("int64", realm.BigInt64Array.from([-1n]), [1, 1]),
    });
    this.prefix = out.prefix;
    this.first = true;
    this.pastK = this.emptyCache();
    this.pastV = this.emptyCache();
  }

  async step(tokens: number[]) {
    const ort = this.ort;
    const out = await this.lm.run({
      tokens: new ort.Tensor("int64", realm.BigInt64Array.from(tokens.map(BigInt)), [1, tokens.length]),
      prefix: this.first ? this.prefix : new ort.Tensor("float32", new realm.Float32Array(0), [1, 0, this.arch.dim]),
      past_k: this.pastK,
      past_v: this.pastV,
    });
    this.first = false;
    this.pastK = out.present_k;
    this.pastV = out.present_v;
    return out.logits.data as Float32Array;
  }
}

export async function transcribe(
  samples: Float32Array,
  opts: TranscribeOptions,
): Promise<TranscribedNote[]> {
  const ort = await loadOrt();
  return withSession(ort, opts.condModelPath, (cond) =>
    withSession(ort, opts.lmModelPath, (lm) =>
      decodeChunks(new OnnxRunner(ort, cond, lm, ARCH[opts.variant]), samples, opts),
    ),
  );
}

async function decodeChunks(
  runner: ChunkRunner,
  samples: Float32Array,
  opts: TranscribeOptions,
): Promise<TranscribedNote[]> {
  const numChunks = Math.max(1, Math.ceil(samples.length / SEGMENT_SAMPLES));
  const tracker = new OpenNoteTracker();
  const collector = new NoteCollector();

  for (let c = 0; c < numChunks; c++) {
    opts.signal?.throwIfAborted();

    await runner.begin(samples.subarray(c * SEGMENT_SAMPLES, (c + 1) * SEGMENT_SAMPLES));

    collector.apply(
      tracker.startChunk({
        seekTime: c * SEGMENT_SECONDS,
        nextSeekTime: c + 1 < numChunks ? (c + 1) * SEGMENT_SECONDS : null,
      }),
    );

    // Forced prompt: tie section for notes carried over from the previous chunk.
    const prompt = c > 0 ? tieSectionTokenIds(tracker.openKeys()) : [];
    for (const t of prompt) collector.apply(tracker.feed(t));

    let input = [runner.initialToken, ...prompt];
    for (let step = 0; step < MAX_GEN_LEN - prompt.length; step++) {
      opts.signal?.throwIfAborted();
      const logits = await runner.step(input);

      let best = 0;
      let bestVal = -Infinity;
      const n = Math.min(VOCAB_SIZE, logits.length);
      for (let i = 0; i < n; i++) {
        if (logits[i] > bestVal) {
          bestVal = logits[i];
          best = i;
        }
      }
      if (best === EOS_ID) break;
      collector.apply(tracker.feed(best));
      input = [best];
    }

    opts.onProgress?.((c + 1) / numChunks);
  }

  collector.apply(tracker.finish());
  return trimOverlappingNotes(collector.notes);
}
