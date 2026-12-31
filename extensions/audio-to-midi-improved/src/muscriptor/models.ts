/**
 * Download + verification of the MuScriptor ONNX models (small / medium, INT8),
 * converted with tools/export_muscriptor_onnx.py and hosted at
 * https://huggingface.co/fpp-ableton/muscriptor-onnx.
 * Weights are CC BY-NC 4.0 (non-commercial) and are fetched on first use instead of
 * being redistributed inside the extension package.
 */

import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import * as https from "https";
import { URL } from "url"; // not a global in the Extension Host vm context
import type { IncomingMessage } from "http";

/** "small" / "medium" are MuScriptor sizes; "dettato" is the dettato transcriber + drums, "dettato-groups" the extra files of its instrument grouper (Apache-2.0). */
export type MuscriptorVariant = "small" | "medium" | "dettato" | "dettato-groups";

export interface ModelFile {
  /** Local file name (flat inside the variant's folder). */
  name: string;
  /** Path inside the HF repo. */
  remote: string;
  bytes: number;
  sha256: string;
}

interface VariantSpec {
  label: string;
  dir: string;
  repo: string;
  /** Pinned revision: files are verified against the checksums below. */
  revision: string;
  files: ModelFile[];
}

const REPO = "fpp-ableton/muscriptor-onnx";
const REVISION = "bedfc1d1bdca5fa55219ba68f04a5bca296c2a37";

export const VARIANTS: Record<MuscriptorVariant, VariantSpec> = {
  small: {
    label: "MuScriptor Small",
    dir: path.join("muscriptor-onnx", "small"),
    repo: REPO,
    revision: REVISION,
    files: [
      {
        name: "cond.onnx",
        remote: "small/cond.onnx",
        bytes: 23_565_559,
        sha256: "566d51d0460bb521af32891f75a7a052e4c21d2b3ee2540b851873de3b4fcd3b",
      },
      {
        name: "lm-int8.onnx",
        remote: "small/lm-int8.onnx",
        bytes: 108_492_863,
        sha256: "a81e10580de32d45f88fc280c36107e507c89164aee6d1e87b7e74d43e880926",
      },
    ],
  },
  medium: {
    label: "MuScriptor Medium",
    dir: path.join("muscriptor-onnx", "medium"),
    repo: REPO,
    revision: REVISION,
    files: [
      {
        name: "cond.onnx",
        remote: "medium/cond.onnx",
        bytes: 25_121_019,
        sha256: "27a26d8339ab971558f2402d303a1c9533a310678d34834f9aefe13fb6484c3f",
      },
      {
        name: "lm-int8.onnx",
        remote: "medium/lm-int8.onnx",
        bytes: 315_231_060,
        sha256: "514409bb224d02850b8ce4f14336c58a8c6dc38470417ec7fb29c80951c1c104",
      },
    ],
  },
  dettato: {
    label: "Dettato",
    dir: path.join("dettato-onnx", "transcriber"),
    repo: "fpp-ableton/dettato-onnx",
    revision: "6a368357af3a07e0f61d138b89d774e025464f54",
    files: [
      // files[0] / files[1] are read as cond / lm by modelPaths: the transcriber (with internal-state outputs) and the drum model
      {
        name: "transcriber-taps.onnx",
        remote: "transcriber-taps.onnx",
        bytes: 81_872_415,
        sha256: "e15f791010bec6c420508cbd5db2c14ff6282a1dcf0c54db9d909bff6292c73c",
      },
      {
        name: "drums.onnx",
        remote: "drums.onnx",
        bytes: 47_610_914,
        sha256: "3bb7679ab3993c4093d3076c682b14ffff0814fd1c66c57f5aec5214762e8e06",
      },
      // the evidence repairer (tools/export_evidence_onnx.py)
      {
        name: "evidence.onnx",
        remote: "evidence.onnx",
        bytes: 19_960_297,
        sha256: "a57abdf549e0eaac0ccc1b1d3673c2713ae0987fe3ae0a4bfa529fa99b4ec6e9",
      },
    ],
  },
  "dettato-groups": {
    label: "Dettato instruments",
    dir: path.join("dettato-onnx", "groups"),
    repo: "fpp-ableton/dettato-onnx",
    revision: "6a368357af3a07e0f61d138b89d774e025464f54",
    files: [
      // files[0] is read as cond by modelPaths: the grouper network; then its head weights
      {
        name: "grouper.onnx",
        remote: "grouper.onnx",
        bytes: 32_133_736,
        sha256: "fc14704c2d874d0ce88b065f416d3ce1bafcdaffbecd79997d981a03db5a6e8f",
      },
      {
        name: "grouper-head.json",
        remote: "grouper-head.json",
        bytes: 795_828,
        sha256: "89d783a59489856770544181af8ba4dbbbd6cf4c903c19c9a7c973d25c9e66f1",
      },
    ],
  },
};

/** Model folders written by v1.1.0/v1.2.0 (community conversions); removed once the new files are in place. */
const LEGACY_DIRS = ["muscriptor-small", "muscriptor-medium"];

export function totalBytes(variant: MuscriptorVariant): number {
  return VARIANTS[variant].files.reduce((n, f) => n + f.bytes, 0);
}

export function modelDir(storageDirectory: string, variant: MuscriptorVariant): string {
  return path.join(storageDirectory, VARIANTS[variant].dir);
}

/** Path of one named file of a variant. */
export function modelFilePath(storageDirectory: string, variant: MuscriptorVariant, name: string): string {
  return path.join(modelDir(storageDirectory, variant), name);
}

/** Conditioner and decoder graph paths. */
export function modelPaths(
  storageDirectory: string,
  variant: MuscriptorVariant,
): { cond: string; lm: string } {
  const dir = modelDir(storageDirectory, variant);
  const files = VARIANTS[variant].files;
  // Single-graph models (dettato) have no second file: lm falls back to the first.
  return { cond: path.join(dir, files[0].name), lm: path.join(dir, (files[1] ?? files[0]).name) };
}

/** True when every file exists with the expected size (full hash is checked at download). */
export function modelsInstalled(storageDirectory: string, variant: MuscriptorVariant): boolean {
  const dir = modelDir(storageDirectory, variant);
  return VARIANTS[variant].files.every((f) => {
    try {
      return fs.statSync(path.join(dir, f.name)).size === f.bytes;
    } catch {
      return false;
    }
  });
}

/**
 * GET `url` following redirects, using node:https (fetch/web streams rely on
 * dynamic imports that are unavailable inside the Extension Host's vm context).
 */
function httpGet(url: string, signal?: AbortSignal, redirects = 8): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "User-Agent": "audio-to-midi-extension" } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error("Too many redirects."));
        resolve(httpGet(new URL(res.headers.location, url).toString(), signal, redirects - 1));
        return;
      }
      if (status !== 200) {
        res.resume();
        return reject(new Error(`Download failed (HTTP ${status}).`));
      }
      resolve(res);
    });
    req.on("error", reject);
    signal?.addEventListener("abort", () => req.destroy(signal.reason ?? new Error("Aborted")), { once: true });
  });
}

/**
 * Download any missing model files. `onProgress` gets (bytesDone, bytesTotal)
 * across all files. Files are verified by SHA-256 before being moved into place.
 */
export async function ensureModels(
  storageDirectory: string,
  variant: MuscriptorVariant,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const spec = VARIANTS[variant];
  const total = totalBytes(variant);
  const dir = modelDir(storageDirectory, variant);
  fs.mkdirSync(dir, { recursive: true });

  let done = 0;
  for (const file of spec.files) {
    const dest = path.join(dir, file.name);
    let present = false;
    try {
      present = fs.statSync(dest).size === file.bytes;
    } catch {
      /* missing */
    }
    if (present) {
      done += file.bytes;
      onProgress(done, total);
      continue;
    }

    const url = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${file.remote}`;
    const res = await httpGet(url, signal);

    const part = dest + ".part";
    const out = fs.createWriteStream(part);
    out.on("error", () => {}); // failures surface through the write loop; avoid an unhandled event
    res.on("error", () => {});
    const hash = createHash("sha256");
    const base = done;
    let received = 0;
    try {
      for await (const chunk of res as AsyncIterable<Buffer>) {
        signal?.throwIfAborted();
        hash.update(chunk);
        received += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        onProgress(base + received, total);
      }
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      out.destroy();
      fs.rmSync(part, { force: true });
      throw err;
    }

    if (received !== file.bytes || hash.digest("hex") !== file.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error(`Downloaded ${file.name} failed its integrity check. Try again.`);
    }
    fs.renameSync(part, dest);
    done += file.bytes;
  }

  for (const legacy of LEGACY_DIRS) {
    try {
      fs.rmSync(path.join(storageDirectory, legacy), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
