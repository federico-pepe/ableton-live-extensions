#!/usr/bin/env python3
"""Write the grouper's track head (3 linear layers), decode parameters and window settings as JSON.

Usage: DETTATO_WEIGHTS=/path/to/weights python export_grouper_head.py out/grouper-head.json
(/path/to/weights/kobimusic/dettato-grouper/{config.json,model.safetensors} from huggingface.co/kobimusic/dettato-grouper)
"""
import json
import sys

from dettato import hub
from dettato.grouper.model import NoteNet

out_path = sys.argv[1] if len(sys.argv) > 1 else "grouper-head.json"
cfg = hub.load_config("grouper")
model = NoteNet(**cfg["model"])
model.load_state_dict(hub.load_state("grouper"))
layers = []
for layer in model.heads.th:
    if hasattr(layer, "weight"):
        w = layer.weight.detach().float().numpy()
        b = layer.bias.detach().float().numpy()
        layers.append({
            "out": int(w.shape[0]), "in": int(w.shape[1]),
            "w": [round(float(x), 7) for x in w.reshape(-1)], "b": [round(float(x), 7) for x in b],
        })
out = {
    "window_s": cfg["window_s"], "window_hop": cfg["window_hop"], "max_notes": cfg["max_notes"],
    "decode": cfg["decode"], "emb": cfg["model"]["emb"], "d": cfg["model"]["d"], "th": layers,
}
with open(out_path, "w") as f:
    json.dump(out, f, separators=(",", ":"))
print(out_path, [(l["out"], l["in"]) for l in layers])
