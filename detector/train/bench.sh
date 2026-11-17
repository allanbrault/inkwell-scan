#!/usr/bin/env bash
# One-epoch timing benchmark for both tasks, so a longer run can be costed
# before it is started.
#
#   train/bench.sh <dataset-name>          # e.g. train/bench.sh smoke
#
# Env: BATCH, IMGSZ, DEVICE (auto|cuda|0|mps|cpu), TASKS ("pose seg").
# Appends a table to runs/bench.md and prints it.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
PY="$HERE/.venv/bin/python"
[[ -x "$PY" ]] || PY="$(command -v python3 || true)"
YOLO="$HERE/.venv/bin/yolo"
[[ -x "$YOLO" ]] || YOLO="$(command -v yolo || true)"   # container: ultralytics is system-wide
DATASET="${1:-smoke}"
OUT_MD="$ROOT/runs/bench.md"
BATCH="${BATCH:-16}"
IMGSZ="${IMGSZ:-640}"

[[ -x "$YOLO" ]] || { echo "no venv -- run: bun run setup" >&2; exit 1; }
DEVICE="$("$PY" "$HERE/paths.py" device "${DEVICE:-auto}")"
mkdir -p "$ROOT/runs"

count_images() { find "$1" -type f \( -name '*.jpg' -o -name '*.png' \) 2>/dev/null | wc -l | tr -d ' '; }
RESULTS=()

run_one() {  # task device
  local task="$1" device="$2"
  local data="$ROOT/data/datasets/$DATASET/$task/data.yaml"
  local name="bench-$DATASET-$task-$device"
  local model
  case "$task" in
    pose) model="yolo26n-pose.pt" ;;
    seg)  model="yolo26n-seg.pt" ;;
    *) echo "unknown task $task" >&2; return 1 ;;
  esac
  [[ -f "$data" ]] || { echo "no dataset at $data (run prepare_dataset.py)" >&2; return 1; }

  local n_train n_batches
  n_train="$(count_images "$ROOT/data/datasets/$DATASET/$task/images/train")"
  n_batches=$(( (n_train + BATCH - 1) / BATCH ))

  local extra=()
  [[ "$task" == "pose" ]] && extra=(mosaic=0.2 close_mosaic=0 pose=25.0)

  echo "=== bench $task on $device  ($n_train train images, $n_batches batches of $BATCH)"
  local log="$ROOT/runs/$name.log" t0 t1 wall
  t0=$(date +%s)
  "$YOLO" train \
    model="$HERE/weights/$model" data="$data" \
    epochs=1 imgsz="$IMGSZ" batch="$BATCH" device="$device" workers=4 \
    fliplr=0 flipud=0 degrees=0 plots=False val=True \
    project="$ROOT/runs" name="$name" exist_ok=True \
    "${extra[@]+${extra[@]}}" >"$log" 2>&1
  local rc=$?
  t1=$(date +%s); wall=$(( t1 - t0 ))

  if [[ $rc -ne 0 ]]; then
    echo "!! FAILED (rc=$rc) -- tail of $log:"; tail -20 "$log"
    RESULTS+=("$task|$device|FAILED|$wall|-|-|$n_train|$n_batches"); return $rc
  fi

  # results.csv 'time' is cumulative seconds at the end of the epoch (train+val).
  local epoch_secs
  epoch_secs=$("$PY" - "$ROOT/runs/$name/results.csv" <<'PYEOF'
import csv, sys
try:
    rows = list(csv.DictReader(open(sys.argv[1])))
    key = next(k for k in rows[0] if k.strip() == "time")
    print(f"{float(rows[-1][key]):.1f}")
except Exception:
    print("")
PYEOF
)
  [[ -z "$epoch_secs" ]] && epoch_secs="$wall"
  local its
  its=$("$PY" -c "print(f'{$n_batches/max($epoch_secs,0.001):.2f}')")
  echo "--- $task/$device: epoch ${epoch_secs}s (wall ${wall}s incl. setup), ${its} it/s over $n_batches batches"
  RESULTS+=("$task|$device|ok|$wall|$epoch_secs|$its|$n_train|$n_batches")
  return 0
}

for task in ${TASKS:-pose seg}; do
  # A pose/seg op can be unimplemented on a given accelerator; fall back to a
  # CPU timing and report both rather than reporting nothing.
  if ! run_one "$task" "$DEVICE"; then
    [[ "$DEVICE" == "cpu" ]] || { echo "$DEVICE $task failed -- retrying on cpu"; run_one "$task" cpu || true; }
  fi
done

{
  echo
  echo "## 1-epoch benchmark ($(date '+%Y-%m-%d %H:%M'))"
  echo
  echo "dataset \`$DATASET\`, imgsz $IMGSZ, batch $BATCH, workers 4"
  echo
  echo "| task | device | status | epoch s (train+val) | it/s | train imgs | batches | wall s |"
  echo "|---|---|---|---|---|---|---|---|"
  for r in "${RESULTS[@]}"; do
    IFS='|' read -r task device status wall epoch its n nb <<<"$r"
    echo "| $task | $device | $status | $epoch | $its | $n | $nb | $wall |"
  done
} | tee -a "$OUT_MD"

echo
echo "appended results to $OUT_MD"
