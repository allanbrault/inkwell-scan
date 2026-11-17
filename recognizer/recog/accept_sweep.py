#!/usr/bin/env python3
"""Sweep a bank's accept rule on a crop set and print the trade-off, not just a pick.

    recog/.venv/bin/python recog/accept_sweep.py --bank <bank.bin> --checkpoint <best.pt> \\
        --crops <realcrops dir> [--mode quad] [--rules 0.53/0.00,0.6/0.05] [--all]

calibrate_real.py picks one rule; this shows the frontier around the bank's own
rule: named right, wrong (and wrong of shown), negatives shown, split by how
covered and how small the face is (the `visFrac` / `wpx` a card benchmark crop
set carries), so a change of rule can be judged where it changes anything.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch

from bankio import read_bank
from common import pick_device
from model import load_checkpoint
from realcrops import RealCrops, outcome, score


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--bank", type=Path, required=True)
    ap.add_argument("--checkpoint", type=Path, required=True)
    ap.add_argument("--crops", type=Path, required=True)
    ap.add_argument("--mode", choices=("quad", "box"), default="quad")
    ap.add_argument("--rules", default="", help="extra tau/delta pairs to report, comma separated")
    ap.add_argument("--all", action="store_true", help="every item, not only holdout")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--json", type=Path)
    args = ap.parse_args()

    torch.set_grad_enabled(False)
    device = pick_device(args.device)
    model, _ = load_checkpoint(args.checkpoint, device)
    bank = read_bank(args.bank)
    crops = RealCrops.load(args.crops)
    items = crops.select(holdout=None if args.all else True)
    s = score(model, bank, crops, items, args.mode, device)
    retry = args.mode == "box"
    pos = s["positive"]
    vis = np.array([it.get("visFrac", 1.0) for it in items])
    wpx = np.array([it.get("wpx", 999) for it in items])
    slices = {"all": pos, "clear (vis>=0.85, >=60px)": pos & (vis >= 0.85) & (wpx >= 60),
              "covered (vis<0.85)": pos & (vis < 0.85), "small (<60px)": pos & (wpx < 60)}

    acc = bank.meta.get("accept", {})
    rules = [(float(acc.get("tau", 0.6)), float(acc.get("delta", 0.0)))]
    for t in np.round(np.arange(0.45, 0.76, 0.05), 2):
        for d in (0.0, 0.02, 0.04, 0.06, 0.08, 0.1):
            rules.append((float(t), d))
    for r in filter(None, args.rules.split(",")):
        t, d = r.split("/")
        rules.append((float(t), float(d)))

    rows = []
    for tau, delta in rules:
        shown, right = outcome(s, tau, delta, retry)
        row = {"tau": tau, "delta": delta}
        for name, m in slices.items():
            n = int(m.sum())
            r, w = int((right & m).sum()), int((shown & ~right & m).sum())
            row[name] = {"n": n, "right": r, "wrong": w, "rightPct": 100 * r / max(1, n), "wrongPct": 100 * w / max(1, n)}
        row["negShown"] = int((shown & ~pos).sum())
        row["negatives"] = int((~pos).sum())
        rows.append(row)

    top1 = float((s["OK"][:, 0] | s["OK"][:, 1])[pos].mean())
    print(f"{len(items)} items ({int(pos.sum())} faces, {int((~pos).sum())} negatives), mode {args.mode}, "
          f"top-1 right {100 * top1:.1f}%, bank rule {rules[0][0]}/{rules[0][1]}\n")
    names = list(slices)
    print("| tau | delta | " + " | ".join(f"{n} right | wrong" for n in names) + " | negatives shown |")
    print("|---|---|" + "---|---|" * len(names) + "---|")
    seen = set()
    for i, row in enumerate(rows):
        k = (row["tau"], row["delta"])
        if k in seen:
            continue
        seen.add(k)
        mark = " (bank)" if i == 0 else ""
        print(f"| {row['tau']:.2f}{mark} | {row['delta']:.2f} | " + " | ".join(
            f"{row[n]['rightPct']:.1f} | {row[n]['wrong']} ({row[n]['wrongPct']:.1f}%)" for n in names) +
            f" | {row['negShown']}/{row['negatives']} |")
    if args.json:
        args.json.write_text(json.dumps({"top1": top1, "rows": rows}, indent=2))


if __name__ == "__main__":
    main()
