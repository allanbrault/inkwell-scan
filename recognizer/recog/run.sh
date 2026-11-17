#!/usr/bin/env bash
# The whole recognizer pipeline for one game, start to finish, resumable.
#
#   recog/run.sh <game> [run-name]
#
#   recog/run.sh lorcana                       # everything, defaults below
#   HOURS=6 PER_CARD=20 recog/run.sh lorcana   # overnight
#   STEPS=train,bank,eval recog/run.sh lorcana lorcana-a   # pick steps
#
# Steps, in order (STEPS selects a subset, comma-separated):
#   prints   bun run recognition prints <game>   (only if prints.json is missing)
#   index    recog/index.py                      identity groups + holdout
#   render   the 3D renderer: --scenario recog, PER_CARD close-ups per print,
#            and --scenario recog-scenes, SCENES multi-card scenes cut into a crop
#            per face; SHARDS parallel processes each; resumable
#   train    recog/train.py                      time-boxed by HOURS; resumes last.pt
#   bank     recog/bank.py                       the reference embeddings
#   eval     recog/evaluate.py --calibrate       + the pHash baseline on the same crops
#   export   recog/export.py                     ONNX (+ Core ML with COREML=1, TFJS with TFJS=1,
#            and with LITERT=1 recog/export_litert.py: the web engine's model.tflite)
#
# Env: HOURS (8), PER_CARD (12) or COUNT (total close-ups), SCENES (1500, 0 = none),
#      SHARDS (2), STEPS (all), DEVICE (auto),
#      WORKERS (8), TRAIN_ARGS (extra train.py args, e.g. --init <best.pt> to
#      start from another game's model), REAL (a labelled real-scan dir for
#      evaluation, see the README), PHASH_LIMIT (1000), COREML, TFJS, LITERT.
set -euo pipefail
# (arrays are expanded as ${A[@]+"${A[@]}"}: macOS's bash 3.2 treats an empty
# array as unbound under set -u)

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(dirname "$HERE")"
# the repo root: the nearest ancestor holding bun.lock (game-catalogs' paths.ts rule)
REPO="$(dirname "$PKG")"
while [[ "$REPO" != / && ! -f "$REPO/bun.lock" ]]; do REPO="$(dirname "$REPO")"; done
PY="${PY:-$HERE/.venv/bin/python}"

[[ $# -ge 1 ]] || { sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1; }
GAME="$1"
RUN="${2:-$GAME-$(date +%Y%m%d)}"
HOURS="${HOURS:-8}"; PER_CARD="${PER_CARD:-12}"; SHARDS="${SHARDS:-2}"; SCENES="${SCENES:-1500}"
STEPS="${STEPS:-prints,index,render,train,bank,eval,export}"
WORK="${RECOG_WORK_DIR:-$HERE/work}"
RENDERS="$WORK/$GAME/renders"
RUNDIR="$WORK/$GAME/runs/$RUN"

want() { [[ ",$STEPS," == *",$1,"* ]]; }
mkdir -p "$WORK/$GAME"
say() { printf '\n=== %s  %s\n' "$(date +%H:%M:%S)" "$*"; }
[[ -x "$PY" ]] || { echo "no python at $PY -- see the README (uv venv)" >&2; exit 1; }

DATA_ROOT="${GAME_CATALOG_DATA_DIR:-$REPO/data}"
if want prints && [[ ! -f "$DATA_ROOT/$GAME/recognition/prints.json" ]]; then
  say "prints: building the print index"
  (cd "$REPO" && bun run recognition prints "$GAME")
fi

if want index; then
  say "index: identity groups"
  "$PY" "$HERE/index.py" --game "$GAME"
fi

if want render; then
  # COUNT renders the first COUNT samples of the same seeded sequence, so a
  # rehearsal's renders are the real run's first ones, not wasted
  if [[ -n "${COUNT:-}" ]]; then SIZE=(--count "$COUNT"); else SIZE=(--per-card "$PER_CARD"); fi
  (cd "$PKG" && bun run build >/dev/null)
  render() {   # <scenario> <out dir> <log name> <size args...>
    local scenario="$1" out="$2" log="$3"; shift 3
    say "render: $scenario $* in $SHARDS shard(s) -> $out"
    local pids=() i p
    for ((i = 0; i < SHARDS; i++)); do
      (cd "$PKG" && bun src/cli.ts --scenario "$scenario" --game "$GAME" "$@" \
          --shard "$i/$SHARDS" --out "$out" > "$WORK/$GAME/$log-$i.log" 2>&1) &
      pids+=($!)
    done
    for p in "${pids[@]}"; do wait "$p" || { echo "a render shard failed -- see $WORK/$GAME/$log-*.log" >&2; exit 1; }; done
    tail -n 1 "$WORK/$GAME"/"$log"-*.log
  }
  render recog "$RENDERS" render "${SIZE[@]}"
  if [[ "$SCENES" -gt 0 ]]; then render recog-scenes "$RENDERS-scenes" render-scenes --count "$SCENES"; fi
fi

if want train; then
  say "train: $RUN for $HOURS h"
  RESUME=(); [[ -f "$RUNDIR/last.pt" ]] && RESUME=(--resume)
  # shellcheck disable=SC2086
  "$PY" "$HERE/train.py" --game "$GAME" --run "$RUN" --hours "$HOURS" --device "${DEVICE:-auto}" \
    --workers "${WORKERS:-8}" ${RESUME[@]+"${RESUME[@]}"} ${TRAIN_ARGS:-}
fi

if want bank; then
  say "bank"
  "$PY" "$HERE/bank.py" --game "$GAME" --run "$RUN" --device "${DEVICE:-auto}"
fi

if want eval; then
  say "eval: calibrate, score, pHash baseline"
  REAL_ARGS=(); [[ -n "${REAL:-}" ]] && REAL_ARGS=(--real "$REAL")
  "$PY" "$HERE/evaluate.py" --game "$GAME" --run "$RUN" --calibrate --device "${DEVICE:-auto}" ${REAL_ARGS[@]+"${REAL_ARGS[@]}"}
  # PHASH_LIMIT: crops per set for the baseline, whose brute-force search
  # grows with the database (MTG's is ~40x Riftbound's)
  (cd "$REPO" && bun "$HERE/phash_baseline.ts" --game "$GAME" --crops "$RUNDIR/eval-crops" --limit "${PHASH_LIMIT:-1000}")
  "$PY" "$HERE/evaluate.py" --game "$GAME" --run "$RUN" --report
fi

if want export; then
  say "export"
  EXP=(); [[ "${COREML:-0}" == 1 ]] && EXP+=(--coreml); [[ "${TFJS:-0}" == 1 ]] && EXP+=(--tfjs)
  "$PY" "$HERE/export.py" --game "$GAME" --run "$RUN" ${EXP[@]+"${EXP[@]}"}
  if [[ "${LITERT:-0}" == 1 ]]; then "$PY" "$HERE/export_litert.py" --game "$GAME" --run "$RUN"; fi
fi

say "done: $RUNDIR"
