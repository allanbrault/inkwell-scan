"""Running the embedder over images, building a bank, and the evaluation query
sets. Shared by train.py (per-epoch validation), bank.py and evaluate.py so the
three can never measure different things.
"""
from __future__ import annotations

import hashlib
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import numpy as np
import torch

from augment import bank_view, synth_capture, synth_negative
from bankio import Bank
from common import Index, card_backs, read_rgb, reference_card, to_model_input, warp_card
from data import RenderItem, render_split

LoadFn = Callable[[], np.ndarray]


@torch.no_grad()
def embed(model, loaders: list[LoadFn], device, batch: int = 128, threads: int = 8,
          rotate180: bool = False) -> np.ndarray | tuple[np.ndarray, np.ndarray]:
    """Embed every image the loaders produce (240x334 uint8 RGB).

    With rotate180, also embeds each image turned upside down and returns both,
    the way the runtime does (its corner order is geometric, not semantic).
    """
    model.eval()
    dim = model.dim
    out = np.zeros((len(loaders), dim), np.float32)
    out_r = np.zeros((len(loaders), dim), np.float32) if rotate180 else None
    with ThreadPoolExecutor(threads) as ex:
        for s in range(0, len(loaders), batch):
            imgs = list(ex.map(lambda f: to_model_input(f()), loaders[s:s + batch]))
            x = torch.from_numpy(np.stack(imgs)).permute(0, 3, 1, 2).to(device)
            out[s:s + len(imgs)] = model(x).float().cpu().numpy()
            if rotate180:
                out_r[s:s + len(imgs)] = model(torch.flip(x, dims=(2, 3))).float().cpu().numpy()
    return (out, out_r) if rotate180 else out


def _clean(path: str) -> LoadFn:
    return lambda: reference_card(read_rgb(path))


def _bank_view(path: str, seed: int) -> LoadFn:
    return lambda: bank_view(read_rgb(path), seed)


def build_bank(model, index: Index, device, views: int = 8, batch: int = 128, meta: dict | None = None,
               built_at: bool = True) -> Bank:
    """One row per print: the mean of its clean view and views-1 mild seeded views.

    The views are seeded by the print id, so the same model, prints and art give
    the same rows. built_at=False leaves the build time out of the metadata, for
    a bank that must come out byte-identical (bank.py --release)."""
    loaders: list[LoadFn] = []
    for p in index.prints:
        loaders.append(_clean(p["image"]))
        seed0 = int(hashlib.sha1(p["printId"].encode()).hexdigest()[:8], 16)
        for v in range(views - 1):
            loaders.append(_bank_view(p["image"], seed0 + v))
    e = embed(model, loaders, device, batch).reshape(len(index.prints), views, -1).mean(axis=1)
    e /= np.linalg.norm(e, axis=1, keepdims=True)
    m = {"gameId": index.game, "views": views, "builtAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
         "accept": {"tau": 0.6, "delta": 0.05}}
    if not built_at:
        del m["builtAt"]
    m.update(meta or {})
    return Bank(e.astype(np.float32), [p["printId"] for p in index.prints], [p["cardId"] for p in index.prints],
                np.array([p["group"] for p in index.prints]), m)


# ---------------------------------------------------------------------------
# query sets


@dataclass
class QuerySet:
    name: str
    loaders: list[LoadFn]
    rows: np.ndarray            # the bank row (print) each query really is

    def __len__(self) -> int:
        return len(self.loaders)


def _render(item: RenderItem, seed: int, jitter: float) -> LoadFn:
    def f():
        img = read_rgb(item.path)
        c = np.asarray(item.corners, np.float32)
        if jitter:
            rng = np.random.default_rng(seed)
            c = c + rng.normal(0, jitter * float(np.linalg.norm(c[2] - c[0])), c.shape)
        return warp_card(img, c)
    return f


def _synth(path: str, other: str, seed: int, strength: float) -> LoadFn:
    def f():
        rng = np.random.default_rng(seed)
        return synth_capture(read_rgb(path), rng, read_rgb(other), strength)
    return f


def _negative(seed: int, backs: list[str]) -> LoadFn:
    def f():
        img, _ = synth_negative(np.random.default_rng(seed), [read_rgb(p) for p in backs], 0.8)
        return img
    return f


def _real(item: dict, root: Path) -> LoadFn:
    def f():
        img = read_rgb(root / item["image"])
        return warp_card(img, np.asarray(item["corners"], np.float32)) if item.get("corners") else reference_card(img)
    return f


def query_sets(index: Index, renders: list[RenderItem], val_frac: float, limit: int = 3000,
               jitter: float = 0.012, seed: int = 7, real: Path | None = None) -> list[QuerySet]:
    """The sets every run is scored on.

    render-seen    held-out close-up RENDERS (the val split) of cards the model trained on
    render-unseen  close-up renders of the holdout groups: cards never trained on at all
    scene-seen     the same two for faces cut from multi-card scenes (small cards,
    scene-unseen   neighbours, stream compression)
    art-unseen     art-stream captures of holdout cards, for runs with few renders
    art-seen       art-stream captures of trained cards
    negative       backs, empty table, hands: no card at all (true row -1)
    real           a labelled real-scan set, when --real points at one (see README)

    Render queries get a small, seeded corner error (a detector is never exact).
    """
    rows = {p["printId"]: i for i, p in enumerate(index.prints)}
    rng = np.random.default_rng(seed)
    hold = [p for p in index.prints if p["holdout"]]
    seen = [p for p in index.prints if not p["holdout"]]
    holdout_ids = {p["printId"] for p in hold}

    def cap(items: list) -> list:
        if len(items) <= limit:
            return items
        keep = rng.choice(len(items), limit, replace=False)
        return [items[i] for i in sorted(keep)]

    sets: list[QuerySet] = []
    for kind, prefix in (("closeup", "render"), ("scene", "scene")):
        mine = [r for r in renders if r.kind == kind]
        rs = cap([r for r in mine if r.print_id not in holdout_ids and render_split(r, val_frac) == "val"])
        sets.append(QuerySet(f"{prefix}-seen", [_render(r, seed + i, jitter) for i, r in enumerate(rs)],
                             np.array([rows[r.print_id] for r in rs], dtype=np.int64)))
        ru = cap([r for r in mine if r.print_id in holdout_ids])
        sets.append(QuerySet(f"{prefix}-unseen", [_render(r, seed + i, jitter) for i, r in enumerate(ru)],
                             np.array([rows[r.print_id] for r in ru], dtype=np.int64)))
    all_paths = [p["image"] for p in index.prints]
    for name, pool in (("art-unseen", hold), ("art-seen", seen)):
        ps = cap(pool)
        sets.append(QuerySet(name, [
            _synth(p["image"], all_paths[(i * 7919) % len(all_paths)], seed * 1000 + i, 0.8) for i, p in enumerate(ps)
        ], np.array([rows[p["printId"]] for p in ps], dtype=np.int64)))
    backs = [str(p) for p in card_backs(index.game)]
    n_neg = min(limit, 1000)
    sets.append(QuerySet("negative", [_negative(seed * 7000 + i, backs) for i in range(n_neg)],
                         np.full(n_neg, -1, dtype=np.int64)))
    if real is not None:
        import json
        items = [json.loads(line) for line in (real / "labels.jsonl").read_text().splitlines() if line.strip()]
        items = [it for it in items if it["printId"] in rows]
        sets.append(QuerySet("real", [_real(it, real) for it in items],
                             np.array([rows[it["printId"]] for it in items], dtype=np.int64)))
    return [s for s in sets if len(s)]

