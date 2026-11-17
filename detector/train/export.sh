#!/usr/bin/env bash
# Export a finished run to ONNX (and optionally Core ML).
#
#   train/export.sh <run-name-or-weights> [imgsz]
#
#   train/export.sh run1000-seg-100e            # runs/<run>/weights/best.pt
#   train/export.sh runs/x/weights/best.pt 960
#
# Writes best.onnx next to the .pt. nms=False on purpose: the browser
# and mobile runtimes downstream run their own NMS, and an embedded NMS op is
# what makes an ONNX graph unportable.
#
# The LiteRT model.tflite a browser engine runs is train/export_litert.py
# (`bun run export:litert`), a stage of its own in the pipeline.
#
# Core ML (Apple Neural Engine, for a native Apple app) needs coremltools installed:
#   VIRTUAL_ENV=train/.venv uv pip install "coremltools>=8.0"
#   train/.venv/bin/yolo export model=<best.pt> format=coreml imgsz=640 half=True nms=False
# which writes best.mlpackage beside the weights. Set COREML=1 here to do it in
# the same pass.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
YOLO="$HERE/.venv/bin/yolo"
[[ $# -ge 1 ]] || { echo "usage: train/export.sh <run-name-or-weights.pt> [imgsz]" >&2; exit 1; }

ARG="$1"; IMGSZ="${2:-640}"
if [[ -f "$ARG" ]]; then W="$ARG"; else W="$ROOT/runs/$ARG/weights/best.pt"; fi
[[ -f "$W" ]] || { echo "no weights at $W" >&2; exit 1; }
echo "exporting $W at imgsz $IMGSZ"

# HALF=0 forces fp32 and is honoured, not advisory: a mixed-precision ONNX
# breaks the onnx2tf -> TFJS chain (concat operands disagree on dtype) far
# downstream of the cause, and this script ignoring HALF is how a run meant to
# be fp32 shipped as fp16. HALF defaults to 1: smaller, and what the runtimes
# prefer when they are not going through onnx2tf.
if [[ "${HALF:-1}" == "1" ]]; then
  if ! "$YOLO" export model="$W" format=onnx imgsz="$IMGSZ" simplify=True nms=False half=True; then
    echo "half=True export failed -- retrying fp32"
    "$YOLO" export model="$W" format=onnx imgsz="$IMGSZ" simplify=True nms=False half=False || exit 1
  fi
else
  echo "HALF=0 -- exporting fp32"
  "$YOLO" export model="$W" format=onnx imgsz="$IMGSZ" simplify=True nms=False half=False || exit 1
fi

if [[ "${COREML:-0}" == "1" ]]; then
  "$YOLO" export model="$W" format=coreml imgsz="$IMGSZ" nms=False half=True \
    || echo "!! coreml export failed (is coremltools installed?)"
fi

ls -la "$(dirname "$W")"
