#!/usr/bin/env python3
"""Every path and the device pick, in one place.

Nothing in this project reads an absolute path from anywhere else: the project
root is derived from this file's location, and every input lives under
`assets/` (overridable with $CARD_DETECTOR_ASSETS), every output under
`data/`, `runs/` and `dist/`.
"""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TRAIN = ROOT / "train"

ASSETS = Path(os.environ.get("CARD_DETECTOR_ASSETS") or (ROOT / "assets")).resolve()
REAL_DIR = ASSETS / "real" / "frames"      # assets/real/frames/<set>/<frame>.jpg
LABELS_DIR = ASSETS / "real" / "labels"    # assets/real/labels/<set>/<frame>.{json,txt}
SEED_PREDS = ASSETS / "real" / "pred.json"  # what the labelling tool pre-filled

DATA = ROOT / "data"
DATASETS = DATA / "datasets"               # data/datasets/<name>/{pose,seg}
RENDERS = DATA / "renders"                 # data/renders/<name>/{images,labels-*}
RUNS = ROOT / "runs"                       # runs/<run>/weights/best.pt
DIST = ROOT / "dist"                       # dist/<run>/ -- the shippable bundle
WEIGHTS = TRAIN / "weights"                # base yolo26 checkpoints
VENV_PY = TRAIN / ".venv" / "bin" / "python"


def auto_device(requested: str = "auto") -> str:
    """`auto` resolves to cuda > mps > cpu; anything else is passed through."""
    if requested and requested != "auto":
        return requested
    try:
        import torch
    except ImportError:
        return "cpu"
    if torch.cuda.is_available():
        return "0"
    if getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


if __name__ == "__main__":
    import sys

    if len(sys.argv) > 1 and sys.argv[1] == "device":
        print(auto_device(sys.argv[2] if len(sys.argv) > 2 else "auto"))
    else:
        for k, v in sorted(globals().items()):
            if k.isupper() and isinstance(v, Path):
                print(f"{k:<12} {v}")
