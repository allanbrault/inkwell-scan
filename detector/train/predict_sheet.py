#!/usr/bin/env python3
"""Run a detector over real frames and produce annotated frames + contact sheets.

    python train/predict_sheet.py <weights.pt|.onnx> <frames-dir> [<frames-dir> ...] \
        --out <dir> [--imgsz 640] [--conf 0.25]

Each frames dir (one level of subdirectories is walked, so `assets/real/frames`
as a whole works) yields:

    <out>/annotated/<set>/<frame>.jpg   boxes + keypoints or mask outlines
    <out>/sheets/<set>-01.jpg           16 tiles per sheet, captioned
    <out>/summary.json                  per-set detection counts

The caption strip on every sheet carries the model name, imgsz, conf and the
per-tile detection count, so two sheets from two models can be compared without
having to remember which run produced which file.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import cv2
import numpy as np

from paths import auto_device

IMG_EXT = {".jpg", ".jpeg", ".png"}
TILES_PER_SHEET = 16
GRID_COLS = 4
TILE_W = 480

BOX_COLOR = (60, 220, 60)
KPT_COLORS = [(0, 0, 255), (0, 200, 255), (255, 180, 0), (255, 0, 200)]  # TL TR BR BL
MASK_COLOR = (255, 120, 0)
TEXT = (255, 255, 255)


def find_sets(paths: list[Path]) -> list[tuple[str, list[Path]]]:
    """Group input frames into named sets.

    A dir holding images is one set. A dir holding only subdirectories becomes
    one set per subdirectory.
    """
    sets: list[tuple[str, list[Path]]] = []
    for p in paths:
        p = p.resolve()
        if p.is_file():
            sets.append((p.parent.name, [p]))
            continue
        direct = sorted(f for f in p.iterdir() if f.suffix.lower() in IMG_EXT)
        if direct:
            sets.append((p.name, direct))
            continue
        for sub in sorted(d for d in p.iterdir() if d.is_dir()):
            frames = sorted(f for f in sub.rglob("*") if f.suffix.lower() in IMG_EXT)
            if frames:
                sets.append((sub.name, frames))
    return sets


def draw_result(img: np.ndarray, result) -> tuple[np.ndarray, int]:
    out = img.copy()
    boxes = getattr(result, "boxes", None)
    n = 0 if boxes is None else len(boxes)

    masks = getattr(result, "masks", None)
    if masks is not None and masks.xy is not None:
        overlay = out.copy()
        for poly in masks.xy:
            if len(poly) >= 3:
                pts = poly.astype(np.int32).reshape(-1, 1, 2)
                cv2.fillPoly(overlay, [pts], MASK_COLOR)
                cv2.polylines(out, [pts], True, MASK_COLOR, 2, cv2.LINE_AA)
        out = cv2.addWeighted(overlay, 0.30, out, 0.70, 0)

    if boxes is not None:
        xyxy = boxes.xyxy.cpu().numpy()
        confs = boxes.conf.cpu().numpy()
        for (x1, y1, x2, y2), c in zip(xyxy, confs):
            p1, p2 = (int(x1), int(y1)), (int(x2), int(y2))
            cv2.rectangle(out, p1, p2, BOX_COLOR, 2, cv2.LINE_AA)
            label = f"{c:.2f}"
            (tw, th), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.5, 1)
            cv2.rectangle(out, (p1[0], max(0, p1[1] - th - 6)), (p1[0] + tw + 6, p1[1]), BOX_COLOR, -1)
            cv2.putText(out, label, (p1[0] + 3, max(10, p1[1] - 4)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 1, cv2.LINE_AA)

    kpts = getattr(result, "keypoints", None)
    if kpts is not None and kpts.xy is not None and len(kpts.xy):
        arr = kpts.xy.cpu().numpy()
        confs = kpts.conf.cpu().numpy() if kpts.conf is not None else None
        for i, card in enumerate(arr):
            pts = [(int(x), int(y)) for x, y in card]
            if len(pts) >= 3:
                cv2.polylines(out, [np.array(pts, np.int32)], True, (255, 255, 0), 2, cv2.LINE_AA)
            for j, (x, y) in enumerate(pts):
                vis = 1.0 if confs is None else float(confs[i][j])
                r = 6 if vis > 0.5 else 3
                cv2.circle(out, (x, y), r, KPT_COLORS[j % len(KPT_COLORS)], -1, cv2.LINE_AA)
                cv2.circle(out, (x, y), r, (0, 0, 0), 1, cv2.LINE_AA)
    return out, n


def caption_tile(img: np.ndarray, text: str, tile_w: int) -> np.ndarray:
    h, w = img.shape[:2]
    scale = tile_w / w
    tile = cv2.resize(img, (tile_w, max(1, int(round(h * scale)))), interpolation=cv2.INTER_AREA)
    strip = np.zeros((26, tile_w, 3), np.uint8)
    strip[:] = (28, 28, 28)
    cv2.putText(strip, text[:64], (6, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.45, TEXT, 1, cv2.LINE_AA)
    return np.vstack([tile, strip])


def make_sheet(tiles: list[np.ndarray], header: str) -> np.ndarray:
    cols = GRID_COLS
    rows = math.ceil(len(tiles) / cols)
    tile_h = max(t.shape[0] for t in tiles)
    tile_w = max(t.shape[1] for t in tiles)
    sheet = np.zeros((rows * tile_h + 40, cols * tile_w, 3), np.uint8)
    sheet[:] = (18, 18, 18)
    cv2.putText(sheet, header, (10, 27), cv2.FONT_HERSHEY_SIMPLEX, 0.7, TEXT, 2, cv2.LINE_AA)
    for i, t in enumerate(tiles):
        r, c = divmod(i, cols)
        y, x = 40 + r * tile_h, c * tile_w
        sheet[y : y + t.shape[0], x : x + t.shape[1]] = t
    return sheet


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("weights", type=Path)
    ap.add_argument("frames", nargs="+", type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--conf", type=float, default=0.25)
    ap.add_argument("--device", default="auto", help="auto|cuda|0|mps|cpu")
    ap.add_argument("--max-per-set", type=int, default=0, help="0 = every frame")
    ap.add_argument("--no-annotated", action="store_true", help="sheets only, skip per-frame writes")
    args = ap.parse_args()
    args.device = auto_device(args.device)

    from ultralytics import YOLO

    model = YOLO(str(args.weights))
    model_name = args.weights.parent.parent.name if args.weights.name in {"best.pt", "last.pt"} else args.weights.stem
    tag = f"{model_name} | imgsz {args.imgsz} | conf {args.conf}"

    out = args.out.resolve()
    (out / "sheets").mkdir(parents=True, exist_ok=True)

    sets = find_sets(args.frames)
    if not sets:
        print("no frames found")
        return 1

    summary = {"weights": str(args.weights.resolve()), "imgsz": args.imgsz, "conf": args.conf, "sets": {}}

    for set_name, frames in sets:
        if args.max_per_set:
            frames = frames[: args.max_per_set]
        ann_dir = out / "annotated" / set_name
        if not args.no_annotated:
            ann_dir.mkdir(parents=True, exist_ok=True)
        tiles: list[np.ndarray] = []
        sheet_i = 1
        counts: list[int] = []
        for frame in frames:
            img = cv2.imread(str(frame))
            if img is None:
                continue
            try:
                res = model.predict(img, imgsz=args.imgsz, conf=args.conf, device=args.device, verbose=False)[0]
            except Exception as exc:  # MPS gaps, ONNX shape mismatches, ...
                print(f"!! {set_name}/{frame.name}: {type(exc).__name__}: {exc}")
                continue
            drawn, n = draw_result(img, res)
            counts.append(n)
            if not args.no_annotated:
                cv2.imwrite(str(ann_dir / f"{frame.stem}.jpg"), drawn, [cv2.IMWRITE_JPEG_QUALITY, 88])
            tiles.append(caption_tile(drawn, f"{frame.stem}  n={n}", TILE_W))
            if len(tiles) == TILES_PER_SHEET:
                header = f"{set_name}  [{sheet_i}]  {tag}"
                cv2.imwrite(str(out / "sheets" / f"{set_name}-{sheet_i:02d}.jpg"),
                            make_sheet(tiles, header), [cv2.IMWRITE_JPEG_QUALITY, 85])
                tiles = []
                sheet_i += 1
        if tiles:
            header = f"{set_name}  [{sheet_i}]  {tag}"
            cv2.imwrite(str(out / "sheets" / f"{set_name}-{sheet_i:02d}.jpg"),
                        make_sheet(tiles, header), [cv2.IMWRITE_JPEG_QUALITY, 85])
        total = sum(counts)
        summary["sets"][set_name] = {
            "frames": len(counts),
            "detections": total,
            "mean_per_frame": round(total / len(counts), 2) if counts else 0,
            "max_in_frame": max(counts) if counts else 0,
            "empty_frames": sum(1 for c in counts if c == 0),
        }
        print(f"{set_name:<32} frames {len(counts):>4}  dets {total:>5}  "
              f"mean {summary['sets'][set_name]['mean_per_frame']:>6}  "
              f"max {summary['sets'][set_name]['max_in_frame']:>3}  "
              f"empty {summary['sets'][set_name]['empty_frames']:>3}")

    (out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(f"\nsheets: {out / 'sheets'}")
    print(f"summary: {out / 'summary.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
