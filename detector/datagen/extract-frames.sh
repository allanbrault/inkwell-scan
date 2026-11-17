#!/usr/bin/env bash
# Turn video clips into a real-frame evaluation set.
#
#   datagen/extract-frames.sh <clips-dir> [<clips-dir> ...] [--every 2] [--max 40] [--force]
#
# One frame every N seconds (default 2), at most M per clip (default 40), full
# resolution, into assets/real/frames/<clip-name>/0001.jpg -- which is exactly
# where the label tool, prepare_dataset.py and eval_real.py look for frames.
#
# Already-populated set dirs are skipped unless --force is passed, so this is
# safe to re-run after dropping one more clip into the directory.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT="${CARD_DETECTOR_ASSETS:-$ROOT/assets}/real/frames"
EVERY=2
MAX=40
FORCE=0
PREFIX=""
DIRS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --every) EVERY="$2"; shift 2 ;;
    --max) MAX="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --out) OUT="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) DIRS+=("$1"); shift ;;
  esac
done

[[ ${#DIRS[@]} -gt 0 ]] || { echo "usage: datagen/extract-frames.sh <clips-dir> [...] [--every 2] [--max 40]" >&2; exit 2; }
command -v ffmpeg >/dev/null || { echo "ffmpeg not found (brew install ffmpeg / apt-get install ffmpeg)" >&2; exit 1; }
mkdir -p "$OUT"

ROWS=()

extract() {  # video
  local video="$1" base name dir existing n res
  base="$(basename "$video")"; name="${base%.*}"
  dir="$OUT/${PREFIX}${name}"
  existing=0
  [[ -d "$dir" ]] && existing="$(find "$dir" -name '*.jpg' | wc -l | tr -d ' ')"
  if [[ "$existing" -gt 0 && "$FORCE" -eq 0 ]]; then
    ROWS+=("${PREFIX}${name}|$existing|cached|-"); return
  fi
  rm -rf "$dir"; mkdir -p "$dir"
  res="$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=s=x:p=0 "$video" 2>/dev/null | head -1)"
  ffmpeg -nostdin -hide_banner -loglevel error -y -i "$video" \
    -vf "fps=1/$EVERY" -frames:v "$MAX" -q:v 2 "$dir/%04d.jpg" </dev/null
  n="$(find "$dir" -name '*.jpg' | wc -l | tr -d ' ')"
  if [[ "$n" -eq 0 ]]; then rmdir "$dir" 2>/dev/null; ROWS+=("${PREFIX}${name}|0|FAILED|${res:-?}")
  else ROWS+=("${PREFIX}${name}|$n|extracted|${res:-?}"); fi
}

for d in "${DIRS[@]}"; do
  if [[ -f "$d" ]]; then extract "$d"; continue; fi
  [[ -d "$d" ]] || { echo "skip missing $d" >&2; continue; }
  while IFS= read -r video; do extract "$video"; done \
    < <(find "$d" -maxdepth 1 \( -name '*.mp4' -o -name '*.mov' -o -name '*.mkv' \) | sort)
done

echo
printf '%-34s %8s %12s %12s\n' "set" "frames" "how" "resolution"
printf '%-34s %8s %12s %12s\n' "----------------------------------" "--------" "------------" "------------"
total=0
for r in "${ROWS[@]}"; do
  IFS='|' read -r name n how res <<<"$r"
  printf '%-34s %8s %12s %12s\n' "$name" "$n" "$how" "$res"
  total=$((total + n))
done
printf '%-34s %8s\n' "TOTAL" "$total"
echo
echo "frames in $OUT"
echo "label them with: bun run label"
