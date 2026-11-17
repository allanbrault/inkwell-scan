#!/usr/bin/env python3
"""Build a game's reference bank from a trained run, or from a released model.

    recog/.venv/bin/python recog/bank.py --game lorcana --run <run>
    recog/.venv/bin/python recog/bank.py --game riftbound --release <model dir> [--out <bank.bin>]
    recog/.venv/bin/python recog/bank.py --game riftbound --regroup <bank.bin> --out <new.bin>

Embeds every print in the index (holdout cards included -- the bank is the
catalog, training is not) as the mean of its clean art and --views-1 mild,
seeded views, and writes recog/work/<game>/runs/<run>/card_embeddings.bin
(format: bankio.py). New cards later are just a re-run of this script: no
retraining. evaluate.py --calibrate writes the measured accept rule into it.

--release builds the bank from a released model directory instead of a run
(`bun run models fetch` installs them, e.g. demo/public/models/recog-<run>-<sha8>/):
its weights.pt (the weights only, carrying the hash of the checkpoint the
model was exported from, so the bank names the released directory) and its
recognizer.json, which holds the accept rule, the grouping and the crop each
game's bank was calibrated with. No training and no evaluation: index.py, then
this. Without --out it writes <dir>/../../<game>/card_embeddings.v2.bin, the
path the engine fetches beside /models/. It runs on the CPU unless --device
says otherwise, leaves the build time out, and records a `fingerprint` of its
inputs in the metadata (the model's hash, the sorted print ids and the art's
SHA-256s), so the same model, prints and art give a byte-identical bank and
two banks say whether they were built from the same inputs.

--grouping decides the bank's `groups`, i.e. what the accept rule's margin is
measured against (identity.py): `art` (index.py's same-picture groups, the old
behaviour), `card` (the catalog card) or `name` (the game's name-level key).
The default is the game's own (identity.GAME_RULES: name level for riftbound,
lorcana, swu and fab, card for mtg and yugioh, art for pokemon and onepiece),
or with --release the grouping the released rule was calibrated with. The art
groups are kept in the metadata as `artGroups` either way, and `grouping`
says how `groups` was built.

--regroup re-keys an existing bank's groups without a model: same vectors,
same accept rule, new `groups`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path

import numpy as np

from bankio import Bank, read_bank, write_bank
from common import GAMES, Index, pick_device, work_root
from identity import MODES, grouping_meta, identity_groups, rule_for

# What a bank built without a calibration falls back to (embedding.build_bank's default).
DEFAULT_ACCEPT = {"tau": 0.6, "delta": 0.05}


def apply_grouping(bank: Bank, index: Index, mode: str) -> Bank:
    """`bank.groups` rebuilt at `mode` from the index's art groups and the catalog."""
    by_print = index.by_print()
    missing = [p for p in bank.print_ids if p not in by_print]
    if missing:
        raise SystemExit(f"{len(missing)} bank rows are not in the index (e.g. {missing[:3]}) -- rebuild the index")
    rows = [by_print[p] for p in bank.print_ids]
    groups = identity_groups(index.game, rows, mode)
    meta = dict(bank.meta)
    meta["grouping"] = grouping_meta(index.game, mode)
    meta["artGroups"] = [int(r["group"]) for r in rows]
    return Bank(bank.vectors, bank.print_ids, bank.card_ids, groups, meta)


def fingerprint(index: Index, model_sha: str, views: int) -> dict:
    """What a bank was built from, as short SHA-256 prefixes: the model, the
    sorted print ids, and each print's art file. Two banks with the same `id`
    were built from the same inputs; `printIds` alone says the same cards."""
    rows = sorted((p["printId"], p["image"]) for p in index.prints)
    h = lambda s: hashlib.sha256(s.encode()).hexdigest()[:16]
    print_ids = h("\n".join(pid for pid, _ in rows))
    images = h("\n".join(f"{pid} {hashlib.sha256(Path(img).read_bytes()).hexdigest()}" for pid, img in rows))
    return {"version": 1, "id": h(f"{model_sha} {views} {print_ids} {images}"), "model": model_sha,
            "views": views, "prints": len(rows), "printIds": print_ids, "images": images}


def release_bank(args, index: Index) -> tuple[Bank, Path, str]:
    """The bank of a released model directory (see the module docstring)."""
    from embedding import build_bank
    from model import load_checkpoint
    rel: Path = args.release.resolve()
    card_file = rel / "recognizer.json"
    if not card_file.exists():
        raise SystemExit(f"no recognizer.json in {rel}: is it a released recognizer directory? (bun run models fetch)")
    card = json.loads(card_file.read_text())
    weights = rel / card.get("weights", "weights.pt")
    if not weights.exists():
        raise SystemExit(f"no {weights.name} in {rel}: fetch the model again (bun run models fetch --force)")
    recipe = card.get("banks", {}).get(args.game)
    if recipe is None:
        print(f"note: {card['id']} has no released accept rule for {args.game}; using tau {DEFAULT_ACCEPT['tau']} "
              f"delta {DEFAULT_ACCEPT['delta']} and the game's own grouping (an uncalibrated, zero-shot bank)")
        recipe = {}
    mode = recipe.get("grouping", rule_for(args.game).mode) if args.grouping == "auto" else args.grouping

    device = pick_device(args.device or "cpu")
    model, ck = load_checkpoint(weights, device)
    sha = ck.get("source_sha256") or hashlib.sha256(weights.read_bytes()).hexdigest()[:16]
    run = ck["config"].get("run") or card.get("run")
    name = f"recog-{run}-{sha[:8]}"
    if name != card["id"]:
        raise SystemExit(f"{weights} is model {name}, but {card_file.name} says {card['id']}")
    bank = build_bank(model, index, device, views=args.views, built_at=False, meta={"model": {
        "run": run, "checkpoint": "best.pt", "step": ck["step"], "backbone": ck["config"]["backbone"],
        "dim": ck["config"]["dim"], "sha256": sha,
    }})
    bank = apply_grouping(bank, index, mode)
    meta = dict(bank.meta)
    meta["accept"] = dict(recipe.get("accept", DEFAULT_ACCEPT))
    for key in ("cropMode", "rotationRetry"):
        if key in recipe:
            meta[key] = recipe[key]
    meta["acceptSource"] = (f"released with {card['id']} ({card.get('release', 'unversioned')})" if "accept" in recipe
                            else "default rule, not calibrated for this game")
    meta["fingerprint"] = fingerprint(index, sha, args.views)
    if args.out is None:
        if rel.parent.name != "models":
            raise SystemExit(f"{rel} is not in a models/ directory: pass --out <bank.bin>")
        args.out = rel.parent.parent / args.game / "card_embeddings.v2.bin"
    return Bank(bank.vectors, bank.print_ids, bank.card_ids, bank.groups, meta), args.out, mode


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", required=True, choices=GAMES)
    ap.add_argument("--run", help="the run whose checkpoint embeds the bank")
    ap.add_argument("--release", type=Path, help="a released model directory (weights.pt + recognizer.json) instead of a run")
    ap.add_argument("--checkpoint", default="best.pt")
    ap.add_argument("--views", type=int, default=8)
    ap.add_argument("--device", default=None, help="auto, cpu, cuda, mps (default: auto; cpu with --release)")
    ap.add_argument("--grouping", choices=("auto",) + MODES, default="auto",
                    help="what a match's margin is measured against (default: the game's rule in identity.py)")
    ap.add_argument("--regroup", type=Path, help="re-key this existing bank's groups instead of embedding")
    ap.add_argument("--out", type=Path, help="write here (default: the run's card_embeddings.bin)")
    args = ap.parse_args()

    mode = rule_for(args.game).mode if args.grouping == "auto" else args.grouping
    index = Index.load(args.game)
    t0 = time.time()
    if args.regroup:
        bank = apply_grouping(read_bank(args.regroup), index, mode)
        out = args.out or args.regroup
    elif args.release:
        if args.run:
            ap.error("--run and --release are exclusive")
        bank, out, mode = release_bank(args, index)
    else:
        if not args.run:
            ap.error("--run (or --release) is required unless --regroup is given")
        from embedding import build_bank
        from model import load_checkpoint
        run = work_root() / args.game / "runs" / args.run
        ckpt = run / args.checkpoint
        device = pick_device(args.device or "auto")
        model, ck = load_checkpoint(ckpt, device)
        bank = build_bank(model, index, device, views=args.views, meta={"model": {
            "run": args.run, "checkpoint": args.checkpoint, "step": ck["step"], "backbone": ck["config"]["backbone"],
            "dim": ck["config"]["dim"], "sha256": hashlib.sha256(ckpt.read_bytes()).hexdigest()[:16],
        }})
        bank = apply_grouping(bank, index, mode)
        out = args.out or run / "card_embeddings.bin"
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    size = write_bank(out, bank)
    print(f"{len(bank.print_ids)} prints x {bank.dim}, {len(np.unique(bank.groups))} {mode} groups "
          f"({len(set(bank.meta['artGroups']))} art groups) in {time.time() - t0:.0f}s -> {out} ({size / 1e6:.2f} MB)")
    if "fingerprint" in bank.meta:
        fp = bank.meta["fingerprint"]
        print(f"fingerprint {fp['id']} (model {fp['model']}, {fp['prints']} prints {fp['printIds']}, art {fp['images']}), "
              f"accept tau {bank.meta['accept']['tau']} delta {bank.meta['accept']['delta']}"
              + (f", {bank.meta['cropMode']} crop" if "cropMode" in bank.meta else ""))


if __name__ == "__main__":
    main()
