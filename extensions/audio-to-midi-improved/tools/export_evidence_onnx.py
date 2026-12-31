#!/usr/bin/env python
"""Export the dettato evidence repairer (https://github.com/kobimusic/dettato, Apache-2.0) to ONNX.

Dev-time only: needs torch, onnx, onnxruntime and a clone of the dettato repository (--reference). The extension itself
only runs the resulting ONNX file.

The note-neighbourhood features (context_features: gaps and overlaps to neighbouring notes; grid_features: beat-grid phase)
are plain functions of the note list, so the extension computes them itself and feeds them in as `ctx` and `grid`. Everything
else (embeddings, rotary attention, heads) is in the graph, with a dynamic number of notes N.

    python export_evidence_onnx.py --reference /path/to/dettato --out evidence.onnx
"""
import argparse
import sys
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reference", type=Path, required=True, help="clone of github.com/kobimusic/dettato")
    ap.add_argument("--out", type=Path, default=Path("evidence.onnx"))
    ap.add_argument("--weights", type=Path, help="directory holding config.json + model.safetensors (default: from the Hub)")
    args = ap.parse_args()
    sys.path.insert(0, str(args.reference / "src"))

    from dettato.evidence.model import Repairer, fourier, context_features, grid_features
    import json
    from safetensors.torch import load_file

    if args.weights:
        cfg = json.loads((args.weights / "config.json").read_text())
        state = load_file(str(args.weights / "model.safetensors"))
    else:
        from dettato import hub

        cfg, state = hub.load_config("evidence"), hub.load_state("evidence")
    rep = Repairer(**cfg["model"])
    rep.load_state_dict(state)
    rep.eval()

    class Wrap(nn.Module):
        def __init__(self, r):
            super().__init__()
            self.r = r

        def forward(self, inst, pitch, vel, on, dur, ev, ctx, grid):
            e = self.r.emb
            drum = (inst == 128).long()
            x = e.inst(inst) + e.pitch(pitch + 128 * drum) + e.vel(vel // 8)
            ld = torch.log(dur.clamp(min=1e-4))
            c = [fourier(on, 12, 0.01, 32.0), fourier(ld, 12, 0.04, 40.0), fourier(on + dur, 12, 0.01, 32.0),
                 (ld[..., None] + 3) / 3, dur[..., None].clamp(max=8) / 2, ctx, grid]
            x = e.norm(x + e.cont(torch.cat(c, -1)) + e.evm(ev))
            h = self.r.bb(x, {"on": on, "pitch": pitch, "mask": None})
            return (self.r.keep(h).squeeze(-1), self.r.don(h), self.r.dur(h),
                    torch.stack([m(h) for m in self.r.ins], 2))

    wrap = Wrap(rep).eval()

    def sample(n, seed):
        g = np.random.default_rng(seed)
        on = np.sort(g.uniform(0, 8, n)).astype(np.float32)
        b = dict(inst=torch.zeros(1, n, dtype=torch.long),
                 pitch=torch.from_numpy(g.integers(21, 109, n))[None].long(),
                 vel=torch.from_numpy(g.integers(1, 128, n))[None].long(),
                 on=torch.from_numpy(on)[None],
                 dur=torch.from_numpy(g.uniform(0.02, 2.0, n).astype(np.float32))[None],
                 mask=torch.ones(1, n, dtype=torch.bool),
                 ev=torch.from_numpy(g.normal(0, 0.5, (1, n, 769)).astype(np.float32)))
        b["ctx"] = context_features(b)
        b["grid"] = grid_features(b)
        return b

    names = ["inst", "pitch", "vel", "on", "dur", "ev", "ctx", "grid"]
    b = sample(60, 0)
    ins = tuple(b[k] for k in names)
    torch.onnx.export(
        wrap, ins, str(args.out), input_names=names, output_names=["keep", "don", "dur_ratio", "ins"],
        dynamic_axes={k: {1: "n"} for k in names} | {"keep": {1: "n"}, "don": {1: "n"}, "dur_ratio": {1: "n"}, "ins": {1: "n"}},
        opset_version=17, dynamo=False)

    import onnxruntime as ort

    sess = ort.InferenceSession(str(args.out), providers=["CPUExecutionProvider"])
    worst = 0.0
    for n, seed in ((60, 1), (7, 2), (500, 3)):
        b = sample(n, seed)
        with torch.no_grad():
            ref = rep(b)
            want = (ref["keep"], ref["don"], ref["dur"], ref["ins"])
        got = sess.run(None, {k: b[k].numpy() for k in names})
        for w, g in zip(want, got):
            worst = max(worst, float(np.abs(w.numpy() - g).max()))
        print(f"n={n}: max abs diff so far {worst:.2e}")
    print(f"{args.out}: {args.out.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
