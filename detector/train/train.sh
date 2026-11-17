#!/usr/bin/env bash
# Train a YOLO26n card detector on a prepared dataset.
#
#   train/train.sh <dataset-name> <pose|seg> <epochs> [imgsz]
#
#   train/train.sh smoke pose 1 320
#   train/train.sh run25k seg 150 960
#
# The dataset is data/datasets/<dataset-name>/<task>, built by prepare_dataset.py.
# Runs land in runs/<dataset>-<task>-<epochs>e (exist_ok, so a rerun with the
# same name resumes into the same folder -- rename or delete to start clean).
#
# Every augmentation that would break a card is off: fliplr/flipud are 0 (a
# mirrored card reads backwards and the pose corner order flips), degrees is 0
# (the renderer already rotates cards, and the pose keypoints carry the
# orientation), mixup/copy_paste are 0 (they fabricate impossible overlaps).
# mosaic stays low at 0.2 and closes for the last 5 epochs.
#
# Env overrides: BATCH, DEVICE (auto|cuda|0|mps|cpu), WORKERS, MODEL,
# RUN_NAME, PROJECT, EXTRA (extra `yolo` key=value args).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
YOLO="$HERE/.venv/bin/yolo"
[[ -x "$YOLO" ]] || YOLO="$(command -v yolo || true)"   # container: ultralytics is system-wide
PY="$HERE/.venv/bin/python"
[[ -x "$PY" ]] || PY="$(command -v python3 || true)"

usage() { sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1; }
[[ $# -ge 3 ]] || usage
[[ -x "$YOLO" ]] || { echo "no venv -- run: bun run setup" >&2; exit 1; }

DATASET="$1"; TASK="$2"; EPOCHS="$3"; IMGSZ="${4:-640}"
BATCH="${BATCH:-16}"; WORKERS="${WORKERS:-4}"
DEVICE="$("$PY" "$HERE/paths.py" device "${DEVICE:-auto}")"

case "$TASK" in
  pose) DEFAULT_MODEL="yolo26n-pose.pt" ;;
  seg)  DEFAULT_MODEL="yolo26n-seg.pt" ;;
  *) echo "task must be pose or seg" >&2; exit 1 ;;
esac
MODEL="${MODEL:-$DEFAULT_MODEL}"

DATA="$ROOT/data/datasets/$DATASET/$TASK/data.yaml"
[[ -f "$DATA" ]] || { echo "no dataset at $DATA -- run prepare_dataset.py --name $DATASET" >&2; exit 1; }

WEIGHTS="$HERE/weights/$MODEL"
[[ -f "$WEIGHTS" ]] || WEIGHTS="$MODEL"   # not downloaded yet: let ultralytics fetch it

NAME="${RUN_NAME:-$DATASET-$TASK-${EPOCHS}e}"
PROJECT="${PROJECT:-$ROOT/runs}"
echo "training $MODEL on $DATA (device=$DEVICE, batch=$BATCH, imgsz=$IMGSZ) -> $PROJECT/$NAME"

exec "$YOLO" train \
  model="$WEIGHTS" \
  data="$DATA" \
  imgsz="$IMGSZ" \
  epochs="$EPOCHS" \
  patience=20 \
  batch="$BATCH" \
  device="$DEVICE" \
  workers="$WORKERS" \
  optimizer=AdamW \
  lr0=0.001 \
  lrf=0.01 \
  cos_lr=True \
  warmup_epochs=3 \
  weight_decay=0.0005 \
  mosaic=0.2 \
  close_mosaic=5 \
  mixup=0 \
  copy_paste=0 \
  hsv_h=0.015 \
  hsv_s=0.3 \
  hsv_v=0.2 \
  translate=0.1 \
  scale=0.3 \
  degrees=0 \
  fliplr=0 \
  flipud=0 \
  pose=25.0 \
  project="$PROJECT" \
  name="$NAME" \
  exist_ok=True \
  plots=True \
  ${EXTRA:-}
