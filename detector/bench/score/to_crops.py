#!/usr/bin/env python3
"""A benchmark suite's faces as a recognizer crop set (the recognizer's
recog/realcrops.py format), for calibrate_real.py and the recognizer
evaluations.

    <recog venv>/bin/python -I bench/score/to_crops.py --suite <dir> --game pokemon \
        --out <dir> [--run box-fallback] [--min-vis 0.3] [--min-px 24]

Positives: every labelled face at least --min-vis visible and --min-px across,
cut from the TRUE quad (q, the warp) and the true quad's frame-clipped box (c,
c90), with the turn that shows each upright. Negatives (with --run): the boxes
that run tracked where no labelled face lies (backs, props, the mat), box crop
only. Every item is `holdout` (none of these frames was trained on) unless --train,
for a suite rendered with its own seed to train on; grouped by scene so a
whole scene is in or out together.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np

W_CARD, H_CARD = 240, 334


def warp(img: np.ndarray, quad: np.ndarray) -> np.ndarray:
    dst = np.float32([[0, 0], [W_CARD - 1, 0], [W_CARD - 1, H_CARD - 1], [0, H_CARD - 1]])
    m = cv2.getPerspectiveTransform(quad.astype(np.float32), dst)
    return cv2.warpPerspective(img, m, (W_CARD, H_CARD), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def box_cut(img: np.ndarray, box: list[float]) -> tuple[np.ndarray, bool] | None:
    """scan-core embedding-crop.ts: the box, turned a quarter CCW when wider than tall."""
    h, w = img.shape[:2]
    x0, y0 = max(0, int(round(box[0]))), max(0, int(round(box[1])))
    x1, y1 = min(w, int(round(box[2]))), min(h, int(round(box[3])))
    if x1 - x0 < 4 or y1 - y0 < 4:
        return None
    cut = img[y0:y1, x0:x1]
    wide = (x1 - x0) > (y1 - y0)
    return (np.ascontiguousarray(np.rot90(cut, 1)) if wide else cut), wide


def squash(img: np.ndarray) -> np.ndarray:
    return cv2.resize(img, (W_CARD, H_CARD), interpolation=cv2.INTER_LINEAR)


def turn_c(quad: np.ndarray, wide: bool) -> int:
    """realcrops turnC: 0 = c, 1 = c90, 2 = c turned 180, 3 = c90 turned 180."""
    up = (quad[0] + quad[1]) / 2 - (quad[3] + quad[2]) / 2          # towards the card's top, image y down
    v = np.array([up[1], -up[0]]) if wide else up                  # c is the image turned CCW when wide
    best, k_best = -2.0, 0
    for k in range(4):
        d = v / (np.linalg.norm(v) + 1e-9)
        s = -d[1]                                                     # alignment with screen up (0, -1)
        if s > best:
            best, k_best = s, k
        v = np.array([v[1], -v[0]])                                   # one more CCW quarter turn
    return k_best


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--suite", type=Path, required=True)
    ap.add_argument("--game", required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--run", help="engine run whose unmatched tracks become negatives")
    ap.add_argument("--min-vis", type=float, default=0.3)
    ap.add_argument("--min-px", type=float, default=24)
    ap.add_argument("--train", action="store_true",
                    help="mark items as training data (holdout false): only for a suite never scored on (another seed)")
    args = ap.parse_args()
    out = args.out
    (out / "img").mkdir(parents=True, exist_ok=True)
    tracks = {}
    if args.run:
        for line in (args.suite / "runs" / args.run / f"{args.game}.jsonl").read_text().splitlines():
            r = json.loads(line)
            tracks[r["key"]] = r["tracks"]
    items, n_pos, n_neg = [], 0, 0
    for jf in sorted((args.suite / args.game).glob("*/*.json")):
        gt = json.loads(jf.read_text())
        img = cv2.cvtColor(cv2.imread(str(jf.with_suffix(".jpg"))), cv2.COLOR_BGR2RGB)
        W, H = gt["width"], gt["height"]
        scene = gt["key"].replace("/", "-")
        boxes = []
        for k, c in enumerate(gt["cards"]):
            bx, by, bw, bh = c["bbox"]
            box = [(bx - bw / 2) * W, (by - bh / 2) * H, (bx + bw / 2) * W, (by + bh / 2) * H]
            boxes.append(box)
            if c["visFrac"] < args.min_vis or c["wpx"] < args.min_px:
                continue
            quad = np.array(c["quad"], np.float64) * [W, H]
            cut = box_cut(img, box)
            if cut is None:
                continue
            bimg, wide = cut
            iid = f"{scene}-{k}"
            files = {"q": f"img/{iid}-q.jpg", "c": f"img/{iid}-c.jpg", "c90": f"img/{iid}-c90.jpg"}
            for kind, im in (("q", warp(img, quad)), ("c", squash(bimg)), ("c90", squash(np.rot90(bimg, 1)))):
                cv2.imwrite(str(out / files[kind]), cv2.cvtColor(np.ascontiguousarray(im), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])
            items.append({"id": iid, "split": gt["preset"], "group": scene, "holdout": not args.train, "role": "pos", "back": False,
                          "files": files, "printId": c["printId"], "turnQ": 0, "turnC": turn_c(quad, wide),
                          "visFrac": c["visFrac"], "wpx": c["wpx"], "preset": gt["preset"]})
            n_pos += 1
        for j, t in enumerate(tracks.get(gt["key"], [])):
            tb = [t["bbox"][0], t["bbox"][1], t["bbox"][0] + t["bbox"][2], t["bbox"][1] + t["bbox"][3]]
            area = max(1e-6, (tb[2] - tb[0]) * (tb[3] - tb[1]))
            covered = max((max(0, min(tb[2], b[2]) - max(tb[0], b[0])) * max(0, min(tb[3], b[3]) - max(tb[1], b[1])) / area
                           for b in boxes), default=0)
            if covered > 0.1:
                continue
            ig = [[x0 * W, y0 * H, x1 * W, y1 * H] for x0, y0, x1, y1 in gt.get("ignore", [])]
            if any(max(0, min(tb[2], b[2]) - max(tb[0], b[0])) * max(0, min(tb[3], b[3]) - max(tb[1], b[1])) / area > 0.1 for b in ig):
                continue
            cut = box_cut(img, tb)
            if cut is None:
                continue
            bimg, _ = cut
            iid = f"{scene}-n{j}"
            files = {"c": f"img/{iid}-c.jpg", "c90": f"img/{iid}-c90.jpg"}
            for kind, im in (("c", squash(bimg)), ("c90", squash(np.rot90(bimg, 1)))):
                cv2.imwrite(str(out / files[kind]), cv2.cvtColor(np.ascontiguousarray(im), cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])
            items.append({"id": iid, "split": gt["preset"], "group": scene, "holdout": not args.train, "role": "neg", "back": False,
                          "files": files, "preset": gt["preset"]})
            n_neg += 1
    (out / "labels.jsonl").write_text("".join(json.dumps(it) + "\n" for it in items))
    print(f"{n_pos} positives, {n_neg} negatives -> {out}")


if __name__ == "__main__":
    main()
