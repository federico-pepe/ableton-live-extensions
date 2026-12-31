import { describe, it, expect, vi } from "vitest";
import * as tf from "@tensorflow/tfjs";
import { withSession, withTensorScope } from "./release.js";

function fakeOrt() {
  const session = { release: vi.fn(async () => {}) };
  return { session, ort: { InferenceSession: { create: vi.fn(async () => session) } } };
}

describe("withSession", () => {
  it("releases the session after use and returns the result", async () => {
    const { ort, session } = fakeOrt();
    const out = await withSession(ort, "m.onnx", async (s) => {
      expect(s).toBe(session);
      expect(session.release).not.toHaveBeenCalled();
      return 42;
    });
    expect(out).toBe(42);
    expect(session.release).toHaveBeenCalledTimes(1);
  });

  it("releases the session when the run is cancelled", async () => {
    const { ort, session } = fakeOrt();
    const abort = new DOMException("Aborted", "AbortError");
    await expect(withSession(ort, "m.onnx", async () => Promise.reject(abort))).rejects.toBe(abort);
    expect(session.release).toHaveBeenCalledTimes(1);
  });

  it("keeps the result when releasing fails", async () => {
    const { ort, session } = fakeOrt();
    session.release.mockRejectedValueOnce(new Error("boom"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(withSession(ort, "m.onnx", async () => "ok")).resolves.toBe("ok");
    warn.mockRestore();
  });
});

describe("withTensorScope", () => {
  it("disposes tensors created across awaits, on success and on failure", async () => {
    await tf.setBackend("cpu");
    const before = tf.memory().numTensors;
    const make = async () => {
      tf.tensor([1, 2, 3]);
      await new Promise((r) => setTimeout(r, 1));
      tf.tensor([4]);
    };
    await withTensorScope(make);
    expect(tf.memory().numTensors).toBe(before);
    await expect(
      withTensorScope(async () => {
        await make();
        throw new Error("x");
      }),
    ).rejects.toThrow("x");
    expect(tf.memory().numTensors).toBe(before);
  });
});
