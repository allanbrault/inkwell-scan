"""Which bank rows are the same CARD: the groups the accept rule's margin is measured against.

The margin is the best row's score minus the best score of a row in a DIFFERENT
group. With art-level groups (index.py: near-duplicate art) an alt art, a
showcase or a reprint with new art is a rival of its own card, so a card with
several arts often fails delta although every close candidate names the same
card. Measuring the margin at name level names those cards without letting
more wrong names through.

The shown card never changes: it is always the best-matching row's print (the
argmax over every row). Only the abstain decision moves.

Modes (`bank.py --grouping`):
  art   index.py's art groups, as before (Pokemon: many different cards share a name)
  card  the catalog card id (MTG: the oracle card, i.e. the card's name level
        done right -- flavour-named printings join it, the few Un-cards that
        share a name stay apart; Yu-Gi-Oh!: the passcode, which every alternate
        artwork of a card shares)
  name  the game's name-level key (GAME_RULES[game].fields), read from the
        game's catalog (data/<game>/output/cards.json) and falling back to the
        print index's name (Lorcana, whose catalog lives in the DB, prints the
        subtitle in the name)

Every mode is a coarsening of the art groups: two prints of the same picture
are always one identity, as before.

Riftbound needs one more step. Riot's gallery names a champion unit by its
champion only ("Ahri"), so three different Ahri units share name, subtitle and
type; cost and might separate most of them, and within what is left the rules
text separates the rest (reminder text stripped, then token overlap). Known
edge cases: Kai'Sa, Rebel splits in two (the catalog has two might values), and
"Evelynn in Control" / "Evelynn, in Control", a spelling twin of one card, merge.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np

MODES = ("art", "card", "name")


@dataclass(frozen=True)
class Rule:
    mode: str                                     # the default grouping for the game
    fields: tuple[str, ...] = ("name", "subtitle", "type")   # the key in "name" mode
    split_by_text: bool = False                   # split a key's prints whose rules text differs


GAME_RULES: dict[str, Rule] = {
    "riftbound": Rule("name", ("name", "subtitle", "type", "cost", "might"), split_by_text=True),
    "lorcana": Rule("name", ("name",)),           # "Fru Fru - VIP Guest": the subtitle is in the name
    "swu": Rule("name", ("name", "subtitle", "type")),
    "mtg": Rule("card"),
    "fab": Rule("name", ("name", "pitch")),       # a pitch variant is its own card
    "pokemon": Rule("art"),
    "onepiece": Rule("art"),
    "cyberpunk": Rule("name", ("name", "subtitle", "type")),  # a Beta, Retail or alt-art copy is the same card
    "yugioh": Rule("card"),                       # the passcode: an alt art keeps its card's passcode
}
DEFAULT_RULE = Rule("art")


def rule_for(game: str) -> Rule:
    return GAME_RULES.get(game, DEFAULT_RULE)


def load_catalog(game: str, root: Path | None = None) -> dict[str, dict]:
    """data/<game>/output/cards.json by card id; {} when the game has none (Lorcana)."""
    if root is None:
        from common import data_root
        root = data_root()
    p = Path(root) / game / "output" / "cards.json"
    if not p.exists():
        return {}
    return {c["id"]: c for c in json.loads(p.read_text())["cards"]}


def _norm(v):
    if isinstance(v, str):
        return " ".join(v.casefold().split())
    return v


def _field(name: str, pr: dict, card: dict | None):
    if card is None:
        return _norm(pr.get(name)) if name == "name" else None
    if name in ("name", "subtitle", "type", "cost"):
        return _norm(card.get(name))
    return _norm((card.get("extra") or {}).get(name))


def rules_tokens(text: str | None) -> frozenset[str]:
    """Rules text as a set of words, reminder text "(...)" and "[NO TEXT]" left out:
    printings of one card differ in exactly those."""
    t = re.sub(r"\([^)]*\)", " ", text or "").replace("[NO TEXT]", " ")
    return frozenset(re.sub(r"[^a-z0-9]+", " ", t.lower()).split())


def same_rules(a: frozenset[str], b: frozenset[str], jaccard: float = 0.3, cover: float = 0.8) -> bool:
    if not a and not b:
        return True
    if not a or not b:
        return False
    common = len(a & b)
    return common / len(a | b) >= jaccard or common >= cover * min(len(a), len(b))


class _UF:
    def __init__(self, n: int):
        self.p = list(range(n))

    def find(self, i: int) -> int:
        while self.p[i] != i:
            self.p[i] = self.p[self.p[i]]
            i = self.p[i]
        return i

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.p[ra] = rb


def identity_groups(game: str, prints: list[dict], mode: str | None = None,
                    catalog: dict[str, dict] | None = None, rule: Rule | None = None) -> np.ndarray:
    """One identity group per print (contiguous ints, in order of first appearance).

    `prints` are index.json rows: printId, cardId, name, group (the art group).
    `mode` None = the game's default (GAME_RULES). `catalog` None = read it.
    """
    rule = rule or rule_for(game)
    mode = mode or rule.mode
    if mode not in MODES:
        raise ValueError(f"unknown grouping {mode!r} (one of {MODES})")
    n = len(prints)
    uf = _UF(n)
    first_of_art: dict = {}
    for i, p in enumerate(prints):                  # same picture: always one identity
        j = first_of_art.setdefault(("art", p["group"]), i)
        uf.union(i, j)
    if mode != "art":
        if mode == "name" and catalog is None:
            catalog = load_catalog(game)
        catalog = catalog or {}
        by_key: dict = {}
        for i, p in enumerate(prints):
            card = catalog.get(p["cardId"])
            if mode == "card":
                key = ("card", p["cardId"])
            elif card is None and catalog:
                key = ("card", p["cardId"])         # not in the catalog: its own card
            else:
                key = ("name",) + tuple(_field(f, p, card) for f in rule.fields)
            by_key.setdefault(key, []).append(i)
        for members in by_key.values():
            if mode == "name" and rule.split_by_text and len(members) > 1:
                toks = [rules_tokens((catalog.get(prints[i]["cardId"]) or {}).get("text")) for i in members]
                for a in range(len(members)):
                    for b in range(a + 1, len(members)):
                        if same_rules(toks[a], toks[b]):
                            uf.union(members[a], members[b])
            else:
                for i in members[1:]:
                    uf.union(members[0], i)
    labels: dict[int, int] = {}
    return np.array([labels.setdefault(uf.find(i), len(labels)) for i in range(n)], dtype=np.int64)


def grouping_meta(game: str, mode: str, rule: Rule | None = None) -> dict:
    """What a bank records about how its `groups` were built (bank_update.py follows it)."""
    rule = rule or rule_for(game)
    out = {"mode": mode}
    if mode == "name":
        out["fields"] = list(rule.fields)
        if rule.split_by_text:
            out["splitByText"] = True
    return out
