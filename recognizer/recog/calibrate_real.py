#!/usr/bin/env python3
"""Calibrate a bank's accept rule on REAL detector crops (realcrops.py), per crop mode.

    recog/.venv/bin/python recog/calibrate_real.py --bank <bank.bin> --checkpoint <best.pt> \\
        --real-crops <dir> [--mode quad|box|both] [--write --out <bank.bin>]

For each crop mode the runtime could use (quad: the detector's quad warp + its
180 turn; box: the detection box, its 180 turn, and when that is not accepted
all four quarter turns, as scan-core's chooseLook does), every held-out real
crop is matched as the runtime would match it, against the bank's own groups
(name level for most games, identity.py), and (tau, delta) is grid-searched
for the most cards named with wrong-of-shown <= --max-wrong, a negative (a
back, a not-card box, a detection on nothing) shown at all being wrong.
delta stays >= --min-delta (> 0): a margin of zero would show any coin flip.

Calibrating on crops the model trained on would be too loose, so only items
marked `holdout` are used unless --all is passed.

--write stores the result in the bank's metadata: accept {tau, delta}, plus
`cropMode` ('quad' | 'box') and `rotationRetry` (true for box: try all four
quarter turns) for the runtimes, and `acceptSource`. With --mode both, the mode
with the most cards named is written.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import torch

from bankio import read_bank, write_bank
from common import pick_device
from model import load_checkpoint
from realcrops import CROP_MODES, RealCrops, calibrate_grid, score


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--bank", type=Path, required=True)
    ap.add_argument("--checkpoint", type=Path, required=True)
    ap.add_argument("--real-crops", type=Path, required=True)
    ap.add_argument("--mode", choices=CROP_MODES + ("both",), default="both")
    ap.add_argument("--max-wrong", type=float, default=0.015)
    ap.add_argument("--min-delta", type=float, default=0.01)
    ap.add_argument("--all", action="store_true", help="use every item, not only the held-out groups")
    ap.add_argument("--write", action="store_true", help="store the pick in the bank (--out, default in place)")
    ap.add_argument("--out", type=Path)
    ap.add_argument("--report", type=Path, help="also write the result as JSON here")
    ap.add_argument("--device", default="auto")
    args = ap.parse_args()

    torch.set_grad_enabled(False)
    device = pick_device(args.device)
    model, _ = load_checkpoint(args.checkpoint, device)
    bank = read_bank(args.bank)
    crops = RealCrops.load(args.real_crops)
    items = crops.select(holdout=None if args.all else True)
    modes = CROP_MODES if args.mode == "both" else (args.mode,)
    result = {"bank": str(args.bank), "checkpoint": str(args.checkpoint), "grouping": bank.meta.get("grouping"),
              "items": len(items), "positives": sum(it["role"] == "pos" for it in items),
              "negatives": sum(it["role"] == "neg" for it in items), "maxWrong": args.max_wrong, "modes": {}}
    for mode in modes:
        s = score(model, bank, crops, items, mode, device)
        cal = calibrate_grid(s, mode == "box", args.max_wrong, args.min_delta)
        result["modes"][mode] = cal or {"error": "no rule meets max-wrong"}
        print(mode, json.dumps(result["modes"][mode]))
    ok_modes = {m: r for m, r in result["modes"].items() if "tau" in r}
    if ok_modes:
        pick = max(ok_modes, key=lambda m: (ok_modes[m]["namedRight"], -ok_modes[m]["wrongOfShown"]))
        result["pick"] = pick
    if args.report:
        args.report.write_text(json.dumps(result, indent=2))
    if args.write:
        if not ok_modes:
            raise SystemExit("nothing to write: no rule meets --max-wrong")
        r = ok_modes[result["pick"]]
        bank.meta["accept"] = {"tau": r["tau"], "delta": r["delta"]}
        bank.meta.update(cropMode=result["pick"], rotationRetry=result["pick"] == "box")
        bank.meta["acceptSource"] = (f"real crops ({'all' if args.all else 'held-out groups'}: {result['positives']} faces, "
                                     f"{result['negatives']} negatives), {result['pick']} crops, wrong-of-shown <= {args.max_wrong:.1%}")
        out = args.out or args.bank
        write_bank(out, bank)
        print(f"wrote {result['pick']} tau {r['tau']} delta {r['delta']} -> {out}")


if __name__ == "__main__":
    main()
