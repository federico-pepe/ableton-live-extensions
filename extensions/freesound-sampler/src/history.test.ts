import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MAX_HISTORY, loadHistory, normalizeHistory, saveHistory } from "./history.js";

test("keeps only the 15 newest searches, in order", () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ query: `q${i}` }));
  assert.equal(MAX_HISTORY, 15);
  assert.deepEqual(normalizeHistory(many), many.slice(0, 15));
});

test("a repeat is the same text with the same filters", () => {
  assert.deepEqual(
    normalizeHistory([
      { query: " Kick ", key: "C major", bpmMin: "" },
      { query: "kick", key: "C major" },
      { query: "kick", key: "D minor" },
      { query: "kick" },
    ]),
    [{ query: "Kick", key: "C major" }, { query: "kick", key: "D minor" }, { query: "kick" }],
  );
});

test("drops junk and unknown fields (the API key), and reads plain strings", () => {
  assert.deepEqual(
    normalizeHistory(["pad", "", 3, null, {}, { query: "hat", apiKey: "secret", timbre: { warmth: "high", depth: "" } }]),
    [{ query: "pad" }, { query: "hat", timbre: { warmth: "high" } }],
  );
  assert.deepEqual(normalizeHistory({ a: 1 }), []);
});

test("round-trips through storage, and an empty list clears it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fs-history-"));
  try {
    assert.deepEqual(await loadHistory(dir), []);
    const list = [{ query: "vinyl", license: "Attribution" }, { query: "pad" }];
    await saveHistory(dir, list);
    assert.deepEqual(await loadHistory(dir), list);
    await saveHistory(dir, []);
    assert.deepEqual(await loadHistory(dir), []);
  } finally {
    await fs.rm(dir, { recursive: true });
  }
});
