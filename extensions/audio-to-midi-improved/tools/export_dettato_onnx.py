#!/usr/bin/env python3
"""Export the dettato models (https://github.com/kobimusic/dettato, Apache-2.0) to ONNX.

Dev-time tool only; nothing here ships inside the extension.

  transcriber  audio f32[1,128000] (8 s @ 16 kHz) -> maps f32[1,6,400,88] (sigmoid probabilities:
               onset, frame, offset, onset2, frame2, offset2; 20 ms frames, lane i = MIDI pitch 21+i)
               and, in the "-taps" variant, also hidden f32[1,368,400,88] and stem f32[1,368,400,96] (the internal
               states the evidence repairer and the grouper read).
               The harmonic log-frequency front end runs inside the graph (STFT as a DFT convolution).

  drums        audio44 f32[1,N] (raw 44.1 kHz mono) + audio16 f32[1,M] (the same audio resampled to 16 kHz)
               + frames i64[] (feature frames to keep) -> router f32[], kit f32[1,T/2,61], kit_vel f32[1,T/2,61],
               drum f32[1,T/2,61], timpani f32[1,T/2,13], vel f32[1,T/2,61]  (all probabilities, 50 fps)
               The three log-spectrogram front ends (and the -18 dBFS level normalisation) run inside the graph.

  grouper      audio f32[1,408000] (a 24 s window with 0.5 s before / 1 s after, 16 kHz) + notes f32[1,768,12]
               + mask f32[1,768] + feat f32[1,768,3,368] -> inst f32[1,768,73] (logits), emb f32[1,768,32] (unit vectors),
               h f32[1,768,176]. The grouper's own front end (HCQT + PCEN, harmonic demixing, rasters) is inside the graph.

Usage (venv with torch, onnx, onnxruntime, scipy, soxr, and `pip install --no-deps -e <dettato clone>`):
  DETTATO_WEIGHTS=/path/to/weights python export_dettato_onnx.py transcriber --out out/dettato
where /path/to/weights/kobimusic/dettato/{config.json,model.safetensors} are the Hugging Face files.
"""

from __future__ import annotations

import argparse
import math
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

WIN_SAMPLES = 128_000  # 8 s at 16 kHz
HEADS = ("onset", "frame", "offset", "onset2", "frame2", "offset2")


def _dft_kernel(n_fft: int, window: torch.Tensor) -> torch.Tensor:
    """Conv1d weights [2*(n_fft//2+1), 1, n_fft]: real parts then imaginary parts of the windowed DFT."""
    n = torch.arange(n_fft, dtype=torch.float64)
    k = torch.arange(n_fft // 2 + 1, dtype=torch.float64)
    ang = 2 * math.pi * k[:, None] * n[None, :] / n_fft
    w = window.double()
    return torch.cat([w * torch.cos(ang), -w * torch.sin(ang)], 0).float().unsqueeze(1)


def patch_frontend(model) -> None:
    """Replace torch.stft in the HCQT front end by an ONNX-friendly zero-padded DFT convolution."""
    from dettato.transcriber.frontend import HOP

    front = model.front
    kernels = {front.n_fft: _dft_kernel(front.n_fft, front.win)}
    for i, nf in enumerate(front.extra):
        kernels[nf] = _dft_kernel(nf, getattr(front, f"win_x{i}"))

    def _pow(audio, n_fft, win):
        x = F.pad(audio.unsqueeze(1), (n_fft // 2, n_fft // 2))  # center=True, pad_mode="constant"
        spec = F.conv1d(x, kernels[n_fft].to(x.device), stride=HOP)
        half = n_fft // 2 + 1
        return spec[:, :half] ** 2 + spec[:, half:] ** 2

    front._pow = _pow


class TranscriberGraph(nn.Module):
    def __init__(self, model, with_taps: bool):
        super().__init__()
        self.model = model
        self.with_hidden = with_taps

    def forward(self, audio):
        taps: dict = {}
        res = self.model(audio, taps)
        maps = torch.stack([torch.sigmoid(res[k]) for k in HEADS], 1)  # [B, 6, T, 88]
        if self.with_hidden:
            return maps, taps["hidden"], taps["stem"]
        return (maps,)


def load_transcriber():
    from dettato import hub
    from dettato.transcriber.model import LaneNet

    cfg = hub.load_config("transcriber")
    cfg["model"]["gru_bf16"] = False
    model = LaneNet(**cfg["model"])
    model.load_state_dict(hub.load_state("transcriber"))
    model.eval()
    return model, cfg


def export_transcriber(out: Path, opset: int) -> None:
    out.mkdir(parents=True, exist_ok=True)
    model, _ = load_transcriber()
    patch_frontend(model)
    audio = torch.randn(1, WIN_SAMPLES) * 0.1
    for name, hidden in (("transcriber", False), ("transcriber-taps", True)):
        g = TranscriberGraph(model, hidden).eval()
        names = ["maps"] + (["hidden", "stem"] if hidden else [])
        torch.onnx.export(
            g, (audio,), str(out / f"{name}.onnx"), opset_version=opset, dynamo=False,
            input_names=["audio"], output_names=names,
        )
        print("exported", out / f"{name}.onnx")


# ─── drums ────────────────────────────────────────────────────────────────────


def _trim_kernel(n_fft: int, fb: np.ndarray):
    """DFT conv kernel restricted to the FFT bins the filterbank actually reads, plus the matching filterbank."""
    used = np.nonzero((fb > 0).any(0))[0]
    lo, hi = int(used.min()), int(used.max()) + 1
    win = torch.hann_window(n_fft)
    n = torch.arange(n_fft, dtype=torch.float64)
    k = torch.arange(lo, hi, dtype=torch.float64)
    ang = 2 * math.pi * k[:, None] * n[None, :] / n_fft
    w = win.double()
    kern = torch.cat([w * torch.cos(ang), -w * torch.sin(ang)], 0).float().unsqueeze(1)
    return kern, torch.from_numpy(fb[:, lo:hi].copy())


class DrumFront(nn.Module):
    """Mono audio -> (T, 280) log features [lo | hi | cq], same maths as dettato.drums.features."""

    def __init__(self):
        super().__init__()
        import importlib

        F_ = importlib.import_module("dettato.drums.features")  # (the package re-exports a function of that name)

        self.floor = F_.FLOOR
        specs = {
            "lo": (512, 160, F_.mel_filterbank(16000, 512, F_.N_LO, 20.0, 7800.0)),
            "hi": (1411, 441, F_.mel_filterbank(F_.SR, 1411, F_.N_HI, 7800.0, 20000.0)),
            "cq": (F_.CQ_NFFT, 160, F_.logfreq_filterbank()),
        }
        self.cfg = {}
        for name, (n_fft, hop, fb) in specs.items():
            kern, fbt = _trim_kernel(n_fft, fb)
            self.register_buffer(f"k_{name}", kern)
            self.register_buffer(f"fb_{name}", fbt)
            self.cfg[name] = (n_fft, hop, fbt.shape[1])

    def _spec(self, x, name):
        n_fft, hop, nb = self.cfg[name]
        z = F.pad(x.unsqueeze(1), (n_fft // 2, n_fft // 2))
        s = F.conv1d(z, getattr(self, f"k_{name}"), stride=hop)  # [1, 2*nb, frames]
        p = s[:, :nb] ** 2 + s[:, nb:] ** 2
        return torch.log(torch.matmul(getattr(self, f"fb_{name}"), p) + self.floor)[0].T  # [frames, bands]

    def forward(self, audio44, audio16, frames):
        rms = torch.sqrt(torch.mean(audio44.double() ** 2)) + 1e-9
        gain = (10 ** (-18 / 20) / rms).float()
        a44, a16 = audio44 * gain, audio16 * gain
        lo, hi, cq = self._spec(a16, "lo"), self._spec(a44, "hi"), self._spec(a16, "cq")
        return torch.cat([lo[:frames], hi[:frames], cq[:frames]], 1)[None]


class DrumsGraph(nn.Module):
    def __init__(self, kit, experts):
        super().__init__()
        self.front = DrumFront()
        self.kit = kit
        self.experts = nn.ModuleList(experts)

    def forward(self, audio44, audio16, frames):
        x = self.front(audio44, audio16, frames)
        t2 = x.shape[1] // 2 * 2
        x = x[:, :t2]
        zk, vk = self.kit(x[..., :160], long_above=10**9)
        routers, drums, timps, vels = [], [], [], []
        for ex in self.experts:
            o = ex(x, chunk=10**9)
            routers.append(torch.sigmoid(o["router"][0]))
            drums.append(torch.sigmoid(o["drum"][0]))
            timps.append(torch.sigmoid(o["timpani"][0]))
            vels.append(torch.sigmoid(o["velocity"][0]))
        n = drums[0].shape[0]
        return (
            torch.stack(routers).mean(),
            torch.sigmoid(zk)[:, :n],
            torch.sigmoid(vk)[:, :n],
            torch.stack(drums).mean(0)[None],
            torch.stack(timps).mean(0)[None],
            torch.stack(vels).mean(0)[None],
        )


def load_drums():
    from dettato import hub
    from dettato.drums.infer import DrumTranscriber

    d = DrumTranscriber(hub.load_config("drums"), hub.load_state("drums"), "cpu")
    return d


def export_drums(out: Path, opset: int) -> None:
    out.mkdir(parents=True, exist_ok=True)
    d = load_drums()
    g = DrumsGraph(d.kit, d.experts).eval()
    n16 = 16000 * 6
    n44 = int(n16 * 44100 / 16000)
    a44 = torch.randn(1, n44) * 0.1
    a16 = torch.randn(1, n16) * 0.1
    frames = torch.tensor(n16 // 160)
    torch.onnx.export(
        g, (a44, a16, frames), str(out / "drums.onnx"), opset_version=opset, dynamo=False,
        input_names=["audio44", "audio16", "frames"],
        output_names=["router", "kit", "kit_vel", "drum", "timpani", "vel"],
        dynamic_axes={
            "audio44": {1: "n44"}, "audio16": {1: "n16"},
            "kit": {1: "t"}, "kit_vel": {1: "t"}, "drum": {1: "t"}, "timpani": {1: "t"}, "vel": {1: "t"},
        },
    )
    print("exported", out / "drums.onnx")


# ─── grouper ──────────────────────────────────────────────────────────────────

GROUP_AUDIO = int(round((0.5 + 24.0 + 1.0) * 16000))  # 408000
GROUP_NOTES = 768


def _patch_grouper(model):
    """ONNX-friendly replacements: DFT-conv STFT in the HCQT, FIR PCEN smoother, functional note rasters."""
    import dettato.grouper.front as FR
    import dettato.grouper.model as GM

    patch_frontend_hcqt(model.front.h)

    def pcen(X, s=0.025, alpha=0.98, delta=2.0, r=0.5, eps=1e-6, K=200):
        B, Cc, T, Fq = X.shape
        E = torch.exp(X.float()).permute(0, 1, 3, 2)  # [B, C, F, T]
        k = s * (1 - s) ** torch.arange(K, dtype=torch.float32)
        flat = F.pad(E.reshape(-1, 1, T), (K - 1, 0))
        M = F.conv1d(flat, k.flip(0).view(1, 1, K)).reshape(B, Cc, Fq, T).clamp(min=0)
        out = (E / (eps + M) ** alpha + delta) ** r - delta ** r
        return torch.log(out + 1e-4).permute(0, 1, 3, 2)

    FR.pcen = pcen

    def rasters(notes, mask, Tq, P, fps, pad0=FR.PAD0):
        B, N = mask.shape
        on = ((notes[..., 0] + pad0) * fps).long().clamp(0, Tq - 1)
        off = torch.maximum(((notes[..., 1] + pad0) * fps).long().clamp(max=Tq), on + 1)
        lane = (notes[..., 2].round().long() - 21).clamp(0, P - 1)
        mk = mask.float()
        io, ie = on * P + lane, off * P + lane
        size = (Tq + 1) * P
        z = torch.zeros(B, size)
        r0 = z.scatter_add(1, io, mk)
        r1 = z.scatter_add(1, io, mk).scatter_add(1, ie, -mk)
        r2 = z.scatter_add(1, io, mk * FR.note_conf(notes))
        r3 = z.scatter_add(1, io, mk * (notes[..., 3] > 0.5).float())
        R = torch.stack([r0, r1, r2, r3], 1).view(B, 4, Tq + 1, P)
        out = torch.stack([R[:, 0], R[:, 1].cumsum(1), R[:, 2], R[:, 3]], 1)[:, :, :Tq]
        return out, on, off, lane

    FR.rasters = rasters
    GM.FR.rasters = rasters  # model.py calls FR.rasters


def patch_frontend_hcqt(front) -> None:
    """Same DFT-conv replacement as patch_frontend, for any HCQT instance."""
    from dettato.transcriber.frontend import HOP

    kernels = {front.n_fft: _dft_kernel(front.n_fft, front.win)}
    for i, nf in enumerate(front.extra):
        kernels[nf] = _dft_kernel(nf, getattr(front, f"win_x{i}"))

    def _pow(audio, n_fft, win):
        x = F.pad(audio.unsqueeze(1), (n_fft // 2, n_fft // 2))
        spec = F.conv1d(x, kernels[n_fft], stride=HOP)
        half = n_fft // 2 + 1
        return spec[:, :half] ** 2 + spec[:, half:] ** 2

    front._pow = _pow


class GrouperGraph(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, audio, notes, mask, feat):
        o = self.model({"audio": audio, "notes": notes, "mask": mask > 0.5, "feat": feat})
        return o["inst"], o["emb"], o["h"]


def load_grouper():
    from dettato import hub
    from dettato.grouper.model import NoteNet

    cfg = hub.load_config("grouper")
    model = NoteNet(**cfg["model"])
    model.load_state_dict(hub.load_state("grouper"))
    return model.eval(), cfg


def export_grouper(out: Path, opset: int) -> None:
    out.mkdir(parents=True, exist_ok=True)
    model, _ = load_grouper()
    _patch_grouper(model)
    g = GrouperGraph(model).eval()
    n = 40
    notes = torch.zeros(1, GROUP_NOTES, 12)
    notes[0, :, 2] = 60.0
    on = torch.sort(torch.rand(n) * 20)[0]
    notes[0, :n, 0] = on
    notes[0, :n, 1] = on + 0.4
    notes[0, :n, 2] = torch.randint(40, 90, (n,)).float()
    notes[0, :n, 4:12] = torch.rand(n, 8)
    mask = torch.zeros(1, GROUP_NOTES)
    mask[0, :n] = 1
    audio = torch.randn(1, GROUP_AUDIO) * 0.1
    feat = torch.randn(1, GROUP_NOTES, 3, 368)
    torch.onnx.export(
        g, (audio, notes, mask, feat), str(out / "grouper.onnx"), opset_version=max(opset, 18), dynamo=False,
        input_names=["audio", "notes", "mask", "feat"], output_names=["inst", "emb", "h"],
    )
    print("exported", out / "grouper.onnx")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["transcriber", "drums", "grouper"])
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--opset", type=int, default=17)
    args = ap.parse_args()
    if args.stage == "transcriber":
        export_transcriber(args.out, args.opset)
    elif args.stage == "drums":
        export_drums(args.out, args.opset)
    elif args.stage == "grouper":
        export_grouper(args.out, args.opset)


if __name__ == "__main__":
    main()
