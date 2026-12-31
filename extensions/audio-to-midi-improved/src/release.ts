/** Frees model memory as soon as a run ends, whether it finished, failed or was cancelled. */

import * as tf from "@tensorflow/tfjs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/**
 * Creates an ONNX Runtime session, passes it to `fn` and always releases it.
 * A session holds gigabytes of native memory that V8 does not see, so without an explicit release()
 * the garbage collector has no reason to run and the memory stays allocated until Live quits.
 */
export async function withSession<T>(ort: Any, modelPath: string, fn: (session: Any) => Promise<T>): Promise<T> {
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
  });
  try {
    return await fn(session);
  } finally {
    try {
      await session.release();
    } catch (err) {
      console.warn("[Audio to MIDI] Could not release a model session:", err);
    }
  }
}

/**
 * Disposes every TensorFlow.js tensor created while `fn` runs (tf.tidy does not accept async functions).
 * Basic Pitch never disposes its own tensors. Do not run two scopes at the same time.
 */
export async function withTensorScope<T>(fn: () => Promise<T>): Promise<T> {
  const engine = tf.engine();
  engine.startScope();
  try {
    return await fn();
  } finally {
    engine.endScope();
  }
}
