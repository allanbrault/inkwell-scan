#!/usr/bin/env python3
"""Add the prints a game's shipped bank lacks, without rebuilding it.

    recog/.venv/bin/python recog/bank_update.py --game mtg

The daily card update runs on a fresh machine that has the committed bank
(data/<game>/recognition/card_embeddings[.zeroshot].bin) and the art of the
NEW prints only, never the rest. So instead of bank.py's full rebuild this
embeds just the prints in data/<game>/recognition/prints.json that the bank
does not hold, with bank.py's own recipe (embedding.build_bank: the mean of the
clean art and 7 mild seeded views), and appends them. Rows already in the bank
are never touched, and neither is its metadata (model, accept rule), so the
site keeps asking for the same model directory and accept rule.

Weights: recog/checkpoints/<run>.pt, a slim copy (weights only, 4 MB) of the
run's best.pt, committed so a fresh checkout can embed. It carries the full
checkpoint's hash, and the update refuses a bank built with another one.

Identity groups: index.py groups prints by an art signature over the whole
corpus, which needs all the art. Here a new print joins the ART group of the
existing row (or earlier new print) whose embedding is within --same-art
cosine, else it starts an art group of its own: a same-art reprint must not
count as a rival of its original in the accept rule's margin. A bank whose
`groups` are name or card level (metadata `grouping`, see identity.py) keeps
its art groups in `artGroups`; there the new print then joins the identity
group of the existing rows that are the same card, by the same rule bank.py
used, else starts one.
"""
from __future__ import annotations

import argparse
import json
import time
from datetime import datetime, timezone

import numpy as np

from bankio import Bank, read_bank, write_bank
from common import GAMES, HERE, Index, data_root, pick_device, print_image_path, print_index_path
from embedding import build_bank
from identity import identity_groups
from model import load_checkpoint

import torch


def bank_path(game: str, variant: str):
    name = "card_embeddings.zeroshot.bin" if variant == "zeroshot" else "card_embeddings.bin"
    return data_root() / game / "recognition" / name


def extend_identity_groups(game: str, mode: str, bank: Bank, added: Bank, art: list[int], prints: list[dict]) -> list[int]:
    """The bank's identity groups, extended to the added rows: a new print joins the
    group of the existing rows that identity.py puts with it, else starts one."""
    names = {p["printId"]: p.get("name") for p in prints}
    ids = bank.print_ids + added.print_ids
    cards = bank.card_ids + added.card_ids
    rows = [{"printId": p, "cardId": c, "name": names.get(p), "group": g} for p, c, g in zip(ids, cards, art)]
    comp = identity_groups(game, rows, mode)
    old = len(bank.print_ids)
    groups = [int(g) for g in bank.groups]
    of_comp: dict[int, int] = {}
    for i in range(old):
        of_comp.setdefault(int(comp[i]), groups[i])
    nxt = (max(groups) + 1) if groups else 0
    for i in range(old, len(ids)):
        c = int(comp[i])
        if c not in of_comp:
            of_comp[c] = nxt
            nxt += 1
        groups.append(of_comp[c])
    return groups


def join_groups(vectors: np.ndarray, added: np.ndarray, groups: list[int], same_art: float) -> tuple[list[int], int]:
    """`groups` extended to the added rows: a row joins its nearest row's group when they are
    the same art, else starts one. Returns the groups and how many rows joined."""
    out = list(groups)
    nxt = (max(out) + 1) if out else 0
    joined = 0
    for row in added:
        best = int(np.argmax(vectors @ row)) if len(vectors) else -1
        if best >= 0 and float(vectors[best] @ row) >= same_art:
            out.append(out[best])
            joined += 1
        else:
            out.append(nxt)
            nxt += 1
        vectors = np.vstack([vectors, row[None, :]])
    return out, joined


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", required=True, choices=GAMES)
    ap.add_argument("--variant", choices=["trained", "zeroshot"], help="which bank (default: the one the game has)")
    ap.add_argument("--same-art", type=float, default=0.985, help="cosine above which a new print joins a row's group")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--dry-run", action="store_true", help="report what would be added, write nothing")
    args = ap.parse_args()

    variant = args.variant or ("trained" if bank_path(args.game, "trained").exists() else "zeroshot")
    path = bank_path(args.game, variant)
    if not path.exists():
        raise SystemExit(f"{args.game}: no {variant} bank at {path}; build one with bank.py first")
    bank = read_bank(path)
    model_meta = bank.meta.get("model", {})
    run = model_meta.get("run")

    known = set(bank.print_ids)
    prints = json.loads(print_index_path(args.game).read_text())["prints"]
    new = [p for p in prints if p["printId"] not in known]
    with_art = [p for p in new if print_image_path(args.game, p).exists()]
    print(f"{args.game} ({variant} bank, {run}): {len(bank.print_ids)} rows, {len(new)} new prints, {len(with_art)} with art on disk")
    if not with_art or args.dry_run:
        return

    ckpt = HERE / "checkpoints" / f"{run}.pt"
    if not ckpt.exists():
        raise SystemExit(f"no committed weights for run '{run}' at {ckpt}")
    device = pick_device(args.device)
    model, ck = load_checkpoint(ckpt, device)
    if ck.get("source_sha256") != model_meta.get("sha256"):
        raise SystemExit(f"{ckpt.name} is from checkpoint {ck.get('source_sha256')}, the bank from {model_meta.get('sha256')}")

    t0 = time.time()
    index = Index(game=args.game, prints=[{"printId": p["printId"], "cardId": p["cardId"],
                                           "image": str(print_image_path(args.game, p)), "group": -1}
                                          for p in with_art], groups=[])
    added = build_bank(model, index, device, views=int(bank.meta.get("views", 8)))

    vectors = bank.vectors.astype(np.float32)
    mode = bank.meta.get("grouping", {}).get("mode", "art")
    if mode != "art" and "artGroups" not in bank.meta:
        raise SystemExit(f"{path}: {mode}-level groups without artGroups; rebuild it with bank.py")
    # The art groups are `artGroups` whenever the bank has them, whatever its grouping: art_groups_audit.py
    # corrects that table alone, so `groups` may hold an older partition.
    art, joined = join_groups(vectors, added.vectors, [int(g) for g in bank.meta.get("artGroups", bank.groups)], args.same_art)
    meta = dict(bank.meta)
    if mode == "art":
        groups, _ = join_groups(vectors, added.vectors, [int(g) for g in bank.groups], args.same_art)
    else:
        groups = extend_identity_groups(args.game, mode, bank, added, art, prints)
    if "artGroups" in meta:
        meta["artGroups"] = art

    meta["updatedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    out = Bank(np.vstack([vectors, added.vectors]), bank.print_ids + added.print_ids, bank.card_ids + added.card_ids, np.array(groups), meta)
    size = write_bank(path, out)
    print(f"  +{len(added.print_ids)} rows ({joined} joined an existing art group) in {time.time() - t0:.0f}s"
          f" -> {path} ({size / 1e6:.2f} MB)")


if __name__ == "__main__":
    torch.set_grad_enabled(False)
    main()
