#!/usr/bin/env bash
# Move the assets that cannot be downloaded to another machine, as one file.
#
#   bash scripts/pack-assets.sh                       # -> card-detector-assets-<date>.tar.gz
#   bash scripts/pack-assets.sh --out /tmp/a.tar.gz
#   bash scripts/pack-assets.sh --with-cards          # include assets/cards too (big)
#   bash scripts/pack-assets.sh --unpack <file>       # on the other machine
#
# WHAT IT PACKS, and why not everything: card art is the one input every game
# publishes, so `bun run cards` fetches it on the far side and it stays out of
# the tarball by default (--with-cards overrides). What no API can give you back
# is the rest:
#
#   real/frames/    broadcast and gameplay frames, one directory per recording
#   real/labels/    the hand-drawn quads (the label tool writes them)
#   backgrounds/    photos used as playmat prints, posters and blurred backdrops
#   card-back.jpg   the one card back drawn on every face-down card
#   foil-masks/     greyscale sheen masks, named to match a card exactly
#   surfaces/       generated oak/fabric/coast textures (procedural without them)
#
# ~110 MB without cards. Verify it landed intact with `bun run doctor` on the
# far side: it counts every one of these.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ASSETS="${CARD_DETECTOR_ASSETS:-$ROOT/assets}"

OUT="$ROOT/card-detector-assets-$(date +%Y%m%d).tar.gz"
WITH_CARDS=0
UNPACK=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --with-cards) WITH_CARDS=1; shift ;;
    --unpack) UNPACK="$2"; shift 2 ;;
    -h|--help) sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ -n "$UNPACK" ]]; then
  [[ -f "$UNPACK" ]] || { echo "no such file: $UNPACK" >&2; exit 1; }
  mkdir -p "$ASSETS"
  # -k: never clobber an asset that is already here. Re-unpacking a tarball
  # must not silently replace a label you corrected on this machine.
  tar -xzkf "$UNPACK" -C "$ASSETS" 2>/dev/null || true
  echo "unpacked into $ASSETS (existing files kept)"
  echo "next: bun run doctor"
  exit 0
fi

cd "$ASSETS"
PARTS=()
for p in README.md card-back.jpg backgrounds foil-masks surfaces real; do
  [[ -e "$p" ]] && PARTS+=("$p")
done
[[ "$WITH_CARDS" == 1 && -d cards ]] && PARTS+=(cards)
[[ ${#PARTS[@]} -gt 0 ]] || { echo "nothing to pack under $ASSETS" >&2; exit 1; }

echo "packing from $ASSETS: ${PARTS[*]}"
# COPYFILE_DISABLE keeps macOS from writing ._ AppleDouble twins into the
# tarball, which land on Linux as files the renderer then tries to decode.
COPYFILE_DISABLE=1 tar --exclude '.DS_Store' --exclude '._*' -czf "$OUT" "${PARTS[@]}"

SIZE=$(du -h "$OUT" | cut -f1)
cat <<EOF

$OUT  ($SIZE)

Move it, then on the other machine:

  scp $OUT <host>:~/
  # there:
  bash scripts/pack-assets.sh --unpack ~/$(basename "$OUT")
  bun run cards --per-game 1500      # card art, from each game's public source
  bun run doctor
EOF
