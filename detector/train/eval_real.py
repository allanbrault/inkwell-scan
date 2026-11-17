#!/usr/bin/env python3
"""Score a detector against the hand-corrected real frames.

    train/.venv/bin/python train/eval_real.py <weights.pt> \
        [--imgsz 640] [--conf 0.25] [--split test|train|all] [--iou 0.5] [--out r.json]

What is measured, and why this shape:

* Matching is on the **axis-aligned bounding box** of the quad, for both the
  ground truth and the prediction, so a pose model and a box/seg model are
  scored by exactly the same rule and their numbers are comparable. Matching is
  greedy by IoU descending, which equals the Hungarian optimum whenever the
  boxes are not badly overlapping (cards on a table are not) and never invents
  a match a threshold would reject.
* Localisation quality is a separate number: for pose models only, the mean and
  p95 distance between the four predicted corners and the four GT corners over
  the true positives, in pixels and as a percentage of the GT quad's diagonal
  (a card far from the camera is small, so pixels alone flatter it).
* **Seeded labels.** The hand-labelling tool pre-filled each frame with this
  pose model's own predictions (assets/real/pred.json) and the human kept,
  corrected or deleted them, so a large share of the ground truth is literally
  this model's output. Recall and precision still mean something (a kept quad
  was judged correct, an FN is a card the model missed entirely, an FP one the
  human deleted), but the corner error over those instances is circular. The
  `seeded` column counts GT quads that match a seed prediction to within 0.01
  px, and the corner error is reported a second time over the corrected-only
  instances, which is the number to trust.
* The GT corner order (TL,TR,BR,BL) and the model's may be rotated relative to
  each other -- the same physical quad, started at a different corner. The
  error is the minimum over the four **cyclic** shifts, and how often a
  non-zero shift won is reported: a high number means the model's notion of
  "first corner" disagrees with the labeller's, which is a real defect for
  downstream perspective-warping even though it costs nothing here.

The model type is detected from the results object (keypoints present or not);
for a seg/box model the corner columns are omitted rather than faked.

The conf sweep re-scores the *same* predictions at each threshold. Ultralytics
applies the confidence cut before NMS and NMS keeps the highest-scoring box of
an overlapping group, so filtering a low-conf run afterwards gives the same
detections a high-conf run would -- one forward pass, five thresholds.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np

from paths import SEED_PREDS, auto_device
from real_split import TEST_SETS, load_frames

SWEEP = (0.25, 0.4, 0.5, 0.6, 0.7)
SEED_TOL = 0.01  # px; a label this close to a seed quad was accepted, not drawn


def aabb(quad) -> tuple[float, float, float, float]:
    q = np.asarray(quad, dtype=float)
    return float(q[:, 0].min()), float(q[:, 1].min()), float(q[:, 0].max()), float(q[:, 1].max())


def iou(a, b) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    iw, ih = ix2 - ix1, iy2 - iy1
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def quad_diagonal(quad) -> float:
    q = np.asarray(quad, dtype=float)
    d1 = float(np.linalg.norm(q[0] - q[2]))
    d2 = float(np.linalg.norm(q[1] - q[3]))
    return max((d1 + d2) / 2.0, 1e-6)


def best_cyclic_error(gt_quad, pred_quad) -> tuple[float, int]:
    """Mean corner distance under the best cyclic shift, and the shift used."""
    g = np.asarray(gt_quad, dtype=float)
    p = np.asarray(pred_quad, dtype=float)
    best, best_shift = math.inf, 0
    for s in range(4):
        err = float(np.linalg.norm(g - np.roll(p, -s, axis=0), axis=1).mean())
        if err < best:
            best, best_shift = err, s
    return best, best_shift


def match(gt_boxes: list, pred_boxes: list, thr: float) -> list[tuple[int, int, float]]:
    """Greedy IoU-descending one-to-one matching above `thr`."""
    cand = []
    for gi, g in enumerate(gt_boxes):
        for pi, p in enumerate(pred_boxes):
            v = iou(g, p)
            if v >= thr:
                cand.append((v, gi, pi))
    cand.sort(reverse=True)
    used_g, used_p, out = set(), set(), []
    for v, gi, pi in cand:
        if gi in used_g or pi in used_p:
            continue
        used_g.add(gi)
        used_p.add(pi)
        out.append((gi, pi, v))
    return out


def prf(tp: int, fp: int, fn: int) -> tuple[float, float, float]:
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    f = 2 * p * r / (p + r) if p + r else 0.0
    return p, r, f


def load_seed_quads(path: Path | None) -> dict[str, list]:
    """The pre-filled predictions the labelling tool showed the human, per frame."""
    if path is None or not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    return {k: [np.asarray(c["corners"], dtype=float) for c in v.get("cards", [])]
            for k, v in raw.items()}


def is_seeded(gt_quad, seeds: list) -> bool:
    """True when this GT quad was accepted from the seed rather than drawn."""
    if not seeds:
        return False
    g = np.asarray(gt_quad, dtype=float)
    return any(s.shape == g.shape and float(np.abs(g - s).max()) <= SEED_TOL for s in seeds)


def score(frames, preds: dict, conf: float, iou_thr: float, is_pose: bool,
          seeds: dict[str, list] | None = None) -> dict:
    """Aggregate per set and overall at one confidence threshold."""
    seeds = seeds or {}
    sets: dict[str, dict] = {}
    for f in frames:
        s = sets.setdefault(f.set_name, {"gt": 0, "tp": 0, "fp": 0, "fn": 0, "err": [],
                                         "shifts": 0, "seeded_gt": 0})
        frame_seeds = seeds.get(f.key, [])
        s["seeded_gt"] += sum(1 for q in f.cards if is_seeded(q, frame_seeds))
        p = preds[f.key]
        keep = [i for i, c in enumerate(p["conf"]) if c >= conf]
        pred_boxes = [p["boxes"][i] for i in keep]
        gt_boxes = [aabb(q) for q in f.cards]
        m = match(gt_boxes, pred_boxes, iou_thr)
        s["gt"] += len(gt_boxes)
        s["tp"] += len(m)
        s["fp"] += len(pred_boxes) - len(m)
        s["fn"] += len(gt_boxes) - len(m)
        if is_pose:
            for gi, pi, _ in m:
                quad = p["quads"][keep[pi]]
                if quad is None:
                    continue
                e, shift = best_cyclic_error(f.cards[gi], quad)
                s["err"].append((e, e / quad_diagonal(f.cards[gi]) * 100.0,
                                 is_seeded(f.cards[gi], frame_seeds)))
                if shift != 0:
                    s["shifts"] += 1

    def finish(d: dict) -> dict:
        p, r, f1 = prf(d["tp"], d["fp"], d["fn"])
        errs = d["err"]
        row = {
            "gt": d["gt"], "tp": d["tp"], "fp": d["fp"], "fn": d["fn"],
            "precision": p, "recall": r, "f1": f1,
            "matched": len(errs), "shifted": d["shifts"], "seeded_gt": d["seeded_gt"],
        }
        for suffix, sel in (("", errs), ("_corrected", [e for e in errs if not e[2]])):
            if not sel:
                continue
            px = np.array([e[0] for e in sel])
            pct = np.array([e[1] for e in sel])
            row |= {
                f"n{suffix}": len(sel),
                f"corner_px_mean{suffix}": float(px.mean()),
                f"corner_px_p95{suffix}": float(np.percentile(px, 95)),
                f"corner_pct_mean{suffix}": float(pct.mean()),
                f"corner_pct_p95{suffix}": float(np.percentile(pct, 95)),
            }
        return row

    overall = {"gt": 0, "tp": 0, "fp": 0, "fn": 0, "err": [], "shifts": 0, "seeded_gt": 0}
    for d in sets.values():
        for k in ("gt", "tp", "fp", "fn", "shifts", "seeded_gt"):
            overall[k] += d[k]
        overall["err"] += d["err"]
    return {"per_set": {k: finish(v) for k, v in sorted(sets.items())}, "overall": finish(overall)}


def md_table(res: dict, is_pose: bool) -> str:
    head = ["set", "GT", "TP", "FP", "FN", "P", "R", "F1"]
    if is_pose:
        head += ["corner px mean", "corner px p95", "corner % mean", "corner % p95",
                 "shifted", "seeded GT", "corrected px mean"]
    lines = ["| " + " | ".join(head) + " |",
             "|" + "|".join(["---"] * len(head)) + "|"]

    def row(name: str, d: dict) -> str:
        cells = [name, str(d["gt"]), str(d["tp"]), str(d["fp"]), str(d["fn"]),
                 f"{d['precision']:.3f}", f"{d['recall']:.3f}", f"{d['f1']:.3f}"]
        if is_pose:
            if d.get("matched"):
                corrected = (f"{d['corner_px_mean_corrected']:.1f} (n={d['n_corrected']})"
                             if d.get("n_corrected") else "-")
                cells += [f"{d['corner_px_mean']:.1f}", f"{d['corner_px_p95']:.1f}",
                          f"{d['corner_pct_mean']:.1f}%", f"{d['corner_pct_p95']:.1f}%",
                          f"{d['shifted']}/{d['matched']}",
                          f"{d['seeded_gt']}/{d['gt']}", corrected]
            else:
                cells += ["-", "-", "-", "-", "-", f"{d['seeded_gt']}/{d['gt']}", "-"]
        return "| " + " | ".join(cells) + " |"

    for name, d in res["per_set"].items():
        lines.append(row(name, d))
    lines.append(row("**overall**", res["overall"]))
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("weights")
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--conf", type=float, default=0.25)
    ap.add_argument("--split", default="test", choices=["test", "train", "all"])
    ap.add_argument("--iou", type=float, default=0.5)
    ap.add_argument("--device", default="auto", help="auto|cuda|0|mps|cpu (auto = cuda > mps > cpu)")
    ap.add_argument("--labels", type=Path, default=None,
                    help="labels dir (default assets/real/labels)")
    ap.add_argument("--seed-preds", type=Path, default=SEED_PREDS,
                    help="the labelling tool's pre-filled predictions, to flag seeded GT")
    ap.add_argument("--out", type=Path, default=None, help="write full results as JSON")
    ap.add_argument("--test-sets", nargs="+", default=None, metavar="SET",
                    help="the sets that make up the test split (default: the frozen TEST_SETS in "
                         "real_split.py). Pass the same list the dataset was built with "
                         "(`real.test_sets` in a pipeline config), or a test set gets trained on")
    args = ap.parse_args()

    args.device = auto_device(args.device)
    test_sets = frozenset(args.test_sets) if args.test_sets else TEST_SETS
    frames = load_frames(args.labels, "all")
    if args.split != "all":
        frames = [f for f in frames if (f.set_name in test_sets) == (args.split == "test")]
    if not frames:
        print("no labelled frames for that split")
        return 1

    from ultralytics import YOLO  # imported late: it is slow and argparse should fail first

    model = YOLO(args.weights)
    floor = min(SWEEP + (args.conf,))
    preds: dict[str, dict] = {}
    is_pose = False
    # One image per call, deliberately. Ultralytics letterboxes a mixed-size
    # batch to a square instead of the rectangle a single image gets, so a
    # batched run makes a set's score depend on which other sets happen to sit
    # in its batch. 100 frames is cheap; reproducibility is not.
    for f in frames:
        r = model.predict(str(f.image), imgsz=args.imgsz, conf=floor,
                          device=args.device, verbose=False)[0]
        has_kp = r.keypoints is not None and r.keypoints.xy is not None and len(r.keypoints.xy) > 0
        if has_kp:
            is_pose = True
        boxes, confs, quads = [], [], []
        if r.boxes is not None and len(r.boxes):
            xyxy = r.boxes.xyxy.cpu().numpy()
            cf = r.boxes.conf.cpu().numpy()
            kp = r.keypoints.xy.cpu().numpy() if has_kp else None
            for j in range(len(cf)):
                boxes.append([float(v) for v in xyxy[j]])
                confs.append(float(cf[j]))
                quads.append(kp[j][:4].tolist() if kp is not None and kp[j].shape[0] >= 4 else None)
        preds[f.key] = {"boxes": boxes, "conf": confs, "quads": quads}

    seeds = load_seed_quads(args.seed_preds)
    res = score(frames, preds, args.conf, args.iou, is_pose, seeds)
    sweep = {c: score(frames, preds, c, args.iou, is_pose, seeds)["overall"] for c in SWEEP}
    best_conf = max(sweep, key=lambda c: sweep[c]["f1"])

    kind = "pose" if is_pose else "box/seg"
    print(f"## {Path(args.weights).parent.parent.name} ({kind})  "
          f"split={args.split} imgsz={args.imgsz} conf={args.conf} IoU>={args.iou}  "
          f"{len(frames)} frames\n")
    print(md_table(res, is_pose))
    print("\n### conf sweep (overall)\n")
    print("| conf | TP | FP | FN | P | R | F1 |")
    print("|---|---|---|---|---|---|---|")
    for c in SWEEP:
        d = sweep[c]
        star = "  <- best" if c == best_conf else ""
        print(f"| {c:.2f}{star} | {d['tp']} | {d['fp']} | {d['fn']} | "
              f"{d['precision']:.3f} | {d['recall']:.3f} | {d['f1']:.3f} |")
    print(f"\nF1-best conf: **{best_conf:.2f}** (F1 {sweep[best_conf]['f1']:.3f})")
    if is_pose:
        o = res["overall"]
        seeded = o["seeded_gt"]
        print(f"\nSeeded GT (accepted from {args.seed_preds.name} unchanged): "
              f"{seeded}/{o['gt']} = {100.0 * seeded / max(o['gt'], 1):.0f}%. "
              "Corner error over those is circular for the model that produced them; "
              + (f"over the {o['n_corrected']} hand-drawn TPs it is "
                 f"{o['corner_px_mean_corrected']:.1f} px mean / "
                 f"{o['corner_px_p95_corrected']:.1f} px p95 "
                 f"({o['corner_pct_mean_corrected']:.1f}% / "
                 f"{o['corner_pct_p95_corrected']:.1f}% of diagonal)."
                 if o.get("n_corrected") else "no hand-drawn TP was matched."))

    if args.out:
        payload = {
            "weights": str(Path(args.weights).resolve()),
            "model_type": kind,
            "imgsz": args.imgsz, "conf": args.conf, "iou": args.iou, "split": args.split,
            "test_sets": sorted(test_sets), "frames": len(frames),
            "result": res,
            "sweep": {f"{c:.2f}": sweep[c] for c in SWEEP},
            "best_conf": best_conf,
        }
        args.out.write_text(json.dumps(payload, indent=2) + "\n")
        print(f"\njson: {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
