#!/usr/bin/env python3
"""Score a trained run against its bank, calibrate the accept rule, and compare
with the pHash scanner on the very same crops.

    recog/.venv/bin/python recog/evaluate.py --game lorcana --run <run> --calibrate
    bun recog/phash_baseline.ts --game lorcana --crops recog/work/lorcana/runs/<run>/eval-crops
    recog/.venv/bin/python recog/evaluate.py --game lorcana --run <run> --report

Two numbers per query set:
    named right     shown and right / all queries
    wrong of shown  shown and wrong / shown
plus top-1 (the right card ranked first, shown or not) and the abstain rate.
A match is "right" when it lands in the true card's identity group or is the
same catalog card.

--calibrate grid-searches (tau, delta) on the render-seen set (or on `real`
when --real is given and --calibrate-on real) plus the negatives, for the most
cards named with wrong-of-shown at most --max-wrong (a negative shown at all is
wrong), writes it to accept.json and into the
bank's metadata, then scores every set with it.

Every run also writes eval-crops/ (the first --crops-per-set upright 240x334
warps of each set, lossless, plus labels.jsonl) so phash_baseline.ts can score
today's scanner on identical input, and --report folds its numbers into
report.md.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from bankio import calibrate, correct, match, rates, read_bank, write_bank
from common import GAMES, Index, pick_device, work_root, write_rgb
from data import load_renders
from embedding import embed, query_sets
from model import load_checkpoint
from train import default_render_dirs


def report(run: Path) -> str:
    ours = json.loads((run / "eval.json").read_text())
    base_path = run / "eval-crops" / "phash.json"
    base = json.loads(base_path.read_text()) if base_path.exists() else {}
    acc = ours["accept"]
    lines = [f"# {ours['game']} / {run.name}", "",
             f"accept rule: tau {acc['tau']}, delta {acc['delta']} ({acc.get('source', '')})", "",
             "| set | n | top-1 | named right | wrong of shown | abstain | pHash named right | pHash wrong of shown |",
             "|---|---|---|---|---|---|---|---|"]
    for name, r in ours["sets"].items():
        b = base.get("sets", {}).get(name)
        if name == "negative":
            bn = f"{b['negatives_shown']:.1%} shown" if b else "-"
            lines.append(f"| negative (no card) | {r['n']} | - | - | {r['negatives_shown']:.1%} shown as a card | - | - | {bn} |")
            continue
        bcols = f"{b['named_right']:.1%} | {b['wrong_of_shown']:.1%}" if b else "- | -"
        lines.append(f"| {name} | {r['n']} | {r['top1']:.1%} | {r['named_right']:.1%} | "
                     f"{r['wrong_of_shown']:.1%} | {r['abstain']:.1%} | {bcols} |")
    if not base:
        lines += ["", "(no pHash baseline yet: run recog/phash_baseline.ts on eval-crops/)"]
    return "\n".join(lines) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", required=True, choices=GAMES)
    ap.add_argument("--run", required=True)
    ap.add_argument("--checkpoint", default="best.pt")
    ap.add_argument("--renders", nargs="*", default=None)
    ap.add_argument("--real", type=Path, default=None, help="dir with labels.jsonl of real scans (see README)")
    ap.add_argument("--calibrate", action="store_true")
    ap.add_argument("--calibrate-on", default="render-seen")
    ap.add_argument("--max-wrong", type=float, default=0.01, help="wrong-of-shown ceiling for --calibrate")
    ap.add_argument("--val-frac", type=float, default=None, help="default: the run's own")
    ap.add_argument("--limit", type=int, default=5000, help="max queries per set")
    ap.add_argument("--crops-per-set", type=int, default=1000,
                    help="crops written to eval-crops/ for the pHash baseline, per set (0: none)")
    ap.add_argument("--report", action="store_true", help="only re-print report.md (after phash_baseline.ts)")
    ap.add_argument("--device", default="auto")
    args = ap.parse_args()

    run = work_root() / args.game / "runs" / args.run
    if args.report:
        text = report(run)
        (run / "report.md").write_text(text)
        print(text)
        return

    cfg = json.loads((run / "config.json").read_text())
    device = pick_device(args.device)
    model, _ = load_checkpoint(run / args.checkpoint, device)
    bank_path = run / "card_embeddings.bin"
    if not bank_path.exists():
        raise SystemExit(f"no bank at {bank_path} -- run recog/bank.py --game {args.game} --run {args.run}")
    bank = read_bank(bank_path)
    index = Index.load(args.game)
    if bank.print_ids != [p["printId"] for p in index.prints]:
        raise SystemExit("the bank was built from a different index -- rebuild it with recog/bank.py")
    dirs = [Path(d) for d in args.renders] if args.renders is not None else default_render_dirs(args.game)
    renders = load_renders(dirs, index)
    val_frac = args.val_frac if args.val_frac is not None else cfg["val_frac"]
    sets = query_sets(index, renders, val_frac, limit=args.limit, real=args.real)

    scored = {}
    crops = run / "eval-crops"
    labels = []
    for qs in sets:
        q, qr = embed(model, qs.loaders, device, rotate180=True)
        m = match(bank, q, qr)
        ok = correct(bank, m.best, qs.rows)
        scored[qs.name] = (ok, m, qs.rows >= 0)
        if args.crops_per_set:
            for i, (load, row) in enumerate(zip(qs.loaders[:args.crops_per_set], qs.rows)):
                f = f"{qs.name}/{i:05d}.webp"
                write_rgb(crops / f, load())
                labels.append({"file": f, "set": qs.name, "printId": bank.print_ids[row] if row >= 0 else None,
                               "cardId": bank.card_ids[row] if row >= 0 else None,
                               "group": int(bank.groups[row]) if row >= 0 else -1})
        what = f"best score median {np.median(m.score):.2f}" if qs.name == "negative" else f"top-1 {ok.mean():.1%}"
        print(f"{qs.name}: {len(qs)} queries, {what}, rotated-180 wins {m.orient.mean():.1%}")
    if labels:
        crops.mkdir(parents=True, exist_ok=True)
        (crops / "labels.jsonl").write_text("".join(json.dumps(x) + "\n" for x in labels))
        # a label's `group` is the bank's (name / card level): phash_baseline.ts
        # needs the bank's card -> groups to judge a match the same way
        card_groups: dict[str, set[int]] = {}
        for card, g in zip(bank.card_ids, bank.groups):
            card_groups.setdefault(card, set()).add(int(g))
        (crops / "card_groups.json").write_text(json.dumps({c: sorted(g) for c, g in card_groups.items()}))

    acc = dict(bank.meta.get("accept", {"tau": 0.6, "delta": 0.05}))
    acc["source"] = "bank default"
    if args.calibrate:
        on = args.calibrate_on
        if on not in scored and on == "render-seen":        # the default: fall back to what this run has
            on = next((k for k in ("scene-seen", "art-seen") if k in scored), on)
        if on not in scored:
            raise SystemExit(f"no '{on}' set to calibrate on (have {sorted(scored)})")
        # the negatives join the calibration set: a back or the table shown as a
        # card is a wrong name like any other
        parts = [scored[on]] + ([scored["negative"]] if "negative" in scored and on != "negative" else [])
        ok, score, margin, positive = (np.concatenate(x) for x in zip(*[(o, m.score, m.margin, p) for o, m, p in parts]))
        cal = calibrate(ok, score, margin, args.max_wrong, positive)
        args.calibrate_on = on + (" + negative" if len(parts) > 1 else "")
        if cal["named_right"] < 0:
            print(f"!! no (tau, delta) keeps wrong-of-shown under {args.max_wrong:.1%} on {args.calibrate_on}; keeping {acc}")
        else:
            acc = {"tau": cal["tau"], "delta": cal["delta"],
                   "source": f"calibrated on {args.calibrate_on}, wrong-of-shown <= {args.max_wrong:.1%}"}
            (run / "accept.json").write_text(json.dumps(acc, indent=2))
            bank.meta["accept"] = {"tau": acc["tau"], "delta": acc["delta"]}
            write_bank(bank_path, bank)
            print(f"calibrated: tau {acc['tau']}, delta {acc['delta']} -> accept.json and the bank")

    out = {"game": args.game, "run": args.run, "accept": acc, "sets": {}}
    for name, (ok, m, positive) in scored.items():
        out["sets"][name] = {k: round(v, 4) if isinstance(v, float) else v
                             for k, v in rates(ok, m.score, m.margin, acc["tau"], acc["delta"], positive).items()}
    (run / "eval.json").write_text(json.dumps(out, indent=2))
    text = report(run)
    (run / "report.md").write_text(text)
    print(text)


if __name__ == "__main__":
    main()
