"""Real crops: detector crops of labelled real frames, cut exactly as a runtime cuts them.

A dataset is a directory with labels.jsonl and the JPEGs it names (240x334, the
warp size). Each line is one detection (or one labelled box no detection found):

    {"id", "split", "group", "holdout": bool, "role": "pos" | "neg", "back": bool,
     "files": {"q": ..., "c": ..., "c90": ...}, "printId" (pos), "turnQ", "turnC" (pos)}

  q    the quad path: the detector's quad warped to the card (runtime retry: + 180)
  c    the box path: the detection box, turned a quarter CCW when wider than tall,
       squashed to 240x334; c90 is the same box turned once more before the squash
       (runtime retry: c, c90 and both of their 180 turns)
  turnQ / turnC  the turn that shows the card upright: q turned by turnQ quarter
       turns (0 or 2); for the box, 0 = c, 1 = c90, 2 = c turned 180, 3 = c90 turned 180

`holdout` marks whole recording groups kept out of training: the accept rule is
calibrated on them (`calibrate_real.py`), never on crops the model learned.
Build one from your own labelled frames: run your detector on them, match each
detection to a labelled card, and write both crops of every match as above.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from common import read_rgb

CROP_MODES = ("quad", "box")


@dataclass
class RealCrops:
    root: Path
    items: list[dict]

    @classmethod
    def load(cls, root: str | Path) -> "RealCrops":
        root = Path(root)
        items = [json.loads(line) for line in (root / "labels.jsonl").read_text().splitlines() if line.strip()]
        return cls(root, items)

    def select(self, holdout: bool | None = None, role: str | None = None) -> list[dict]:
        return [it for it in self.items if (holdout is None or bool(it.get("holdout")) == holdout)
                and (role is None or it["role"] == role)]

    def read(self, item: dict, kind: str) -> np.ndarray:
        return read_rgb(self.root / item["files"][kind])

    def upright(self, item: dict, mode: str) -> np.ndarray | None:
        """The crop of this mode turned upright (a positive), or as cut (a negative)."""
        if mode == "quad":
            if "q" not in item["files"]:
                return None
            img = self.read(item, "q")
            return np.ascontiguousarray(img[::-1, ::-1]) if item.get("turnQ", 0) == 2 else img
        t = item.get("turnC", 0)
        img = self.read(item, "c90" if t in (1, 3) else "c")
        return np.ascontiguousarray(img[::-1, ::-1]) if t >= 2 else img


def score(model, bank, crops: RealCrops, items: list[dict], mode: str, device) -> dict:
    """Every item's LOOKS, embedded the way the runtime embeds them: quad = [the warp, its
    180 turn]; box = [c, c turned 180, c90, c90 turned 180] (looks 0 and 1 are the
    upright pair, 2 and 3 the quarter turn). Per look: score, margin, best row, right.
    Items without a crop of this mode (no detector quad) are never shown. `decide`
    applies the runtime's accept and retry rule to them."""
    from bankio import correct, match
    from embedding import embed

    kinds = ["q"] if mode == "quad" else ["c", "c90"]
    rows = {p: i for i, p in enumerate(bank.print_ids)}
    n, L = len(items), 2 * len(kinds)
    S = np.full((n, L), -1.0, np.float32)
    M = np.full((n, L), -1.0, np.float32)
    B = np.zeros((n, L), np.int64)
    has = np.array([all(k in it["files"] for k in kinds) for it in items])
    idx = np.flatnonzero(has)
    for j, k in enumerate(kinds):
        loads = [(lambda it=items[i], k=k: crops.read(it, k)) for i in idx]
        if not loads:
            continue
        q, qr = embed(model, loads, device, rotate180=True)
        for t, emb in enumerate((q, qr)):
            m = match(bank, emb)
            S[idx, 2 * j + t], M[idx, 2 * j + t], B[idx, 2 * j + t] = m.score, m.margin, m.best
    positive = np.array([it["role"] == "pos" for it in items])
    true = np.array([rows.get(it.get("printId"), -1) if it["role"] == "pos" else -1 for it in items], np.int64)
    OK = np.stack([correct(bank, B[:, t], true) & has for t in range(L)], 1)
    return {"S": S, "M": M, "B": B, "OK": OK, "positive": positive, "has": has}


def decide(S: np.ndarray, M: np.ndarray, tau: float, delta: float, retry: bool) -> tuple[np.ndarray, np.ndarray]:
    """The runtime's rule (scan-core matchEmbedding + chooseLook): the upright pair (looks 0
    and 1) is matched first, the 180 turn winning only on a strictly higher score; if that
    look is accepted it is shown. Otherwise, with the retry, every accepted look of all
    four competes and the highest score is shown; with none accepted nothing is.
    Returns (shown, chosen look) per item."""
    acc = (S >= tau) & (M >= delta)
    first = (S[:, 1] > S[:, 0]).astype(np.int64)
    n = len(S)
    first_ok = acc[np.arange(n), first]
    if not retry or S.shape[1] < 4:
        return first_ok, first
    masked = np.where(acc, S, -np.inf)
    alt = masked.argmax(1)
    return first_ok | acc.any(1), np.where(first_ok, first, alt)


def outcome(s: dict, tau: float, delta: float, retry: bool) -> tuple[np.ndarray, np.ndarray]:
    """(shown, shown-and-right) per item under the rule."""
    shown, look = decide(s["S"], s["M"], tau, delta, retry)
    right = shown & s["OK"][np.arange(len(look)), look] & s["positive"]
    return shown, right


def calibrate_grid(s: dict, retry: bool, max_wrong: float = 0.015, min_delta: float = 0.01) -> dict | None:
    """The grid (tau 0.40..0.90 step 0.02, delta min_delta..0.15 step 0.01) under the
    runtime's rule (`decide`): the most positives named right with wrong-of-shown <= max_wrong,
    a shown negative being wrong; ties: lower wrong, higher tau, higher delta."""
    best = None
    for tau in np.round(np.arange(0.40, 0.9001, 0.02), 2):
        for delta in np.round(np.arange(min_delta, 0.1501, 0.01), 2):
            r = rates_at(s, float(tau), float(delta), retry)
            if r["right"] + r["wrong"] == 0 or r["wrongOfShown"] > max_wrong:
                continue
            key = (r["right"], -r["wrongOfShown"], float(tau), float(delta))
            if best is None or key > best[0]:
                best = (key, r)
    return None if best is None else best[1]


def rates_at(s: dict, tau: float, delta: float, retry: bool) -> dict:
    shown, right = outcome(s, tau, delta, retry)
    pos = s["positive"]
    n_right, n_wrong = int(right.sum()), int((shown & ~right).sum())
    return {"tau": tau, "delta": delta, "retry": retry, "namedRight": n_right / max(1, int(pos.sum())),
            "wrongOfShown": n_wrong / max(1, n_right + n_wrong), "right": n_right, "wrong": n_wrong,
            "top1": float((s["OK"][:, 0] | s["OK"][:, 1])[pos].mean()) if pos.any() else 0.0,
            "positives": int(pos.sum()), "negatives": int((~pos).sum()),
            "negativesShown": int((shown & ~pos).sum())}
