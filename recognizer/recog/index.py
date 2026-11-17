#!/usr/bin/env python3
"""Build the recognizer's index for one game: which prints have art, and which
prints are the same picture (identity groups).

    recog/.venv/bin/python recog/index.py --game lorcana

Reads the print index `bun run recognition prints <game>` writes
(data/<game>/recognition/prints.json) and the art it points at, and writes
recog/work/<game>/index.json:

    {"game", "groups", "prints": [{printId, cardId, image, group, holdout, name, set}]}

Groups: prints whose art is a near-duplicate (a 256-bit difference hash within
--dup-bits of each other, compared through 8 bands of 32 bits so the search is
not quadratic) are joined with union-find. A Lorcana reprint and its original
become one group; so do the MTG printings Scryfall lists as separate artworks
but that scan identically.

Holdout: --holdout of the GROUPS (by a stable hash, so it never moves) is left
out of training entirely and only shows up in the bank. Evaluating on them is
the only honest answer to "does a new set work without retraining?".
"""
from __future__ import annotations

import argparse
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from common import GAMES, Index, art_signature, print_image_path, print_index_path, read_rgb, stable_fraction


def _signature(path: str) -> np.ndarray | None:
    try:
        return np.packbits(art_signature(read_rgb(path)))
    except Exception:
        return None


def group_prints(sigs: list[np.ndarray], dup_bits: int) -> list[int]:
    """Union-find over near-duplicate signatures; returns a group index per print."""
    n = len(sigs)
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    bits = np.stack([np.unpackbits(s) for s in sigs]) if n else np.zeros((0, 256), np.uint8)
    packed = np.stack(sigs) if n else np.zeros((0, 32), np.uint8)
    # 8 bands of 4 bytes: two signatures within dup_bits (< 8) share at least one band exactly
    for band in range(8):
        buckets: dict[bytes, list[int]] = {}
        for i in range(n):
            buckets.setdefault(packed[i, band * 4:(band + 1) * 4].tobytes(), []).append(i)
        for members in buckets.values():
            if len(members) < 2:
                continue
            for a_i, a in enumerate(members):
                for b in members[a_i + 1:]:
                    if find(a) != find(b) and int(np.count_nonzero(bits[a] != bits[b])) <= dup_bits:
                        parent[find(a)] = find(b)
    roots: dict[int, int] = {}
    return [roots.setdefault(find(i), len(roots)) for i in range(n)]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", required=True, choices=GAMES)
    ap.add_argument("--dup-bits", type=int, default=6, help="max differing bits (of 256) for 'same art' (< 8)")
    ap.add_argument("--holdout", type=float, default=0.03, help="share of groups never trained on")
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()
    if not 0 <= args.dup_bits < 8:
        sys.exit("--dup-bits must be in [0, 8): the banded search only guarantees recall below 8")

    src = print_index_path(args.game)
    if not src.exists():
        sys.exit(f"no print index at {src} -- run: bun run recognition prints {args.game}")
    prints = json.loads(src.read_text())["prints"]
    paths = [str(print_image_path(args.game, p)) for p in prints]
    present = [i for i, p in enumerate(paths) if Path(p).exists()]
    print(f"{args.game}: {len(prints)} prints in {src}, {len(present)} with art on disk")
    if not present:
        sys.exit("no art on disk -- for lorcana run `bun run lorcana images`, otherwise `bun run recognition images <game>`")

    with ProcessPoolExecutor(args.workers) as ex:
        sigs = list(ex.map(_signature, [paths[i] for i in present], chunksize=64))
    keep = [(i, s) for i, s in zip(present, sigs) if s is not None]
    if len(keep) < len(present):
        print(f"  {len(present) - len(keep)} unreadable images skipped")
    groups = group_prints([s for _, s in keep], args.dup_bits)

    # group key = smallest printId in the group: stable whatever order prints come in
    members: dict[int, list[str]] = {}
    for (i, _), g in zip(keep, groups):
        members.setdefault(g, []).append(prints[i]["printId"])
    holdout = {g for g, ids in members.items() if stable_fraction(min(ids), "holdout") < args.holdout}

    out = []
    for (i, _), g in zip(keep, groups):
        p = prints[i]
        out.append({
            "printId": p["printId"], "cardId": p["cardId"], "image": paths[i], "group": g,
            "holdout": g in holdout, "name": p.get("name"), "set": p.get("setCode"),
        })
    index = Index(game=args.game, prints=out, groups=len(members))
    path = index.save()
    multi = sum(1 for ids in members.values() if len(ids) > 1)
    print(f"  {len(out)} prints -> {len(members)} identity groups ({multi} with more than one print), "
          f"{len(holdout)} groups held out")
    print(f"  -> {path}")


if __name__ == "__main__":
    main()
