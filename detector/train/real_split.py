#!/usr/bin/env python3
"""The fixed train/test split over the hand-labelled real frames.

The split is by SET, never by frame: frames inside one set are near-duplicates
(consecutive video frames, the same binder from two angles), so a random frame
split would leak the test set into training and report a fantasy score. The
seven test sets are frozen here so every eval and every dataset build agrees.

    train/.venv/bin/python train/real_split.py            # print the counts
    train/.venv/bin/python train/real_split.py --test-sets my-set other-set

Labels live in assets/real/labels/<set>/<frame>.json  (pixel corners, TL,TR,BR,BL)
and             assets/real/labels/<set>/<frame>.txt   (ultralytics pose lines)
Frames live in  assets/real/frames/<set>/<frame>.jpg
"""

from __future__ import annotations

import json
from pathlib import Path

from paths import LABELS_DIR, REAL_DIR  # noqa: F401  (re-exported for callers)

# Frozen. One set is one recording / one shoot; a set is wholly train or wholly
# test. Chosen to cover every capture kind: two broadcast games we never train
# on, three lorcana gameplay recordings, one phone shoot, one mobile binder.
# These name the maintainer's own labelled sets. With frames of your own, name
# your test sets instead: `real.test_sets` in a pipeline config (which passes
# --real-test-sets to prepare_dataset.py and --test-sets to eval_real.py).
TEST_SETS: frozenset[str] = frozenset(
    {
        "broadcast-mtg",
        "broadcast-pokemon",
        "lorcana_gameplay_new",
        "lorcana_gameplay_8",
        "lorcana_gameplay_3",
        "mobile-test-binder",
        "phone-IMG_7408-25MB",
    }
)

IMG_EXT = (".jpg", ".jpeg", ".png")

# What Frame.split reads; TEST_SETS unless main() is given --test-sets.
_test_sets: frozenset[str] = TEST_SETS


class Frame:
    """One labelled frame: its set, its image, its two label files, its quads."""

    __slots__ = ("set_name", "stem", "image", "json_path", "txt_path", "status", "cards")

    def __init__(self, set_name: str, stem: str, image: Path, json_path: Path, txt_path: Path,
                 status: str, cards: list[list[list[float]]]):
        self.set_name = set_name
        self.stem = stem
        self.image = image
        self.json_path = json_path
        self.txt_path = txt_path
        self.status = status
        self.cards = cards

    @property
    def key(self) -> str:
        return f"{self.set_name}/{self.image.name}"

    @property
    def split(self) -> str:
        return "test" if self.set_name in _test_sets else "train"

    def __repr__(self) -> str:  # pragma: no cover
        return f"<Frame {self.key} {self.status} n={len(self.cards)}>"


def find_image(set_name: str, stem: str) -> Path | None:
    for ext in IMG_EXT:
        p = REAL_DIR / set_name / f"{stem}{ext}"
        if p.exists():
            return p
    return None


def load_frames(labels_dir: Path | None = None, split: str = "all") -> list[Frame]:
    """Every labelled frame with status done/empty whose image exists on disk.

    `skipped` frames are dropped: the labeller could not decide what was a card
    in them, so they are neither ground truth nor training signal.
    """
    labels_dir = labels_dir or LABELS_DIR
    frames: list[Frame] = []
    for jf in sorted(labels_dir.glob("*/*.json")):
        set_name = jf.parent.name
        stem = jf.stem
        try:
            data = json.loads(jf.read_text())
        except (OSError, json.JSONDecodeError):
            continue
        status = str(data.get("status", ""))
        if status not in ("done", "empty"):
            continue
        img = find_image(set_name, stem)
        if img is None:
            continue
        cards = [c["corners"] for c in (data.get("cards") or []) if len(c.get("corners", [])) == 4]
        if status == "empty":
            cards = []
        frames.append(Frame(set_name, stem, img, jf, jf.with_suffix(".txt"), status, cards))
    if split != "all":
        frames = [f for f in frames if f.split == split]
    return frames


def summarise(frames: list[Frame]) -> dict:
    out: dict = {"train": {}, "test": {}}
    for split in ("train", "test"):
        sub = [f for f in frames if f.split == split]
        sets: dict[str, dict] = {}
        for f in sub:
            s = sets.setdefault(f.set_name, {"frames": 0, "done": 0, "empty": 0, "instances": 0})
            s["frames"] += 1
            s[f.status] += 1
            s["instances"] += len(f.cards)
        out[split] = {
            "sets": sets,
            "frames": len(sub),
            "done": sum(1 for f in sub if f.status == "done"),
            "empty": sum(1 for f in sub if f.status == "empty"),
            "instances": sum(len(f.cards) for f in sub),
        }
    return out


def main() -> int:
    import argparse

    global _test_sets
    ap = argparse.ArgumentParser(description="Print the real train/test split.")
    ap.add_argument("--test-sets", nargs="+", default=None, metavar="SET",
                    help="the test sets (default: the frozen TEST_SETS); `real.test_sets` in a config")
    args = ap.parse_args()
    if args.test_sets:
        _test_sets = frozenset(args.test_sets)
    frames = load_frames()
    summary = summarise(frames)
    missing = sorted(_test_sets - {f.set_name for f in frames})
    for split in ("train", "test"):
        s = summary[split]
        print(f"== {split.upper()}  {len(s['sets'])} sets, {s['frames']} frames "
              f"({s['done']} done / {s['empty']} empty), {s['instances']} instances")
        print(f"   {'set':<28}{'frames':>8}{'done':>7}{'empty':>7}{'inst':>7}")
        for name in sorted(s["sets"]):
            v = s["sets"][name]
            print(f"   {name:<28}{v['frames']:>8}{v['done']:>7}{v['empty']:>7}{v['instances']:>7}")
        print()
    total = summary["train"]["frames"] + summary["test"]["frames"]
    print(f"total labelled frames: {total}, instances: "
          f"{summary['train']['instances'] + summary['test']['instances']}")
    if missing:
        print(f"!! test sets with no labelled frame on disk: {', '.join(missing)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
