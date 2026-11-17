#!/usr/bin/env bash
# From `git clone` to a trained model, on a machine that has nothing installed.
#
#   bash scripts/bootstrap.sh                 # toolchain, deps, 300 cards/game, doctor
#   bash scripts/bootstrap.sh --per-game 1500 # more card art (~10k images, ~1 GB)
#   bash scripts/bootstrap.sh --no-cards      # skip the download (you are rsyncing assets/)
#   bash scripts/bootstrap.sh --smoke         # ...and then prove the chain end to end
#
# It installs bun and uv if they are missing -- that is the whole point of a
# bootstrap -- using each project's own published installer. Everything else it
# does is `bun run <something>` you could have typed yourself, and every step is
# skipped when it is already done, so re-running this is safe and cheap.
#
# What it deliberately does NOT do: train anything, or fetch the real frames.
# Those are the two expensive, machine-specific decisions and they stay yours.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PER_GAME=300
CARDS=1
SMOKE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --per-game) PER_GAME="$2"; shift 2 ;;
    --no-cards) CARDS=0; shift ;;
    --smoke) SMOKE=1; shift ;;
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

# ---------------------------------------------------------------- toolchain --
if ! command -v bun >/dev/null 2>&1; then
  say "installing bun (https://bun.sh)"
  curl -fsSL https://bun.sh/install | bash
  # The installer appends to a shell rc file that this non-interactive shell
  # never sourced, so put it on PATH here as well.
  export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
  export PATH="$BUN_INSTALL/bin:$PATH"
fi
command -v bun >/dev/null 2>&1 || { echo "bun is still not on PATH -- open a new shell and re-run" >&2; exit 1; }
echo "bun $(bun --version)"

if ! command -v uv >/dev/null 2>&1; then
  say "installing uv (https://docs.astral.sh/uv/)"
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
fi
command -v uv >/dev/null 2>&1 || { echo "uv is still not on PATH -- open a new shell and re-run" >&2; exit 1; }
echo "$(uv --version)"

# --------------------------------------------------------------------- deps --
# bun deps, the python venv (uv), chromium, and the base YOLO26 checkpoints.
say "bun run setup"
bun run setup

# ------------------------------------------------------------------- inputs --
# Card art is the one input that can be downloaded rather than supplied: every
# game publishes it. Backgrounds, the card back and the real frames cannot be,
# and the renderer degrades gracefully without them (procedural surfaces, no
# real-frame training, no eval). See assets/README.md.
if [[ "$CARDS" == 1 ]]; then
  say "bun run cards --per-game $PER_GAME"
  bun run cards --per-game "$PER_GAME"
fi

# ------------------------------------------------------------------- verify --
# The doctor is the contract: it exits non-zero when something REQUIRED is
# missing, so this script's exit code means "this machine can run the pipeline".
say "bun run doctor"
set +e
bun run doctor
DOCTOR=$?
set -e

if [[ "$SMOKE" == 1 && "$DOCTOR" == 0 ]]; then
  say "bun run pipeline configs/smoke.yaml"
  bun run pipeline configs/smoke.yaml
fi

echo
if [[ "$DOCTOR" != 0 ]]; then
  cat <<'EOF'
The doctor found something blocking -- read its "blocking:" list above. The two
usual ones on a fresh machine:

  assets/cards empty      bun run cards --per-game 300
  torch device says cpu   on NVIDIA, the CPU wheel got installed. Reinstall the
                          CUDA one, then re-run setup:
                            VIRTUAL_ENV=train/.venv uv pip install --force-reinstall \
                              --index-url https://download.pytorch.org/whl/cu128 torch torchvision
EOF
  exit "$DOCTOR"
fi

cat <<'EOF'
Ready. Next:

  bun run pipeline configs/smoke.yaml          ~2 min on CPU -- proves the whole chain
  bun run pipeline configs/gpu-8gb.yaml        one 8 GB NVIDIA card, ~6-9 h
  bun run pipeline configs/gpu-24gb.yaml       one 24 GB NVIDIA card, ~6-9 h
  bun run pipeline configs/multi-gpu.yaml      two 32 GB cards, ~one night
  bun run pipeline configs/apple-silicon.yaml  Apple silicon, time-boxed to 8 h

dist/<run>/ is the result: best.pt, best.onnx, model.tflite, metrics.md.

Eval needs real frames and their hand labels under assets/real/ (see
assets/README.md). Without them the pipeline still trains and exports, and
skips eval with a message. Copy them from a machine that has them
(scripts/pack-assets.sh), or cut your own with `bun run frames <clips-dir>`
and label them with `bun run label`.
EOF
