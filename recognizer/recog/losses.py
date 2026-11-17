"""Training objectives.

ArcFace over identity groups teaches the embedding to separate cards with an
angular safety margin. On its own it would happily learn "what a render of
card 1-15 looks like" without ever relating it to the CLEAN catalog art the
bank is built from, so a second term pulls every degraded view toward its own
card's clean-art embedding (cross-domain InfoNCE). That bridge is what lets a
bank built from catalog art match a camera crop -- including cards the model
never trained on. A third term keeps what is not a card face (a back, the
table, a hand) away from every card, so the accept rule can afford a lower
threshold without naming the table.
"""
from __future__ import annotations

import math

import torch
import torch.nn as nn
import torch.nn.functional as F


class ArcFace(nn.Module):
    def __init__(self, dim: int, classes: int, s: float = 32.0, m: float = 0.2):
        super().__init__()
        self.weight = nn.Parameter(torch.empty(classes, dim))
        nn.init.xavier_uniform_(self.weight)
        self.s, self.m = s, m
        self.cos_m, self.sin_m = math.cos(m), math.sin(m)
        self.th = math.cos(math.pi - m)
        self.mm = math.sin(math.pi - m) * m

    def forward(self, emb: torch.Tensor, labels: torch.Tensor) -> torch.Tensor:
        cos = F.linear(emb, F.normalize(self.weight, dim=1)).clamp(-1 + 1e-7, 1 - 1e-7)
        sin = torch.sqrt(1.0 - cos * cos)
        phi = cos * self.cos_m - sin * self.sin_m
        phi = torch.where(cos > self.th, phi, cos - self.mm)    # keep it monotonic past pi - m
        onehot = F.one_hot(labels, cos.shape[1]).to(cos.dtype)
        logits = self.s * (onehot * phi + (1 - onehot) * cos)
        return F.cross_entropy(logits, labels)


def clean_infonce(views: torch.Tensor, view_labels: torch.Tensor,
                  anchors: torch.Tensor, anchor_labels: torch.Tensor, t: float = 0.07) -> torch.Tensor:
    """Each degraded view must pick its own card's clean anchor out of the batch's anchors.

    The batch sampler puts exactly one clean anchor per group in a batch, so the
    target index is unique.
    """
    logits = views @ anchors.T / t
    target = (view_labels[:, None] == anchor_labels[None, :]).float().argmax(dim=1)
    return F.cross_entropy(logits, target)


def negative_hinge(neg: torch.Tensor, is_back: torch.Tensor, cards: torch.Tensor,
                   margin: float = 0.55, back_margin: float = 0.5, back_weight: float = 4.0) -> torch.Tensor:
    """A negative's best similarity to any card must stay under a margin.

    `cards` are unit vectors standing for every card: the batch's clean anchors
    and the ArcFace class centres (detached, so only the negative moves). Card
    backs get a lower margin and more weight: a back is the
    non-card a scanner sees most, and the one most like a card.
    """
    best = (neg @ cards.T).max(dim=1).values
    m = torch.where(is_back, torch.full_like(best, back_margin), torch.full_like(best, margin))
    w = torch.where(is_back, torch.full_like(best, back_weight), torch.ones_like(best))
    return (w * F.relu(best - m)).sum() / w.sum()
