"""Training data: rendered crops, the art stream, negatives, and the batch sampler.

A training batch is P identity groups x (K degraded views + 1 clean anchor),
plus a share of negatives. Each degraded view is a render of that card (a
close-up or a face cut from a scene, when the renderer drew one) with
probability --render-prob, otherwise an art-stream view (`synth_capture`). The
clean anchor is the reference art exactly as the bank sees it, and is what the
cross-domain InfoNCE term pulls the views toward. A negative (`synth_negative`:
a card back, an empty table, a hand) has label NEG or NEG_BACK and is what the
negative hinge keeps away from every card.

Items are addressed by a key tuple (kind, group, seed) so the Dataset is a pure
function of its key: workers can be forked or spawned (macOS), and a resumed
run sees the same data stream as an uninterrupted one.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
import torch
from torch.utils.data import Dataset, Sampler

from augment import Geometry, render_view, synth_capture, synth_negative
from common import INPUT_H, INPUT_W, Index, card_backs, read_reference, read_rgb, stable_fraction

KIND_ART, KIND_RENDER, KIND_CLEAN, KIND_NEG, KIND_REAL = 0, 1, 2, 3, 4
REAL_STRENGTH = 0.25            # a real crop is already a camera's: only a light finish on top
NEG, NEG_BACK = -1, -2          # labels of negatives: anything, and a card back


@dataclass
class RenderItem:
    path: str
    corners: list
    print_id: str
    kind: str = "closeup"       # "closeup" (--scenario recog) or "scene" (recog-scenes)


def load_renders(dirs: list[Path], index: Index) -> list[RenderItem]:
    """Every usable crop under the given render dirs whose print is in the index."""
    known = index.by_print()
    items: list[RenderItem] = []
    for d in dirs:
        meta = Path(d) / "meta"
        if not meta.is_dir():
            continue
        for m in sorted(meta.glob("*.json")):
            j = json.loads(m.read_text())
            if j.get("skipped") or j.get("art") not in known:
                continue
            items.append(RenderItem(str(Path(d) / "crops" / f"{j['id']}.jpg"), j["corners"], j["art"],
                                    j.get("kind", "closeup")))
    return items


def render_split(item: RenderItem, val_frac: float) -> str:
    return "val" if stable_fraction(item.path, "render-val") < val_frac else "train"


def to_u8_input(img: np.ndarray) -> torch.Tensor:
    """A finished 240x334 card -> the model input as uint8 CHW (the training loop
    divides by 255 on the device: a quarter of the float32 bytes between processes)."""
    if img.shape[:2] != (INPUT_H, INPUT_W):
        img = cv2.resize(img, (INPUT_W, INPUT_H), interpolation=cv2.INTER_AREA)
    return torch.from_numpy(np.ascontiguousarray(img)).permute(2, 0, 1).contiguous()


class TrainSet(Dataset):
    """Keys are (kind, class_index, seed); returns (image CHW uint8, class, is_clean, strength).

    With `gpu_finish` the image is the raw 240x334 warp and `strength` is what
    gpu_augment.finish_batch must apply (0: none, the clean anchor); otherwise
    `finish` already ran here and the image is the 224x160 model input.
    """

    def __init__(self, index: Index, renders: list[RenderItem], val_frac: float, gpu_finish: bool = False,
                 geometry: Geometry | None = None, real=None, real_neg_share: float = 0.0):
        """`geometry`: how views are cut (augment.Geometry; None = the original quad warp).
        `real`: a realcrops.RealCrops; its NON-holdout positives become KIND_REAL views of
        their print's class, its non-holdout negatives join the negatives at `real_neg_share`."""
        self.index = index
        self.gpu_finish = gpu_finish
        self.geometry = geometry
        self.real = real
        self.real_neg_share = real_neg_share
        self._backs: list[np.ndarray] | None = None
        groups = sorted({p["group"] for p in index.prints if not p["holdout"]})
        self.class_of_group = {g: c for c, g in enumerate(groups)}
        self.group_of_class = groups
        self.art_by_class: list[list[str]] = [[] for _ in groups]
        for p in index.prints:
            c = self.class_of_group.get(p["group"])
            if c is not None:
                self.art_by_class[c].append(p["image"])
        by_print = index.by_print()
        self.renders_by_class: list[list[RenderItem]] = [[] for _ in groups]
        for r in renders:
            c = self.class_of_group.get(by_print[r.print_id]["group"])
            if c is not None and render_split(r, val_frac) == "train":
                self.renders_by_class[c].append(r)
        self.all_art = [p["image"] for p in index.prints]
        self.backs = [str(p) for p in card_backs(index.game)]
        self.real_by_class: list[list[dict]] = [[] for _ in groups]
        self.real_negs: list[dict] = []
        if real is not None:
            for it in real.select(holdout=False, role="pos"):
                p = by_print.get(it.get("printId"))
                c = None if p is None else self.class_of_group.get(p["group"])
                if c is not None:
                    self.real_by_class[c].append(it)
            self.real_negs = real.select(holdout=False, role="neg")

    @property
    def classes(self) -> int:
        return len(self.group_of_class)

    def __len__(self) -> int:                            # nominal; the sampler drives everything
        return self.classes

    def _art(self, path: str) -> np.ndarray:
        return read_reference(self.index.game, path)

    def _out(self, img: np.ndarray, label: int, is_clean: bool, strength: float):
        if self.gpu_finish:
            return torch.from_numpy(np.ascontiguousarray(img)).permute(2, 0, 1).contiguous(), label, is_clean, strength
        return to_u8_input(img), label, is_clean, 0.0

    def __getitem__(self, key):
        kind, c, seed = key
        rng = np.random.default_rng(seed)
        raw = self.gpu_finish
        if kind == KIND_NEG:
            if self.real_negs and rng.random() < self.real_neg_share:
                it = self.real_negs[int(rng.integers(0, len(self.real_negs)))]
                kinds = sorted(it["files"])
                img = self.real.read(it, kinds[int(rng.integers(0, len(kinds)))])
                if rng.random() < 0.5:
                    img = np.ascontiguousarray(img[::-1, ::-1])
                return self._out(img, NEG_BACK if it.get("back") else NEG, False, REAL_STRENGTH)
            if self._backs is None:                      # decoded once per worker
                self._backs = [self._art(p) for p in self.backs]
            s = float(rng.uniform(0.3, 1.2))
            img, is_back = synth_negative(rng, self._backs, s, raw=raw, geometry=self.geometry)
            return self._out(img, NEG_BACK if is_back else NEG, False, s)
        if kind == KIND_REAL:
            items = self.real_by_class[c]
            it = items[int(rng.integers(0, len(items)))]
            mode = "quad" if "q" in it["files"] and rng.random() < 0.5 else "box"
            img = self.real.upright(it, mode)
            if not raw:
                from augment import finish
                img = finish(img, rng, REAL_STRENGTH)
            return self._out(img, c, False, REAL_STRENGTH)
        arts = self.art_by_class[c]
        art_path = arts[int(rng.integers(0, len(arts)))]
        if kind == KIND_CLEAN:
            return self._out(self._art(art_path), c, True, 0.0)
        if kind == KIND_RENDER:
            r = self.renders_by_class[c][int(rng.integers(0, len(self.renders_by_class[c])))]
            s = float(rng.uniform(0.3, 1.0))
            img = render_view(read_rgb(r.path), np.array(r.corners), rng, strength=s, raw=raw, geometry=self.geometry)
        else:
            other_path = self.all_art[int(rng.integers(0, len(self.all_art)))]
            other = self._art(other_path) if other_path != art_path else None
            s = float(rng.uniform(0.3, 1.2))
            img = synth_capture(self._art(art_path), rng, other, strength=s, raw=raw, geometry=self.geometry)
        return self._out(img, c, False, s)


class PKSampler(Sampler):
    """P classes x (K views + 1 clean anchor) per batch, plus negatives, seeded by step.

    `neg_share` is the share of a batch's rows that are negatives (8% is a
    good start): n = share / (1 - share) x the positive rows.
    """

    def __init__(self, ds: TrainSet, p: int, k: int, render_prob: float, steps: int, seed: int,
                 start_step: int = 0, neg_share: float = 0.0, real_share: float = 0.0, real_prob: float = 0.75):
        """`real_share` of the P classes come from the classes with real crops, and each of
        their K views is a real crop with probability `real_prob` (0.15 x 0.75: ~11% of the
        degraded views are real), so a few thousand real faces are seen often but never
        dominate a batch."""
        self.ds, self.p, self.k, self.render_prob = ds, min(p, ds.classes), k, render_prob
        self.steps, self.seed, self.start = steps, seed, start_step
        self.n_neg = int(round(neg_share / (1 - neg_share) * self.p * (k + 1))) if neg_share > 0 else 0
        self.real_classes = [c for c, r in enumerate(getattr(ds, "real_by_class", [])) if r]
        self.n_real = min(len(self.real_classes), int(round(real_share * self.p))) if real_share > 0 else 0
        self.real_prob = real_prob

    def __len__(self) -> int:
        return max(0, self.steps - self.start)

    def __iter__(self):
        for step in range(self.start, self.steps):
            rng = np.random.default_rng((self.seed, step))
            real: set[int] = set()
            if self.n_real:
                real = {int(c) for c in rng.choice(self.real_classes, self.n_real, replace=False)}
                rest = rng.choice(np.setdiff1d(np.arange(self.ds.classes), list(real)), self.p - self.n_real, replace=False)
                classes = list(real) + [int(c) for c in rest]
            else:
                classes = rng.choice(self.ds.classes, self.p, replace=False)
            batch = []
            for c in classes:
                c = int(c)
                has_render = bool(self.ds.renders_by_class[c])
                for _ in range(self.k):
                    if c in real and rng.random() < self.real_prob:
                        kind = KIND_REAL
                    else:
                        kind = KIND_RENDER if has_render and rng.random() < self.render_prob else KIND_ART
                    batch.append((kind, c, int(rng.integers(0, 2**62))))
                batch.append((KIND_CLEAN, c, int(rng.integers(0, 2**62))))
            batch += [(KIND_NEG, -1, int(rng.integers(0, 2**62))) for _ in range(self.n_neg)]
            yield batch


def worker_init(_):
    cv2.setNumThreads(1)                                 # workers are the parallelism
