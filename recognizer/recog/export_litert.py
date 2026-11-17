#!/usr/bin/env python3
"""Export a trained embedder as the model.tflite the web scanners run.

    recog/.venv/bin/python recog/export_litert.py --game lorcana --run <run> [--out <model dir>]

Input N=2 x 3 x 224 x 160 (the card and its 180-degree turn), RGB in [0, 1].
Needs litert_torch (pyproject's `litert` extra) and the run's embedder.onnx
(export.py), which the result is checked against before it is kept.

Without --out it writes the layout the web engine fetches, under the run dir:

    web/models/recog-<run>-<sha8>/model.tflite   the directory the bank names
    web/<game>/card_embeddings.v2.bin            a copy of the run's bank

where recog-<run>-<sha8> is the bank's meta.model (run name and the first 8
characters of its checkpoint hash), as scan-core's embeddingModelName reads it.
Re-run it after changing the bank (evaluate.py --calibrate, art_reprints.py).
"""
from __future__ import annotations

import argparse
import hashlib
import shutil
from pathlib import Path

import litert_torch
import numpy as np
import onnxruntime as ort
import torch
from ai_edge_litert.interpreter import Interpreter

from bankio import read_bank
from common import INPUT_H, INPUT_W, work_root
from model import load_checkpoint, portable


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", required=True)
    ap.add_argument("--run", required=True)
    ap.add_argument("--checkpoint", default="best.pt")
    ap.add_argument("--out", type=Path, help="the model directory (default: <run>/web/models/<the bank's model name>)")
    args = ap.parse_args()

    run = work_root() / args.game / "runs" / args.run
    if args.out is None:
        bank_file = run / "card_embeddings.bin"
        model_meta = read_bank(bank_file).meta.get("model", {})
        ckpt_sha = hashlib.sha256((run / args.checkpoint).read_bytes()).hexdigest()[:16]
        if model_meta.get("sha256") != ckpt_sha:
            raise SystemExit(f"{bank_file} was built with checkpoint {model_meta.get('sha256')}, {args.checkpoint} is "
                             f"{ckpt_sha}: rebuild the bank (recog/bank.py) so it names this model")
        web = run / "web"
        args.out = web / "models" / f"recog-{model_meta['run']}-{model_meta['sha256'][:8]}"
        (web / args.game).mkdir(parents=True, exist_ok=True)
        shutil.copyfile(bank_file, web / args.game / "card_embeddings.v2.bin")
    args.out.mkdir(parents=True, exist_ok=True)
    model, _ = load_checkpoint(run / args.checkpoint, "cpu")
    model = portable(model).eval()
    out = args.out / "model.tflite"
    litert_torch.convert(model, (torch.rand(2, 3, INPUT_H, INPUT_W),)).export(str(out))

    x = np.random.rand(2, 3, INPUT_H, INPUT_W).astype(np.float32)
    interpreter = Interpreter(str(out))
    interpreter.allocate_tensors()
    interpreter.set_tensor(interpreter.get_input_details()[0]["index"], x)
    interpreter.invoke()
    got = interpreter.get_tensor(interpreter.get_output_details()[0]["index"])
    want = ort.InferenceSession(str(run / "embedder.onnx"), providers=["CPUExecutionProvider"]).run(None, {"image": x})[0]
    cosine = float((want * got).sum(axis=1).min())
    print(f"litert: min cosine {cosine:.6f} -> {out}")
    if cosine < 0.9999:
        out.unlink()
        raise SystemExit("LiteRT output disagrees with the ONNX export")


if __name__ == "__main__":
    main()
