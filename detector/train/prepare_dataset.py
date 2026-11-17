#!/usr/bin/env python3
"""Convert card-synth renderer output into ultralytics pose + seg datasets.

Renderer output layout (data/renders/<name>):

    <out>/images/000000.jpg
    <out>/labels-pose/000000.txt     cls cx cy w h (kx ky vis) x4   -> 17 numbers
    <out>/labels-seg/000000.txt      cls x1 y1 x2 y2 ...            -> >= 7 numbers
    <out>/labels-obb/000000.txt      (not consumed here)
    <out>/meta/000000.json

Result:

    data/datasets/<name>/pose/{images,labels}/{train,val}   + data.yaml
    data/datasets/<name>/seg/{images,labels}/{train,val}    + data.yaml

Images are hardlinked (falling back to a copy across filesystems), so a dataset
costs no extra disk. The train/val split is 90/10, decided by a sha1 of the
sample id, so it is stable across reruns and across machines.

Label validation, per line:
  * pose  -> exactly 17 numbers, class 0, bbox strictly inside [0, 1]
  * seg   -> >= 7 numbers, even coordinate count (>= 3 points), all in [0, 1]
Bad lines are skipped and counted. Pose keypoints are allowed outside the frame
by the renderer (a corner behind the table edge), but ultralytics rejects the
*whole image* when any label value is negative or a keypoint exceeds 1, so
out-of-frame keypoints are clamped into [0, 1] instead of thrown away; far-out
ones (> 0.5 outside) also get their visibility flag forced to 0.

Real frames (--real):

The hand-labelled frames under assets/real/labels are merged in on top of the
synthetic ones, split by SET according to train/real_split.py (never by frame:
frames inside one recording are near-duplicates and a frame split would leak).

  * the TRAIN sets go into images/train, hardlinked `--real-oversample` times
    under distinct names, so a hundred real frames actually weigh something
    against fifty thousand renders;
  * the TEST sets go ONLY into a val-real/ tree that `data-realval.yaml` points
    at on its own. images/val stays purely synthetic, because that is the set
    ultralytics selects best.pt on: a real test frame in there would choose the
    checkpoint on the held-out split and flatter every number downstream. One
    run still reports both -- "is it still good at synthetic" from data.yaml and
    "is it good at the thing we care about" from data-realval.yaml;
  * a frame labelled `empty` is kept with an empty label file. It is a real
    negative -- a table of face-down stacks the model must not call a card.
    Intentional empty synthetic labels are retained for the same reason.

Seg labels for real frames are the four corners as a polygon, taken from the
same pose .txt so the two tasks can never disagree about where a card is.

Usage:
    python train/prepare_dataset.py <render-dir> [<render-dir> ...] --name run1000
    python train/prepare_dataset.py data/renders/run1000 --name run1000 --tasks pose seg
    python train/prepare_dataset.py data/renders/my-run --name my-run-real --real
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from collections import Counter
from pathlib import Path

from paths import REAL_DIR, DATASETS, LABELS_DIR
from real_split import TEST_SETS, load_frames

TASKS = ("pose", "seg")
LABEL_DIR = {"pose": "labels-pose", "seg": "labels-seg"}
VAL_PERCENT = 10  # 90/10 split
CLAMP_SLACK = 0.5  # keypoints further out than this lose their visibility flag


def is_val(sample_id: str) -> bool:
    digest = hashlib.sha1(sample_id.encode("utf-8")).hexdigest()
    return int(digest[:8], 16) % 100 < VAL_PERCENT


def link_or_copy(src: Path, dst: Path) -> None:
    if dst.exists():
        dst.unlink()
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def fmt(v: float) -> str:
    return f"{v:.6f}"


def clean_pose_line(parts: list[str], stats: Counter) -> str | None:
    if len(parts) != 17:
        stats["pose_bad_arity"] += 1
        return None
    try:
        nums = [float(p) for p in parts]
    except ValueError:
        stats["pose_unparseable"] += 1
        return None
    cls = int(nums[0])
    if cls != 0:
        stats["pose_bad_class"] += 1
        return None
    cx, cy, w, h = nums[1:5]
    if not all(0.0 <= v <= 1.0 for v in (cx, cy, w, h)):
        stats["pose_bbox_out_of_range"] += 1
        return None
    if w <= 0.0 or h <= 0.0:
        stats["pose_degenerate_bbox"] += 1
        return None

    out = ["0", fmt(cx), fmt(cy), fmt(w), fmt(h)]
    clamped = False
    for i in range(4):
        kx, ky, vis = nums[5 + i * 3 : 8 + i * 3]
        far = (
            kx < -CLAMP_SLACK
            or ky < -CLAMP_SLACK
            or kx > 1.0 + CLAMP_SLACK
            or ky > 1.0 + CLAMP_SLACK
        )
        if not (0.0 <= kx <= 1.0 and 0.0 <= ky <= 1.0):
            clamped = True
            kx = min(max(kx, 0.0), 1.0)
            ky = min(max(ky, 0.0), 1.0)
        v = int(vis)
        if far:
            v = 0
        if v not in (0, 1, 2):
            stats["pose_bad_visibility"] += 1
            return None
        out += [fmt(kx), fmt(ky), str(v)]
    if clamped:
        stats["pose_kpts_clamped"] += 1
    return " ".join(out)


def clean_seg_line(parts: list[str], stats: Counter) -> str | None:
    if len(parts) < 7:
        stats["seg_too_short"] += 1
        return None
    try:
        nums = [float(p) for p in parts]
    except ValueError:
        stats["seg_unparseable"] += 1
        return None
    if int(nums[0]) != 0:
        stats["seg_bad_class"] += 1
        return None
    coords = nums[1:]
    if len(coords) % 2 != 0 or len(coords) < 6:
        stats["seg_bad_arity"] += 1
        return None
    if not all(0.0 <= v <= 1.0 for v in coords):
        stats["seg_out_of_range"] += 1
        return None
    xs = coords[0::2]
    ys = coords[1::2]
    if max(xs) - min(xs) <= 0.0 or max(ys) - min(ys) <= 0.0:
        stats["seg_degenerate_polygon"] += 1
        return None
    return " ".join(["0"] + [fmt(v) for v in coords])


CLEANERS = {"pose": clean_pose_line, "seg": clean_seg_line}


def seg_line_from_pose(parts: list[str], stats: Counter) -> str | None:
    """The four keypoints of a pose line, as a segmentation polygon.

    Real labels only carry the quad, so the polygon *is* the quad; deriving it
    from the cleaned pose line keeps the two tasks bit-identical about where a
    card is, and reuses the pose validator instead of a second one.
    """
    cleaned = clean_pose_line(parts, stats)
    if cleaned is None:
        return None
    nums = cleaned.split()
    coords: list[str] = []
    for i in range(4):
        coords += [nums[5 + i * 3], nums[6 + i * 3]]
    xs = [float(c) for c in coords[0::2]]
    ys = [float(c) for c in coords[1::2]]
    if max(xs) - min(xs) <= 0.0 or max(ys) - min(ys) <= 0.0:
        stats["seg_degenerate_polygon"] += 1
        return None
    return " ".join(["0"] + coords)


REAL_CLEANERS = {"pose": clean_pose_line, "seg": seg_line_from_pose}


def merge_real(dest_root: Path, tasks: list[str], labels_dir: Path, oversample: int,
               test_sets: frozenset[str], stats: Counter) -> Counter:
    """Merge the hand-labelled real frames into an already-built dataset."""
    s: Counter = Counter()
    frames = load_frames(labels_dir)
    if not frames:
        # Distinguish the two ways this happens, because they need opposite
        # fixes and a clone hits the second one every time: the hand labels are
        # committed to git and the broadcast frames they point at are not, so
        # `load_frames` silently drops every label whose image is absent.
        label_files = len(list(labels_dir.glob("*/*.json")))
        if label_files:
            print(f"!! {label_files} label file(s) under {labels_dir}, but none of the images "
                  f"they name exist under {REAL_DIR}", file=sys.stderr)
            print("   The labels are in git; the frames are not. Copy them over "
                  "(scripts/pack-assets.sh) or cut your own (bun run frames).", file=sys.stderr)
        else:
            print(f"!! no labelled real frames under {labels_dir}", file=sys.stderr)
        print("   Continuing with synthetic frames only -- eval has nothing to score.",
              file=sys.stderr)
        return s

    for task in tasks:
        (dest_root / task / "images" / "val-real").mkdir(parents=True, exist_ok=True)
        (dest_root / task / "labels" / "val-real").mkdir(parents=True, exist_ok=True)

    for f in frames:
        split = "test" if f.set_name in test_sets else "train"
        s[f"real_frames_{split}"] += 1
        if not f.cards:
            # `empty`, or `done` with nothing face-up: a real negative either way.
            s["real_frames_negative"] += 1
        if not f.txt_path.exists():
            s["real_txt_missing"] += 1
            continue
        base = f"real-{f.set_name}-{f.stem}"

        for task in tasks:
            cleaner = REAL_CLEANERS[task]
            kept: list[str] = []
            for raw in f.txt_path.read_text().splitlines():
                raw = raw.strip()
                if not raw:
                    continue
                s[f"real_{task}_lines_total"] += 1
                line = cleaner(raw.split(), s)
                if line is None:
                    s[f"real_{task}_lines_skipped"] += 1
                else:
                    kept.append(line)
            if not kept and f.cards:
                # The frame has labelled cards but every line failed validation:
                # that is a broken label, not a negative. Drop it.
                s[f"real_{task}_images_dropped"] += 1
                continue

            body = ("\n".join(kept) + "\n") if kept else ""
            targets: list[tuple[str, str]] = []
            if split == "train":
                targets = [("train", f"{base}-{k}") for k in range(oversample)]
            else:
                # val-real ONLY. images/val drives checkpoint selection during
                # training, so a test frame in it would pick best.pt on the
                # held-out split and report a score the model did not earn.
                targets = [("val-real", base)]
            for dst_split, name in targets:
                link_or_copy(f.image, dest_root / task / "images" / dst_split / f"{name}{f.image.suffix}")
                (dest_root / task / "labels" / dst_split / f"{name}.txt").write_text(body)
                s[f"real_{task}_{dst_split}"] += 1
            s[f"real_{task}_instances_{split}"] += len(kept) * (oversample if split == "train" else 1)
    stats.update(s)
    return s


def write_data_yaml(root: Path, task: str, val: str = "images/val", name: str = "data.yaml") -> Path:
    lines = [
        f"# generated by train/prepare_dataset.py -- do not edit by hand",
        f"path: {root}",
        "train: images/train",
        f"val: {val}",
        "nc: 1",
        "names:",
        "  0: card",
    ]
    if task == "pose":
        # flip_idx intentionally omitted: fliplr is 0 in the recipe, and a
        # mirrored card is a different card (text reads backwards).
        lines += ["kpt_shape: [4, 3]", "task: pose"]
    else:
        lines += ["task: segment"]
    path = root / name
    path.write_text("\n".join(lines) + "\n")
    return path


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("sources", nargs="+", type=Path, help="renderer output dirs")
    ap.add_argument("--name", required=True, help="dataset name under data/datasets/")
    ap.add_argument("--tasks", nargs="+", default=list(TASKS), choices=list(TASKS))
    ap.add_argument(
        "--data-root",
        type=Path,
        default=DATASETS,
        help="where datasets are written (default data/datasets)",
    )
    ap.add_argument("--clean", action="store_true", help="wipe the dataset dir first")
    ap.add_argument("--real", type=Path, nargs="?", const=LABELS_DIR, default=None,
                    help="merge the hand-labelled real frames in "
                         "(bare flag = assets/real/labels)")
    ap.add_argument("--real-oversample", type=int, default=6, metavar="N",
                    help="copies of each real TRAIN frame in images/train (default 6)")
    ap.add_argument("--real-test-sets", nargs="+", default=sorted(TEST_SETS), metavar="SET",
                    help="sets held out to val (default: the fixed split in real_split.py)")
    args = ap.parse_args()
    if args.real_oversample < 1:
        ap.error("--real-oversample must be >= 1")

    if args.name in {".", ".."} or not re.fullmatch(r"[A-Za-z0-9._-]+", args.name):
        ap.error("--name must be a plain dataset name, not a path, . or ..")
    data_root = args.data_root.resolve()
    dest_root = (data_root / args.name).resolve()
    # Resolve symlinks as well: a valid-looking name can still escape data_root.
    if dest_root == data_root or not dest_root.is_relative_to(data_root):
        ap.error("dataset destination must stay inside --data-root")
    if args.clean and dest_root.exists():
        shutil.rmtree(dest_root)

    for task in args.tasks:
        for kind in ("images", "labels"):
            for split in ("train", "val"):
                (dest_root / task / kind / split).mkdir(parents=True, exist_ok=True)

    stats: Counter = Counter()
    per_source: dict[str, Counter] = {}

    for source in args.sources:
        source = source.resolve()
        if not (source / "images").is_dir():
            print(f"!! {source} has no images/ -- skipped", file=sys.stderr)
            stats["sources_skipped"] += 1
            continue
        s = Counter()
        per_source[source.name] = s
        images = sorted(p for p in (source / "images").iterdir() if p.suffix.lower() in {".jpg", ".jpeg", ".png"})
        for img in images:
            stem = img.stem
            sample_id = f"{source.name}-{stem}"
            split = "val" if is_val(sample_id) else "train"
            s["images_seen"] += 1

            for task in args.tasks:
                src_label = source / LABEL_DIR[task] / f"{stem}.txt"
                if not src_label.exists():
                    s[f"{task}_label_missing"] += 1
                    continue
                cleaner = CLEANERS[task]
                kept: list[str] = []
                raw_lines = [line.strip() for line in src_label.read_text().splitlines() if line.strip()]
                for raw in raw_lines:
                    raw = raw.strip()
                    if not raw:
                        continue
                    s[f"{task}_lines_total"] += 1
                    cleaned = cleaner(raw.split(), s)
                    if cleaned is None:
                        s[f"{task}_lines_skipped"] += 1
                    else:
                        kept.append(cleaned)
                if not kept:
                    if raw_lines:
                        # Invalid annotations must never turn a visible card
                        # into a negative example just because validation failed.
                        s[f"{task}_images_invalid"] += 1
                        continue
                    s[f"{task}_images_empty"] += 1
                dst_img = dest_root / task / "images" / split / f"{sample_id}{img.suffix}"
                dst_lbl = dest_root / task / "labels" / split / f"{sample_id}.txt"
                link_or_copy(img, dst_img)
                dst_lbl.write_text("\n".join(kept) + ("\n" if kept else ""))
                s[f"{task}_images_written"] += 1
                s[f"{task}_{split}"] += 1
                s[f"{task}_instances"] += len(kept)
        stats.update(s)

    real_stats: Counter = Counter()
    if args.real:
        real_stats = merge_real(dest_root, list(args.tasks), args.real.resolve(),
                                args.real_oversample, frozenset(args.real_test_sets), stats)

    yamls = {task: write_data_yaml(dest_root / task, task) for task in args.tasks}
    if args.real:
        for task in args.tasks:
            yamls[f"{task} (real val)"] = write_data_yaml(
                dest_root / task, task, val="images/val-real", name="data-realval.yaml")

    manifest = {
        "name": args.name,
        "sources": [str(p.resolve()) for p in args.sources],
        "tasks": args.tasks,
        "val_percent": VAL_PERCENT,
        "real": str(args.real.resolve()) if args.real else None,
        "real_oversample": args.real_oversample if args.real else None,
        "real_test_sets": sorted(args.real_test_sets) if args.real else None,
        "real_stats": dict(real_stats),
        "stats": dict(stats),
        "per_source": {k: dict(v) for k, v in per_source.items()},
    }
    (dest_root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")

    print(f"dataset: {dest_root}")
    for name, s in per_source.items():
        print(f"  source {name}: {s['images_seen']} images")
    print()
    header = f"{'metric':<28}" + "".join(f"{t:>12}" for t in args.tasks)
    print(header)
    print("-" * len(header))
    rows = [
        "images_written",
        "train",
        "val",
        "instances",
        "lines_total",
        "lines_skipped",
        "images_empty",
        "images_invalid",
        "label_missing",
        "kpts_clamped",
    ]
    for row in rows:
        vals = []
        for task in args.tasks:
            key = f"{task}_{row}" if row != "kpts_clamped" else "pose_kpts_clamped"
            if row == "kpts_clamped" and task != "pose":
                vals.append("-")
            else:
                vals.append(str(stats.get(key, 0)))
        if all(v in ("0", "-") for v in vals):
            continue
        print(f"{row:<28}" + "".join(f"{v:>12}" for v in vals))
    skips = {k: v for k, v in stats.items() if any(
        k.endswith(suffix) for suffix in (
            "_bad_arity", "_unparseable", "_bad_class", "_bbox_out_of_range",
            "_degenerate_bbox", "_bad_visibility", "_too_short", "_out_of_range",
            "_degenerate_polygon",
        )
    )}
    if skips:
        print("\nskip reasons:")
        for k in sorted(skips):
            print(f"  {k:<32}{skips[k]}")
    if args.real:
        print(f"\nreal frames merged from {args.real} (oversample x{args.real_oversample}):")
        print(f"  frames: {real_stats['real_frames_train']} train-split, "
              f"{real_stats['real_frames_test']} test-split "
              f"({real_stats['real_frames_negative']} with no cards, kept as negatives)")
        for task in args.tasks:
            print(f"  {task}: {real_stats[f'real_{task}_train']} images -> train "
                  f"({real_stats[f'real_{task}_instances_train']} instances), "
                  f"{real_stats[f'real_{task}_val-real']} -> val-real "
                  f"({real_stats[f'real_{task}_instances_test']} instances), "
                  f"{real_stats[f'real_{task}_lines_skipped']} lines skipped, "
                  f"{real_stats[f'real_{task}_images_dropped']} images dropped")
        for task in args.tasks:
            # val-real only exists once a real frame has landed in it, and it
            # never does when the labels have no images -- count, do not assume.
            def on_disk(split: str) -> int:
                d = dest_root / task / "images" / split
                return len(list(d.iterdir())) if d.is_dir() else 0
            print(f"  {task} totals on disk: train {on_disk('train')}, "
                  f"val {on_disk('val')}, val-real {on_disk('val-real')}")

    print("\ndata.yaml:")
    for task, path in yamls.items():
        print(f"  {task}: {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
