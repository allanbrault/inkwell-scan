#!/usr/bin/env python3
"""Side-by-side contact sheets for two prediction runs.

    python train/compare_sheets.py <evalA> <evalB> --out <dir> [--sets 'lorcana*']

Both arguments are `predict_sheet.py --out` directories (they hold
`annotated/<set>/<frame>.jpg` and `summary.json`). For every frame present in
*both*, one pair is drawn -- A on the left, B on the right, each half labelled
with its eval dir name and that set's detection rate from summary.json -- and
eight pairs are assembled per sheet:

    <out>/<set>-01.jpg      8 pairs, A|B, captioned
    <out>/summary.md        per-set mean detections for A and B, plus the delta

Per-frame counts are not in summary.json (predict_sheet aggregates per set), so
the half labels carry the set's mean/total; the sheet is for eyeballing what
changed, and summary.md is the number.

    train/compare_sheets.py train/eval/baseline-seg-640 train/eval/set-b-seg-640 \
        --out train/eval/cmp-baseline-vs-setb --sets 'lorcana*'
"""

from __future__ import annotations

import argparse
import fnmatch
import json
from pathlib import Path

import cv2
import numpy as np

IMG_EXT = {".jpg", ".jpeg", ".png"}
PAIRS_PER_SHEET = 8
PAIR_COLS = 2  # pairs per sheet row -> 4 rows of 2 pairs
TILE_W = 400
LABEL_H = 24
HEADER_H = 38
BG = (18, 18, 18)
STRIP_A = (40, 60, 90)
STRIP_B = (40, 90, 60)
TEXT = (240, 240, 240)
DIVIDER = (90, 90, 90)


def load_summary(root: Path) -> dict:
    path = root / "summary.json"
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text()).get("sets", {})
    except json.JSONDecodeError:
        return {}


def frames_of(root: Path, set_name: str) -> dict[str, Path]:
    d = root / "annotated" / set_name
    if not d.is_dir():
        return {}
    return {f.stem: f for f in sorted(d.iterdir()) if f.suffix.lower() in IMG_EXT}


def set_names(root: Path) -> set[str]:
    d = root / "annotated"
    return {p.name for p in d.iterdir() if p.is_dir()} if d.is_dir() else set()


def labelled_tile(img: np.ndarray, label: str, color: tuple[int, int, int]) -> np.ndarray:
    h, w = img.shape[:2]
    scale = TILE_W / w
    tile = cv2.resize(img, (TILE_W, max(1, int(round(h * scale)))), interpolation=cv2.INTER_AREA)
    strip = np.zeros((LABEL_H, TILE_W, 3), np.uint8)
    strip[:] = color
    cv2.putText(strip, label[:58], (5, 17), cv2.FONT_HERSHEY_SIMPLEX, 0.42, TEXT, 1, cv2.LINE_AA)
    return np.vstack([strip, tile])


def make_pair(img_a: np.ndarray, img_b: np.ndarray, frame: str,
              label_a: str, label_b: str) -> np.ndarray:
    a = labelled_tile(img_a, f"A {label_a}", STRIP_A)
    b = labelled_tile(img_b, f"B {label_b}", STRIP_B)
    h = max(a.shape[0], b.shape[0])
    canvas = np.zeros((h + LABEL_H, TILE_W * 2 + 3, 3), np.uint8)
    canvas[:] = BG
    canvas[: a.shape[0], : TILE_W] = a
    canvas[: b.shape[0], TILE_W + 3 :] = b
    canvas[:h, TILE_W : TILE_W + 3] = DIVIDER
    cv2.putText(canvas, frame[:40], (5, h + LABEL_H - 7),
                cv2.FONT_HERSHEY_SIMPLEX, 0.45, TEXT, 1, cv2.LINE_AA)
    return canvas


def make_sheet(pairs: list[np.ndarray], header: str) -> np.ndarray:
    rows = (len(pairs) + PAIR_COLS - 1) // PAIR_COLS
    ph = max(p.shape[0] for p in pairs)
    pw = max(p.shape[1] for p in pairs)
    sheet = np.zeros((HEADER_H + rows * ph, PAIR_COLS * pw, 3), np.uint8)
    sheet[:] = BG
    cv2.putText(sheet, header, (10, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.66, TEXT, 2, cv2.LINE_AA)
    for i, p in enumerate(pairs):
        r, c = divmod(i, PAIR_COLS)
        y, x = HEADER_H + r * ph, c * pw
        sheet[y : y + p.shape[0], x : x + p.shape[1]] = p
    return sheet


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("eval_a", type=Path)
    ap.add_argument("eval_b", type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--sets", default="*", help="glob over set names (default all)")
    ap.add_argument("--max-per-set", type=int, default=0, help="0 = every shared frame")
    args = ap.parse_args()

    a_root, b_root = args.eval_a.resolve(), args.eval_b.resolve()
    for root in (a_root, b_root):
        if not (root / "annotated").is_dir():
            print(f"!! {root} has no annotated/ -- is it a predict_sheet --out dir?")
            return 1
    name_a, name_b = a_root.name, b_root.name
    sum_a, sum_b = load_summary(a_root), load_summary(b_root)

    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)

    shared_sets = sorted(s for s in (set_names(a_root) & set_names(b_root))
                         if fnmatch.fnmatch(s, args.sets))
    only_a = sorted(set_names(a_root) - set_names(b_root))
    only_b = sorted(set_names(b_root) - set_names(a_root))
    if not shared_sets:
        print("no sets in common")
        return 1

    rows: list[tuple[str, int, float, float]] = []
    sheets_written = 0

    for set_name in shared_sets:
        fa, fb = frames_of(a_root, set_name), frames_of(b_root, set_name)
        shared = sorted(fa.keys() & fb.keys())
        if args.max_per_set:
            shared = shared[: args.max_per_set]
        if not shared:
            print(f"{set_name}: no frames in common -- skipped")
            continue

        sa, sb = sum_a.get(set_name, {}), sum_b.get(set_name, {})
        mean_a = float(sa.get("mean_per_frame", 0.0))
        mean_b = float(sb.get("mean_per_frame", 0.0))
        label_a = f"{name_a}  {mean_a:.2f} det/frame ({sa.get('detections', '?')} in set)"
        label_b = f"{name_b}  {mean_b:.2f} det/frame ({sb.get('detections', '?')} in set)"

        pairs: list[np.ndarray] = []
        sheet_i = 1
        for frame in shared:
            img_a, img_b = cv2.imread(str(fa[frame])), cv2.imread(str(fb[frame]))
            if img_a is None or img_b is None:
                continue
            pairs.append(make_pair(img_a, img_b, frame, label_a, label_b))
            if len(pairs) == PAIRS_PER_SHEET:
                header = f"{set_name} [{sheet_i}]   A={name_a} (left)  vs  B={name_b} (right)"
                cv2.imwrite(str(out / f"{set_name}-{sheet_i:02d}.jpg"),
                            make_sheet(pairs, header), [cv2.IMWRITE_JPEG_QUALITY, 85])
                sheets_written += 1
                pairs = []
                sheet_i += 1
        if pairs:
            header = f"{set_name} [{sheet_i}]   A={name_a} (left)  vs  B={name_b} (right)"
            cv2.imwrite(str(out / f"{set_name}-{sheet_i:02d}.jpg"),
                        make_sheet(pairs, header), [cv2.IMWRITE_JPEG_QUALITY, 85])
            sheets_written += 1

        rows.append((set_name, len(shared), mean_a, mean_b))
        print(f"{set_name:<32} {len(shared):>4} pairs   A {mean_a:>6.2f}   B {mean_b:>6.2f}   "
              f"delta {mean_b - mean_a:+.2f}")

    md = [
        f"# {name_a} (A) vs {name_b} (B)",
        "",
        f"A: `{a_root}`",
        f"B: `{b_root}`",
        "",
        "Mean detections per frame, from each run's `summary.json`.",
        "",
        "| set | shared frames | A mean | B mean | delta |",
        "|---|---:|---:|---:|---:|",
    ]
    for set_name, n, mean_a, mean_b in rows:
        md.append(f"| {set_name} | {n} | {mean_a:.2f} | {mean_b:.2f} | {mean_b - mean_a:+.2f} |")
    if rows:
        tot_a = sum(r[2] for r in rows) / len(rows)
        tot_b = sum(r[3] for r in rows) / len(rows)
        md.append(f"| **all sets (unweighted)** | {sum(r[1] for r in rows)} | "
                  f"{tot_a:.2f} | {tot_b:.2f} | {tot_b - tot_a:+.2f} |")
    if only_a or only_b:
        md += ["", f"Sets only in A: {', '.join(only_a) or 'none'}",
               "", f"Sets only in B: {', '.join(only_b) or 'none'}"]
    md += ["", f"{sheets_written} sheets in `{out}` (8 pairs each, A left / B right)."]
    (out / "summary.md").write_text("\n".join(md) + "\n")

    print(f"\n{sheets_written} sheets -> {out}")
    print(f"table -> {out / 'summary.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
