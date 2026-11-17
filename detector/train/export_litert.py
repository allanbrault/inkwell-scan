#!/usr/bin/env python3
"""Export a trained pose/seg run to the model.tflite a browser engine runs (LiteRT).

    train/.venv/bin/python train/export_litert.py <weights.pt | run-name> [--imgsz 640] [--out model.tflite]
    bun run export:litert runs/x-pose/weights/best.pt --imgsz 640

The same thing by hand, with ultralytics' own CLI:

    train/.venv/bin/yolo export model=<best.pt> format=litert imgsz=640 nms=False end2end=False

Needs the litert extra (litert-torch + ai-edge-litert), which `bun run setup`
installs unless told not to; `bun run setup --extras litert` adds it to an
existing venv. Ultralytics supports this export on macOS and Linux x86-64.

Two settings are not optional:

  * end2end=False. YOLO26's head can embed its own NMS and then emits
    [1, 300, 6 + 3K] post-NMS rows. A consumer that runs its own NMS (the
    browser engine does) expects the RAW head instead: [1, 4 + 1 + 3K, A] for
    pose (box, conf, K keypoints x (x, y, visibility)), A = 8400 anchors at 640.
  * nms=False, for the same reason.

Ultralytics' LiteRT export divides the box and keypoint channels by the input
size (so an INT8 model keeps its scores), so the geometry in this model is
NORMALIZED to [0, 1] of the letterboxed input -- unlike the ONNX export, whose
geometry is in input pixels. The consumer multiplies it back out.

The script loads the result with the LiteRT interpreter, runs one blank frame
and prints the input and output shapes, so a wrong head is caught here and not
in a browser.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("weights", help="a .pt file, or a run name under runs/ (runs/<name>/weights/best.pt)")
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--out", type=Path, default=None, help="where to copy the .tflite (default: beside the weights)")
    args = ap.parse_args()

    w = Path(args.weights)
    if not w.is_file():
        w = ROOT / "runs" / args.weights / "weights" / "best.pt"
    if not w.is_file():
        print(f"no weights at {w}", file=sys.stderr)
        return 1

    try:
        import litert_torch  # noqa: F401
        from ai_edge_litert.interpreter import Interpreter
    except ImportError as e:
        print(f"!! LiteRT export needs the litert extra ({e.name} is missing).\n"
              f"   run: bun run setup --extras litert", file=sys.stderr)
        return 3

    import numpy as np
    from ultralytics import YOLO

    model = YOLO(str(w))
    task = model.task
    print(f"exporting {w} ({task}) to LiteRT at imgsz {args.imgsz}")
    produced = Path(model.export(format="litert", imgsz=args.imgsz, nms=False, end2end=False, verbose=False))
    if not produced.is_file():
        print(f"!! ultralytics reported {produced}, which is not a file", file=sys.stderr)
        return 1

    interpreter = Interpreter(str(produced))
    interpreter.allocate_tensors()
    inp = interpreter.get_input_details()[0]
    interpreter.set_tensor(inp["index"], np.zeros(inp["shape"], dtype=np.float32))
    interpreter.invoke()
    outs = [interpreter.get_tensor(o["index"]).shape for o in interpreter.get_output_details()]
    anchors = sum((args.imgsz // s) ** 2 for s in (8, 16, 32))
    print(f"   input  {[int(d) for d in inp['shape']]}   (NCHW, RGB in [0, 1])")
    print(f"   output {[list(o) for o in outs]}")
    raw = [o for o in outs if len(o) == 3 and o[-1] == anchors]
    if not raw:
        print(f"!! no raw-head output [1, C, {anchors}]: the export kept an end-to-end head", file=sys.stderr)
        return 1
    if task == "pose":
        kpt = getattr(model.model, "yaml", {}).get("kpt_shape")
        print(f"   pose head: {raw[0][1]} channels = 4 box + {len(model.names)} class + keypoints {kpt}")

    out = args.out or produced
    if out != produced:
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(produced, out)
    print(f"   {out.stat().st_size / 1e6:.2f} MB -> {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
