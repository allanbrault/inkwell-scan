"""Unit tests for the recognizer pipeline. No network, no card art, no GPU.

    recog/.venv/bin/python -m unittest discover -s recog -p 'test_*.py'
"""
from __future__ import annotations

import tempfile
import unittest
import uuid
from pathlib import Path

import cv2
import numpy as np
import torch

import json

from augment import (PCFT2_MAX, Geometry, _loosen, bank_view, box_view, finish, heavy_corner_jitter, render_view,
                     sleeve_back, synth_capture, synth_negative)
from bankio import Bank, calibrate, correct, match, rates, read_bank, write_bank
from common import INPUT_H, INPUT_W, WARP_H, WARP_W, art_signature, to_model_input, to_portrait, warp_card
from data import KIND_CLEAN, KIND_NEG, KIND_REAL, PKSampler
from realcrops import RealCrops, calibrate_grid, decide
from bank import apply_grouping
from bank_update import extend_identity_groups, join_groups
from common import Index
from identity import identity_groups, rule_for
from index import group_prints
from losses import ArcFace, clean_infonce, negative_hinge
from model import Embedder, portable


def pattern(h: int = 614, w: int = 440, seed: int = 0) -> np.ndarray:
    rng = np.random.default_rng(seed)
    img = cv2.resize(rng.integers(0, 255, (12, 9, 3), dtype=np.uint8), (w, h), interpolation=cv2.INTER_NEAREST)
    img[:40] = 250                      # a light band at the top: "which way is up"
    return img


class WarpContract(unittest.TestCase):
    def test_warp_undoes_a_projection(self):
        card = cv2.resize(pattern(), (WARP_W, WARP_H), interpolation=cv2.INTER_AREA)
        dst = np.array([[120, 80], [380, 110], [360, 470], [90, 430]], np.float32)
        src = np.array([[0, 0], [WARP_W, 0], [WARP_W, WARP_H], [0, WARP_H]], np.float32)
        frame = cv2.warpPerspective(card, cv2.getPerspectiveTransform(src, dst), (500, 560))
        back = warp_card(frame, dst)
        self.assertEqual(back.shape, (WARP_H, WARP_W, 3))
        inner = (slice(20, -20), slice(20, -20))
        self.assertLess(np.abs(back[inner].astype(int) - card[inner].astype(int)).mean(), 12)

    def test_landscape_art_turns_clockwise(self):
        land = np.zeros((100, 140, 3), np.uint8)
        land[:, :10] = 255                  # the LEFT edge of landscape art...
        p = to_portrait(land)
        self.assertEqual(p.shape[:2], (140, 100))
        self.assertTrue((p[:10] == 255).all())   # ...is the TOP after a clockwise turn
        img = pattern()
        self.assertIs(to_portrait(img), img)   # portrait art is left alone

    def test_model_input(self):
        x = to_model_input(np.full((WARP_H, WARP_W, 3), 255, np.uint8))
        self.assertEqual(x.shape, (INPUT_H, INPUT_W, 3))
        self.assertAlmostEqual(float(x.max()), 1.0)


class Augment(unittest.TestCase):
    def test_shapes_and_determinism(self):
        art = pattern()
        a = synth_capture(art, np.random.default_rng(5), pattern(seed=1))
        b = synth_capture(art, np.random.default_rng(5), pattern(seed=1))
        self.assertEqual(a.shape, (WARP_H, WARP_W, 3))
        self.assertEqual(a.dtype, np.uint8)
        self.assertTrue(np.array_equal(a, b))
        self.assertTrue(np.array_equal(bank_view(art, 3), bank_view(art, 3)))
        self.assertEqual(finish(a, np.random.default_rng(0)).shape, a.shape)

    def test_negatives(self):
        a, back_a = synth_negative(np.random.default_rng(3), [pattern()])
        b, back_b = synth_negative(np.random.default_rng(3), [pattern()])
        self.assertEqual(a.shape, (WARP_H, WARP_W, 3))
        self.assertTrue(np.array_equal(a, b) and back_a == back_b)
        kinds = {synth_negative(np.random.default_rng(i), [])[1] for i in range(20)}
        self.assertEqual(kinds, {True, False})          # both backs and non-backs come out
        self.assertEqual(sleeve_back(np.random.default_rng(0)).dtype, np.uint8)

    def test_loosen_keeps_a_card_shaped_box(self):
        c = np.array([[0, 0], [240, 0], [240, 334], [0, 334]], np.float32)
        for i in range(20):
            out = _loosen(c, np.random.default_rng(i))
            w, h = out[1, 0] - out[0, 0], out[3, 1] - out[0, 1]
            self.assertTrue(0.8 * 240 < w < 1.3 * 240 and 0.8 * 334 < h < 1.3 * 334)
            self.assertLess(abs(out.mean(axis=0) - c.mean(axis=0)).max(), 0.09 * 334)

    def test_landscape_art_is_accepted(self):
        self.assertEqual(synth_capture(pattern(440, 614), np.random.default_rng(0)).shape, (WARP_H, WARP_W, 3))


class Geometry_(unittest.TestCase):
    def test_default_geometry_draws_exactly_as_before(self):
        art = pattern()
        a = synth_capture(art, np.random.default_rng(5), pattern(seed=1))
        b = synth_capture(art, np.random.default_rng(5), pattern(seed=1), geometry=None)
        c = synth_capture(art, np.random.default_rng(5), pattern(seed=1), geometry=Geometry())
        self.assertTrue(np.array_equal(a, b) and np.array_equal(a, c))

    def test_heavy_corner_jitter_matches_the_measured_spread(self):
        rng = np.random.default_rng(0)
        c = np.array([[0, 0], [63, 0], [63, 88], [0, 88]], np.float32)
        diag = float(np.linalg.norm(c[2] - c[0]))
        mx = np.array([np.linalg.norm(heavy_corner_jitter(c, rng) - c, axis=1).max() / diag for _ in range(4000)])
        self.assertAlmostEqual(float(np.median(mx)), 0.074, delta=0.012)       # measured: 0.065
        self.assertAlmostEqual(float((mx > 0.1).mean()), 0.29, delta=0.06)       # measured: 0.27
        self.assertLessEqual(float(mx.max()), PCFT2_MAX * np.sqrt(2) + 1e-6)

    def test_box_view_turns_a_sideways_card_upright(self):
        card = cv2.resize(pattern(), (WARP_W, WARP_H), interpolation=cv2.INTER_AREA)
        frame = np.zeros((700, 700, 3), np.uint8)
        side = np.ascontiguousarray(np.rot90(card, -1))          # card turned clockwise: its top faces right
        frame[100:100 + side.shape[0], 150:150 + side.shape[1]] = side
        h, w = side.shape[:2]
        # card corners TL, TR, BR, BL in the frame after a clockwise turn
        corners = np.array([[150 + w, 100], [150 + w, 100 + h], [150, 100 + h], [150, 100]], np.float32)

        class NoJitter:                                         # rng stand-in: no box jitter
            def uniform(self, a, b):
                return 1.0 if a > 0 else 0.0
        out = box_view(frame, corners, NoJitter())
        self.assertEqual(out.shape, (WARP_H, WARP_W, 3))
        self.assertGreater(out[:30, 20:-20].mean(), 200)          # the light band is on top again
        self.assertLess(np.abs(out[40:-10, 10:-10].astype(int) - card[40:-10, 10:-10].astype(int)).mean(), 20)

    def test_box_views_come_out_at_the_warp_size(self):
        g = Geometry(box_prob=1.0, heavy_corners=True)
        for seed in range(6):
            self.assertEqual(synth_capture(pattern(), np.random.default_rng(seed), pattern(seed=2), geometry=g).shape,
                             (WARP_H, WARP_W, 3))
            crop = np.zeros((500, 400, 3), np.uint8)
            c = np.array([[100, 80], [300, 90], [290, 400], [95, 390]], np.float32)
            self.assertEqual(render_view(crop, c, np.random.default_rng(seed), geometry=g).shape, (WARP_H, WARP_W, 3))


class RealCropsTest(unittest.TestCase):
    def dataset(self, d: Path) -> RealCrops:
        (d / "crops").mkdir()
        card = cv2.resize(pattern(), (WARP_W, WARP_H), interpolation=cv2.INTER_AREA)
        for k, img in (("q", card[::-1, ::-1]), ("c", card), ("c90", card)):
            cv2.imwrite(str(d / "crops" / f"a-{k}.jpg"), cv2.cvtColor(np.ascontiguousarray(img), cv2.COLOR_RGB2BGR))
        items = [{"id": "a", "holdout": False, "role": "pos", "printId": "p1", "turnQ": 2, "turnC": 0,
                  "files": {"q": "crops/a-q.jpg", "c": "crops/a-c.jpg", "c90": "crops/a-c90.jpg"}},
                 {"id": "b", "holdout": True, "role": "neg", "back": True, "files": {"c": "crops/a-c.jpg", "c90": "crops/a-c90.jpg"}}]
        (d / "labels.jsonl").write_text("".join(json.dumps(it) + "\n" for it in items))
        return RealCrops.load(d)

    def test_upright_applies_the_label_turn(self):
        with tempfile.TemporaryDirectory() as d:
            rc = self.dataset(Path(d))
            a = rc.select(holdout=False, role="pos")[0]
            self.assertGreater(rc.upright(a, "quad")[:30].mean(), 200)      # turned 180 back upright
            self.assertGreater(rc.upright(a, "box")[:30].mean(), 200)
            self.assertEqual(len(rc.select(holdout=True)), 1)

    def test_sampler_mixes_real_classes(self):
        class DS:
            classes = 40
            renders_by_class = [[] for _ in range(40)]
            real_by_class = [[{}] if c < 5 else [] for c in range(40)]
        s = PKSampler(DS(), p=20, k=4, render_prob=0.6, steps=50, seed=0, real_share=0.15)
        kinds = [key[0] for batch in s for key in batch]
        reals = [key for batch in s for key in batch if key[0] == KIND_REAL]
        self.assertTrue(all(c < 5 for _, c, _ in reals))
        share = kinds.count(KIND_REAL) / sum(k != KIND_CLEAN for k in kinds)
        self.assertGreater(share, 0.05)
        self.assertLess(share, 0.2)
        self.assertEqual(PKSampler(DS(), p=20, k=4, render_prob=0.6, steps=5, seed=0).n_real, 0)

    def test_calibration_keeps_delta_positive_and_counts_negatives(self):
        n = 60
        positive = np.array([True] * 55 + [False] * 5)
        S = np.full((n, 2), 0.1, np.float32)
        M = np.zeros((n, 2), np.float32)
        S[:50, 0], M[:50, 0] = 0.8, 0.2                 # right, clear
        S[50:55, 0], M[50:55, 0] = 0.6, 0.0             # wrong, no margin
        S[55:, 0], M[55:, 0] = 0.7, 0.3                 # negatives that look like a card
        OK = np.zeros((n, 2), bool)
        OK[:50, 0] = True
        cal = calibrate_grid({"S": S, "M": M, "OK": OK, "positive": positive}, retry=False, max_wrong=0.015)
        self.assertGreater(cal["delta"], 0)
        self.assertGreater(cal["tau"], 0.7)
        self.assertEqual(cal["right"], 50)

    def test_decide_is_the_runtime_retry_rule(self):
        tau, delta = 0.5, 0.1
        S = np.array([[0.9, 0.2, 0.1, 0.1],      # upright accepted: shown, no retry needed
                      [0.4, 0.3, 0.8, 0.6],      # upright rejected: the accepted turn with the best score
                      [0.6, 0.55, 0.9, 0.3],     # upright pair: 0 wins but fails delta; look 1 passes; look 2 best
                      [0.3, 0.2, 0.45, 0.1]],    # nothing accepted: nothing shown
                     np.float32)
        M = np.array([[0.2, 0, 0, 0], [0, 0, 0.2, 0.2], [0.0, 0.2, 0.3, 0], [0.5, 0.5, 0.5, 0.5]], np.float32)
        shown, look = decide(S, M, tau, delta, retry=True)
        self.assertEqual(list(shown), [True, True, True, False])
        self.assertEqual(list(look[:3]), [0, 2, 2])
        shown, look = decide(S, M, tau, delta, retry=False)
        self.assertEqual(list(shown), [True, False, False, False])     # the upright pair only


class Groups(unittest.TestCase):
    def test_identical_art_groups_and_distinct_art_does_not(self):
        sigs = [np.packbits(art_signature(pattern(seed=s))) for s in (0, 1, 0, 2)]
        g = group_prints(sigs, dup_bits=6)
        self.assertEqual(g[0], g[2])
        self.assertEqual(len({g[0], g[1], g[3]}), 3)


def _prints(*rows):
    """index.json-like rows from (printId, cardId, name, art group)."""
    return [{"printId": p, "cardId": c, "name": n, "group": g} for p, c, n, g in rows]


def _card(cid, name, type_="Unit", subtitle=None, cost=None, text=None, **extra):
    c = {"id": cid, "name": name, "type": type_, "cost": cost, "text": text, "extra": extra}
    if subtitle:
        c["subtitle"] = subtitle
    return c


class Identity(unittest.TestCase):
    def test_art_mode_keeps_the_art_groups(self):
        prints = _prints(("a", "a", "X", 5), ("b", "b", "X", 5), ("c", "c", "X", 9))
        self.assertEqual(list(identity_groups("pokemon", prints)), [0, 0, 1])        # pokemon's default
        self.assertEqual(list(identity_groups("riftbound", prints, "art", catalog={})), [0, 0, 1])

    def test_name_mode_joins_alt_arts_and_keeps_names_apart(self):
        prints = _prints(("l1", "l1", "Elsa - Snow Queen", 0), ("l1e", "l1e", "Elsa - Snow Queen", 1),
                         ("l2", "l2", "Elsa - Spirit of Winter", 2), ("l3", "l3", "Anna - Heir", 3))
        g = identity_groups("lorcana", prints, catalog={})                          # no catalog: the print's name
        self.assertEqual(g[0], g[1])
        self.assertEqual(len({g[0], g[2], g[3]}), 3)

    def test_name_groups_coarsen_the_art_groups(self):
        # same picture under two names (a token's region codes): still one identity
        prints = _prints(("r1", "r1", "Recruit (ZN)", 7), ("r2", "r2", "Recruit (DE)", 7))
        self.assertEqual(len(set(identity_groups("lorcana", prints, catalog={}))), 1)

    def test_riftbound_units_split_by_cost_might_and_rules_text(self):
        cat = {c["id"]: c for c in (
            _card("ahri-a", "Ahri", cost=3, might=3, text="[Disarm] (reminder) When I attack, give a unit -1 might."),
            _card("ahri-a2", "Ahri", cost=3, might=3, text="[Disarm] When I attack, give a unit -1 might."),
            _card("ahri-b", "Ahri", cost=5, might=4, text="When you play me, draw 2."),
            _card("fiora-a", "Fiora", cost=3, might=3, text="Shield. When I conquer, ready me."),
            _card("fiora-b", "Fiora", cost=3, might=3, text="Deathknell: return a gear from your trash to hand."),
            _card("rune", "Fury Rune", "Rune", text=""), _card("rune-a", "Fury Rune", "Rune", text="[NO TEXT]"),
        )}
        prints = _prints(*[(cid, cid, cat[cid]["name"], i) for i, cid in enumerate(cat)])
        g = dict(zip(cat, identity_groups("riftbound", prints, catalog=cat)))
        self.assertEqual(g["ahri-a"], g["ahri-a2"])         # alt art: reminder text differs only
        self.assertNotEqual(g["ahri-a"], g["ahri-b"])       # another Ahri unit: cost and might
        self.assertNotEqual(g["fiora-a"], g["fiora-b"])     # same stats, different rules text
        self.assertEqual(g["rune"], g["rune-a"])

    def test_fab_pitch_variants_are_different_cards(self):
        cat = {"red": _card("red", "Sink Below", "Action", pitch=1), "blue": _card("blue", "Sink Below", "Action", pitch=3),
               "red2": _card("red2", "Sink Below", "Action", pitch=1)}
        prints = _prints(("p1", "red", "Sink Below", 0), ("p2", "blue", "Sink Below", 1), ("p3", "red2", "Sink Below", 2))
        g = identity_groups("fab", prints, catalog=cat)
        self.assertEqual(g[0], g[2])
        self.assertNotEqual(g[0], g[1])

    def test_card_mode_and_a_card_missing_from_the_catalog(self):
        prints = _prints(("s1", "oracle-1", "Forest", 0), ("s2", "oracle-1", "Forest", 1), ("s3", "oracle-2", "Forest", 2))
        g = identity_groups("mtg", prints)
        self.assertEqual(list(g), [0, 0, 1])                # flavour names, same oracle card: one
        cat = {"x": _card("x", "Akali")}
        g = identity_groups("riftbound", _prints(("x", "x", "Akali", 0), ("y", "y", "Akali", 1)), catalog=cat)
        self.assertNotEqual(g[0], g[1])                     # y is not in the catalog: its own card
        self.assertEqual(rule_for("pokemon").mode, "art")
        self.assertEqual(rule_for("riftbound").mode, "name")

    def test_name_level_margin_and_the_shown_print(self):
        rng = np.random.default_rng(3)
        base = rng.normal(size=(3, 16)).astype(np.float32)
        v = np.stack([base[0], base[0] + 0.05 * rng.normal(size=16), base[1], base[2]]).astype(np.float32)
        v /= np.linalg.norm(v, axis=1, keepdims=True)
        bank = Bank(v, ["a", "a-alt", "b", "c"], ["a", "a-alt", "b", "c"], np.array([0, 1, 2, 3]), {"gameId": "lorcana"})
        index = Index("lorcana", _prints(("a", "a", "Elsa - X", 0), ("a-alt", "a-alt", "Elsa - X", 1),
                                         ("b", "b", "Anna - Y", 2), ("c", "c", "Olaf - Z", 3)), 4)
        art = match(bank, v[1:2])
        named = apply_grouping(bank, index, "name")
        nm = match(named, v[1:2])
        self.assertEqual(int(nm.best[0]), 1)                # the exact print is still the argmax
        self.assertLess(float(art.margin[0]), 0.1)          # art level: the alt art is a rival
        self.assertGreater(float(nm.margin[0]), 0.3)        # name level: it is not
        self.assertEqual(named.meta["grouping"], {"mode": "name", "fields": ["name"]})
        self.assertEqual(named.meta["artGroups"], [0, 1, 2, 3])
        with tempfile.TemporaryDirectory() as d:
            write_bank(Path(d) / "b.bin", named)
            back = read_bank(Path(d) / "b.bin")
        self.assertEqual(list(back.groups), list(named.groups))
        self.assertEqual(back.meta["artGroups"], [0, 1, 2, 3])

    def test_bank_update_keeps_the_groups_it_is_given(self):
        rows = np.eye(4, dtype=np.float32)
        added = np.stack([rows[1], rows[3]])
        # The corrected partition (0 and 1 are one art) survives, and a same-art print joins it.
        self.assertEqual(join_groups(rows[:3], added, [5, 5, 7], 0.985), ([5, 5, 7, 5, 8], 1))

    def test_bank_update_extends_identity_groups(self):
        old = Bank(np.eye(3, 4, dtype=np.float32), ["a", "a-alt", "b"], ["a", "a-alt", "b"], np.array([0, 0, 1]),
                   {"grouping": {"mode": "name"}, "artGroups": [0, 1, 2]})
        new = Bank(np.eye(2, 4, dtype=np.float32), ["a-new", "c"], ["a-new", "c"], np.array([-1, -1]), {})
        prints = [{"printId": p, "name": n} for p, n in
                  (("a", "Elsa - X"), ("a-alt", "Elsa - X"), ("b", "Anna - Y"), ("a-new", "Elsa - X"), ("c", "Olaf - Z"))]
        g = extend_identity_groups("lorcana", "name", old, new, [0, 1, 2, 3, 4], prints)
        self.assertEqual(g, [0, 0, 1, 0, 2])                # old rows untouched; a reprint joins, a new card is new


class BankIO(unittest.TestCase):
    def bank(self) -> Bank:
        rng = np.random.default_rng(1)
        v = rng.normal(size=(6, 16)).astype(np.float32)
        v /= np.linalg.norm(v, axis=1, keepdims=True)
        v[1] = v[0]                                   # a reprint
        return Bank(v, [f"p{i}" for i in range(6)], ["a", "b", "c", "d", "e", "f"], np.array([0, 0, 1, 2, 3, 4]),
                    {"gameId": "test", "accept": {"tau": 0.5, "delta": 0.05}})

    def test_roundtrip(self):
        b = self.bank()
        with tempfile.TemporaryDirectory() as d:
            write_bank(Path(d) / "b.bin", b)
            r = read_bank(Path(d) / "b.bin")
        self.assertEqual(r.print_ids, b.print_ids)
        self.assertEqual(list(r.groups), list(b.groups))
        self.assertEqual(r.meta["accept"], {"tau": 0.5, "delta": 0.05})
        self.assertLess(np.abs(r.vectors - b.vectors).max(), 1e-2)
        self.assertLess(np.abs(np.linalg.norm(r.vectors, axis=1) - 1).max(), 1e-5)

    def test_tables_keep_uuids_shared_card_ids_and_art_groups(self):
        b = self.bank()
        b.print_ids = [str(uuid.UUID(int=i * 7919 + 1)) for i in range(6)]
        b.print_ids[2] += ":1"                        # an MTG back face
        b.card_ids = [b.print_ids[0]] * 2 + [str(uuid.UUID(int=99))] * 4
        b.meta["artGroups"] = [0, 1, 2, 3, 4, 70000]  # past uint16: int32
        with tempfile.TemporaryDirectory() as d:
            for dtype in (1, 2):
                write_bank(Path(d) / "b.bin", b, dtype=dtype)
                r = read_bank(Path(d) / "b.bin")
                self.assertEqual(r.print_ids, b.print_ids)
                self.assertEqual(r.card_ids, b.card_ids)
                self.assertEqual(r.meta, b.meta)
                self.assertEqual(list(r.groups), list(b.groups))
                if dtype == 1:
                    self.assertTrue(np.array_equal(r.vectors, b.vectors.astype(np.float16).astype(np.float32)))

    def test_version_1_is_still_read(self):
        b = self.bank()
        b.meta["artGroups"] = [0, 1, 2, 3, 4, 5]
        with tempfile.TemporaryDirectory() as d:
            write_bank(Path(d) / "b.bin", b, version=1)
            raw = (Path(d) / "b.bin").read_bytes()
            r = read_bank(Path(d) / "b.bin")
        self.assertEqual(raw[4:7], b"\x01\x00\x01")
        self.assertEqual((r.print_ids, r.card_ids, r.meta), (b.print_ids, b.card_ids, b.meta))
        self.assertLess(np.abs(r.vectors - b.vectors).max(), 1e-3)

    def test_margin_ignores_the_same_group(self):
        b = self.bank()
        m = match(b, b.vectors[:1])
        self.assertIn(int(m.best[0]), (0, 1))
        self.assertGreater(float(m.margin[0]), 0.1)   # row 1 is identical but the same group
        self.assertTrue(correct(b, m.best, np.array([1]))[0])

    def test_rotation_picks_the_better_orientation(self):
        b = self.bank()
        noise = np.ones((1, 16), np.float32) / 4
        m = match(b, noise, b.vectors[3:4])
        self.assertEqual(int(m.best[0]), 3)
        self.assertEqual(int(m.orient[0]), 1)

    def test_negatives_are_never_right_and_count_as_wrong_when_shown(self):
        b = self.bank()
        best = np.array([2, 3])
        ok = correct(b, best, np.array([2, -1]))
        self.assertEqual(list(ok), [True, False])
        r = rates(ok, np.array([0.9, 0.9]), np.array([0.2, 0.2]), 0.5, 0.0, positive=np.array([True, False]))
        self.assertEqual(r["named_right"], 1.0)        # of the one card query
        self.assertEqual(r["wrong_of_shown"], 0.5)     # the shown negative is the wrong one
        self.assertEqual(r["negatives_shown"], 1.0)
        cal = calibrate(ok, np.array([0.9, 0.7]), np.array([0.2, 0.2]), 0.0, positive=np.array([True, False]))
        self.assertGreater(cal["tau"], 0.7)            # the negative's score must not be shown

    def test_rates_and_calibration(self):
        ok = np.array([True] * 90 + [False] * 10)
        score = np.concatenate([np.full(90, 0.9), np.full(10, 0.5)])   # the wrong ones score lower
        margin = np.full(100, 0.1)
        r = rates(ok, score, margin, 0.8, 0.05)
        self.assertAlmostEqual(r["named_right"], 0.9)
        self.assertEqual(r["wrong_of_shown"], 0.0)
        cal = calibrate(ok, score, margin, max_wrong=0.0)
        self.assertGreater(cal["tau"], 0.5)          # tau 0.50 would show the wrong ones
        self.assertAlmostEqual(cal["named_right"], 0.9)


class Training(unittest.TestCase):
    def test_model_is_unit_length_and_normalises_inside(self):
        m = Embedder(32, pretrained=False).eval()
        e = m(torch.rand(2, 3, INPUT_H, INPUT_W))
        self.assertEqual(tuple(e.shape), (2, 32))
        self.assertTrue(torch.allclose(e.norm(dim=1), torch.ones(2), atol=1e-5))

    def test_portable_export_graph_computes_the_same(self):
        m = Embedder(32, pretrained=False).eval()
        x = torch.rand(2, 3, INPUT_H, INPUT_W)
        want = m(x)
        p = portable(m)
        self.assertFalse(any(isinstance(c, (torch.nn.Hardswish, torch.nn.Hardsigmoid)) for c in p.modules()))
        self.assertTrue(torch.allclose(p(x), want, atol=1e-5))

    def test_losses_backprop(self):
        e = torch.nn.functional.normalize(torch.randn(10, 16, requires_grad=True), dim=1)
        y = torch.tensor([0, 0, 1, 1, 2, 2, 0, 1, 2, 3])
        arc = ArcFace(16, 4)(e, y)
        nce = clean_infonce(e[:6], y[:6], e[6:9], y[6:9])
        (arc + nce).backward()
        self.assertTrue(torch.isfinite(arc) and torch.isfinite(nce))

    def test_negative_hinge(self):
        cards = torch.eye(8, 16)                        # orthogonal: the test cannot depend on the RNG state
        far = -cards[:2]                                # nothing like any card: no loss
        self.assertEqual(float(negative_hinge(far, torch.tensor([False, True]), cards)), 0.0)
        near = cards[:2].clone().requires_grad_(True)  # a card itself: pushed away
        loss = negative_hinge(near, torch.tensor([False, True]), cards)
        loss.backward()
        self.assertGreater(float(loss), 0.4)
        self.assertIsNotNone(near.grad)

    def test_sampler_adds_the_negative_share(self):
        class DS:
            classes = 10
            renders_by_class = [[] for _ in range(10)]
        b = next(iter(PKSampler(DS(), p=4, k=3, render_prob=0.5, steps=1, seed=0, neg_share=0.2)))
        negs = [x for x in b if x[0] == KIND_NEG]
        self.assertEqual(len(negs), round(0.2 / 0.8 * 16))
        self.assertAlmostEqual(len(negs) / len(b), 0.2, delta=0.02)

    def test_sampler_has_one_clean_anchor_per_class(self):
        class DS:
            classes = 10
            renders_by_class = [[1] if c % 2 else [] for c in range(10)]
        batches = list(PKSampler(DS(), p=4, k=3, render_prob=0.5, steps=3, seed=0))
        self.assertEqual(len(batches), 3)
        for b in batches:
            self.assertEqual(len(b), 4 * 4)
            clean = [c for kind, c, _ in b if kind == KIND_CLEAN]
            self.assertEqual(len(clean), 4)
            self.assertEqual(len(set(clean)), 4)
        again = list(PKSampler(DS(), p=4, k=3, render_prob=0.5, steps=3, seed=0, start_step=1))
        self.assertEqual(again, batches[1:])     # resuming replays the same stream


def _drawing(seed: int, h: int = 235, w: int = 350) -> np.ndarray:
    """A colourful, feature-rich stand-in for a card's art window."""
    rng = np.random.default_rng(seed)
    img = np.zeros((h, w, 3), np.uint8)
    for _ in range(60):
        c = tuple(int(v) for v in rng.integers(0, 255, 3))
        x, y = int(rng.integers(0, w)), int(rng.integers(0, h))
        cv2.circle(img, (x, y), int(rng.integers(5, 30)), c, -1)
        cv2.line(img, (x, y), (int(rng.integers(0, w)), int(rng.integers(0, h))), c, 2)
    return img


def _framed(window: np.ndarray, frame=(40, 200, 220)) -> np.ndarray:
    card = np.full((560, 400, 3), frame, np.uint8)
    card[50:285, 25:375] = window
    return card


class ArtReprintRule(unittest.TestCase):
    """art_reprints.same_picture: the whole aligned window decides, not inliers alone."""

    def setUp(self):
        from art_reprints import features
        self.dir = Path(tempfile.mkdtemp())
        self.features = features

    def art(self, name: str, card: np.ndarray):
        path = self.dir / f"{name}.png"
        cv2.imwrite(str(path), card)
        return self.features(path)

    def verdict(self, a, b):
        from art_reprints import compare, same_picture
        m = compare(a, b, 25)
        return same_picture(m, 25), m

    def test_the_same_drawing_in_another_frame_and_scan_is_the_same_picture(self):
        drawing = _drawing(1)
        rescan = cv2.convertScaleAbs(drawing, alpha=0.9, beta=12)        # another scan's contrast
        same, m = self.verdict(self.art("a", _framed(drawing)), self.art("b", _framed(rescan, frame=(200, 200, 200))))
        self.assertTrue(same, m)

    def test_a_recolour_of_the_same_drawing_is_not(self):
        drawing = _drawing(2)
        hsv = cv2.cvtColor(drawing, cv2.COLOR_BGR2HSV)
        hsv[..., 0] = (hsv[..., 0].astype(int) + 60) % 180                # a shiny: every hue turned
        shiny = cv2.cvtColor(hsv, cv2.COLOR_HSV2BGR)
        same, m = self.verdict(self.art("a", _framed(drawing)), self.art("b", _framed(shiny)))
        self.assertGreater(m["inliers"], 25)                              # the drawing matches...
        self.assertFalse(same, m)                                         # ...the picture does not

    def test_one_figure_on_another_background_is_not(self):
        figure = _drawing(3, 120, 120)
        a, b = _drawing(4), _drawing(5)
        a[60:180, 115:235] = figure
        b[60:180, 115:235] = figure
        same, m = self.verdict(self.art("a", _framed(a)), self.art("b", _framed(b)))
        self.assertGreater(m["inliers"], 25)
        self.assertFalse(same, m)


class ArtNameKeys(unittest.TestCase):
    def test_names_the_catalogs_spell_apart_share_a_key(self):
        from art_reprints import name_of
        self.assertEqual(name_of("Nidoran♂"), name_of("Nidoran ♂"))
        self.assertEqual(name_of("Nidoran♂"), name_of("Nidoran M"))
        self.assertNotEqual(name_of("Nidoran♂"), name_of("Nidoran♀"))
        self.assertEqual(name_of("Imposter Professor Oak"), name_of("Impostor Professor Oak"))
        self.assertEqual(name_of("Basic Fire Energy"), name_of("Fire Energy"))

    def test_name_proofs(self):
        from art_reprints import name_proof
        self.assertEqual(name_proof("pokemon", "base4", "base1", "electrode", "electrode"), "reprint-set")
        self.assertEqual(name_proof("pokemon", "jp-g23740", "base1", "charizard", "charizard"), "japanese-original")
        self.assertEqual(name_proof("pokemon", "gym2", "neo1", "waterenergy", "waterenergy"), "basic-energy")
        self.assertIsNone(name_proof("pokemon", "neo1", "base1", "pikachu", "pikachu"))      # another drawing
        self.assertIsNone(name_proof("pokemon", "jp-g23725", "gym1", "brocksonix", "brocksonix"))


class ArtGroupsAudit(unittest.TestCase):
    """art_groups_audit.apply: a corrected assignment rewrites the bank's groups by print id."""

    def test_apply_splits_joins_and_keeps_unlisted_prints(self):
        import argparse
        from art_groups_audit import apply
        ids = ["a", "b", "c", "a", "d", "e", "f"]          # rows 0 and 3: print a and its extra row
        art = [1, 1, 1, 1, 2, 3, 1]                         # f: added after the check, in group 1
        vectors = np.eye(len(ids), 8, dtype=np.float32)
        with tempfile.TemporaryDirectory() as tmp:
            bank_path = Path(tmp) / "bank.bin"
            write_bank(bank_path, Bank(vectors, ids, ids, np.asarray(art), {"artGroups": art}))
            corrected = Path(tmp) / "corrected.json"
            # a, b stay; c leaves them and joins d; e is alone.
            corrected.write_text(json.dumps({"rule": {}, "assignment": {"a": "a", "b": "a", "c": "c", "d": "c"}}))
            apply(argparse.Namespace(game="pokemon", bank=bank_path, corrected=corrected, dry_run=False))
            out = read_bank(bank_path)
            g = dict(zip(range(len(ids)), out.meta["artGroups"]))
            self.assertEqual(g[0], g[3])                    # a print's rows never part
            self.assertEqual(g[0], g[1])                    # a, b
            self.assertEqual(g[2], g[4])                    # c joined d
            self.assertNotEqual(g[0], g[2])                 # c left a
            self.assertEqual(g[6], g[0])                    # f stays with its group's first listed print
            self.assertNotIn(g[5], {g[0], g[2]})            # e untouched
            self.assertEqual(list(out.groups), out.meta["artGroups"])   # an art-level bank: groups follow


if __name__ == "__main__":
    unittest.main()
