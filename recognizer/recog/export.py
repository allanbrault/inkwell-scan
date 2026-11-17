#!/usr/bin/env python3
"""Export a trained embedder for the runtimes.

    recog/.venv/bin/python recog/export.py --game lorcana --run <run>            # ONNX
    recog/.venv/bin/python recog/export.py --game lorcana --run <run> --coreml   # + iOS
    recog/.venv/bin/python recog/export.py --game lorcana --run <run> --tfjs     # + browser

Writes into the run dir:
    embedder.onnx        input "image" N x 3 x 224 x 160 float32 RGB in [0, 1]
                         (ImageNet normalisation is inside the graph), output
                         "embedding" N x dim, unit length. Checked against
                         PyTorch with onnxruntime before it is kept.
    embedder.mlpackage   --coreml (needs coremltools: `uv pip install '.[coreml]'`)
    tfjs/                --tfjs: a TFJS graph model, the scan engine's format
                         before LiteRT.js (needs `uv pip install '.[tfjs]'`); NHWC input
                         N x 224 x 160 x 3 after conversion. Checked against
                         PyTorch by running it in @tensorflow/tfjs (check_tfjs.ts)
    embedder.meta.json   the contract: sizes, layout, the accept rule, hashes
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import torch

from common import GAMES, INPUT_H, INPUT_W, WARP_H, WARP_W, work_root
from model import load_checkpoint, portable


def export_onnx(model, path: Path) -> None:
    x = torch.rand(2, 3, INPUT_H, INPUT_W)
    torch.onnx.export(model, x, str(path), input_names=["image"], output_names=["embedding"],
                      dynamic_axes={"image": {0: "n"}, "embedding": {0: "n"}}, opset_version=17, dynamo=False)
    import onnxruntime as ort
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    x = torch.rand(4, 3, INPUT_H, INPUT_W)
    want = model(x).detach().numpy()
    got = sess.run(None, {"image": x.numpy()})[0]
    cos = float((want * got).sum(axis=1).min())
    print(f"onnx: max |diff| {np.abs(want - got).max():.2e}, min cosine {cos:.6f}")
    if cos < 0.9999:
        raise SystemExit("ONNX output disagrees with PyTorch")


def export_coreml(model, path: Path) -> None:
    import coremltools as ct
    traced = torch.jit.trace(model, torch.rand(1, 3, INPUT_H, INPUT_W))
    ml = ct.convert(traced, inputs=[ct.TensorType(name="image", shape=(1, 3, INPUT_H, INPUT_W))],
                    outputs=[ct.TensorType(name="embedding")], convert_to="mlprogram",
                    minimum_deployment_target=ct.target.iOS16)
    if path.exists():
        shutil.rmtree(path)
    ml.save(str(path))
    print(f"coreml -> {path}")


def export_tfjs(model, onnx_path: Path, out: Path) -> None:
    """ONNX -> TF SavedModel (onnx2tf) -> TFJS graph model, the route ultralytics uses."""
    tmp = out.parent / "saved_model"
    for d in (tmp, out):
        if d.exists():
            shutil.rmtree(d)
    py = sys.executable
    subprocess.run([py, "-m", "onnx2tf", "-i", str(onnx_path), "-o", str(tmp), "-nuo", "-osd"], check=True)
    # tensorflowjs 4.22 still reads np.object, which numpy 2 removed; restore
    # that one alias in the converter's own process. TF_ENABLE_ONEDNN_OPTS=0:
    # on x86, TensorFlow's oneDNN rewrites fuse hard-swish into the convolutions
    # (`_fusedhardswish`), an op TF.js cannot run.
    subprocess.run([py, "-c", (
        "import numpy as np\n"
        "if 'object' not in np.__dict__: np.object = object\n"
        "from tensorflowjs.converters import tf_saved_model_conversion_v2 as c\n"
        f"c.convert_tf_saved_model({str(tmp)!r}, {str(out)!r})"
    )], check=True, env={**os.environ, "TF_ENABLE_ONEDNN_OPTS": "0"})
    shutil.rmtree(tmp)
    print(f"tfjs -> {out}")
    # parity: the same random batch through PyTorch here and @tensorflow/tfjs in Bun
    x = torch.rand(3, 3, INPUT_H, INPUT_W)
    want = model(x).detach().numpy()
    run = out.parent
    (run / "tfjs-parity.json").write_text(json.dumps({"n": 3, "h": INPUT_H, "w": INPUT_W, "dim": int(want.shape[1])}))
    (run / "tfjs-parity.bin").write_bytes(
        np.ascontiguousarray(x.permute(0, 2, 3, 1).numpy(), dtype="<f4").tobytes() + want.astype("<f4").tobytes())
    subprocess.run(["bun", str(Path(__file__).with_name("check_tfjs.ts")), str(run)], check=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", required=True, choices=GAMES)
    ap.add_argument("--run", required=True)
    ap.add_argument("--checkpoint", default="best.pt")
    ap.add_argument("--coreml", action="store_true")
    ap.add_argument("--tfjs", action="store_true")
    args = ap.parse_args()

    run = work_root() / args.game / "runs" / args.run
    model, ck = load_checkpoint(run / args.checkpoint, "cpu")
    model = portable(model)
    onnx_path = run / "embedder.onnx"
    export_onnx(model, onnx_path)
    if args.coreml:
        export_coreml(model, run / "embedder.mlpackage")
    if args.tfjs:
        export_tfjs(model, onnx_path, run / "tfjs")

    accept_path = run / "accept.json"
    meta = {
        "game": args.game, "run": args.run, "checkpoint": args.checkpoint, "step": ck["step"],
        "backbone": ck["config"]["backbone"], "dim": ck["config"]["dim"],
        "input": {"width": INPUT_W, "height": INPUT_H, "channels": "RGB", "range": [0, 1],
                  "layout": {"onnx": "NCHW", "coreml": "NCHW", "tfjs": "NHWC"},
                  "from": f"the upright {WARP_W}x{WARP_H} warp (corners TL,TR,BR,BL), resized with area interpolation",
                  "normalisation": "inside the graph"},
        "output": {"name": "embedding", "unit_length": True},
        "orientation": "embed the card and its 180-degree rotation; keep the better match",
        "accept": json.loads(accept_path.read_text()) if accept_path.exists() else None,
        "onnx_sha256": hashlib.sha256(onnx_path.read_bytes()).hexdigest(),
    }
    (run / "embedder.meta.json").write_text(json.dumps(meta, indent=2))
    print(f"{onnx_path} ({onnx_path.stat().st_size / 1e6:.2f} MB), meta -> {run / 'embedder.meta.json'}")


if __name__ == "__main__":
    main()
