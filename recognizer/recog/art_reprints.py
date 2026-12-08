#!/usr/bin/env python3
"""Merge the art groups of reprints that show the same artwork in another frame.

    recog/.venv/bin/python recog/art_reprints.py --game pokemon [--dry-run]

index.py groups prints whose whole scans are near-duplicates, which catches a
reprint only when its card looks the same. Pokémon reprints its artwork in a
new frame: Base Set Machop is Base Set 2's (another set symbol), Legendary
Collection's (another holo) and Evolutions' (another layout). Those stayed
separate identities, so training taught the model to tell them apart by the
set symbol and the colour of each reference scan, cues a phone camera does not
keep: on a real Base Set card the answer jumped between the reprints, each a
new registration, and often landed on an English-only one.

Here two prints are the same artwork when the catalog gives them the same name
and illustrator, they are in DIFFERENT sets, and their art windows match
(`same_picture`): ORB features on the window, a RANSAC homography with at
least --inliers inliers, AND the whole window agreeing once aligned by it:
the inliers spread over it (`MIN_COVER`), its edges correlate
(`MIN_STRUCTURE`) and its colours did not move (`MAX_RECOLOUR`). Inliers
alone are not enough. Ken Sugimori draws a Pokémon's official pose and many
cards put that same figure on another background (Nuzleaf sm7-13 / ex2-49,
Turtwig sm5-6 / dp1-103): 80-150 inliers, all on the figure. A shiny, rainbow
or gold print and a Trainer Gallery outline print recolour the same drawing
(Paldean Fates' shinies, Dusk Mane Necrozma's rainbow, Urshifu's gold
outline): hundreds of inliers, another card to the camera and the price. Up to
2026-12 those passed on inliers and ~450 groups mixed two pictures. Within one
set the same drawing is a variant on purpose (a rainbow or gold secret rare, a
WOTC holo and its non-holo twin), so those stay apart whatever the window
says. Nor may a chain join them: a Double Rare, its full-art Ultra Rare and its
gold Hyper Rare all match the same Prismatic Evolutions reprint, so matches
are merged strongest first and never into a group that already holds a print
of the same set, unless that set is a promo series, a trainer kit or a deck
(`collection_sets`: a stamped and an unstamped promo, a Trainer in both
halves of a kit, are one picture). art_groups_audit.py re-checks the groups a bank already has
with the same rule (a merge made by an older rule is never undone here).

Holo scans are the hard case: the foil texture hides the drawing from ORB
(Base Set vs Base Set 2 Chansey scores 34, Magneton 10), while a different
drawing of the same card can reach 20-30 (Floragato's full art). So the low
bar (--reprint-inliers) applies only between a set and the sets that reprint
it wholesale (`REPRINT_SETS`), where the name alone is near-proof; a pair
there with too few features to compare (a plain Energy) counts as the same.
`name_proof` extends that to Japan's originals of Base Set, Jungle, Fossil and
Team Rocket (`JAPANESE_ORIGINALS`: TCGplayer's holo photos prove little, so
the pair must also not be `refuted`) and to WOTC's basic Energies, one drawing
per type in every set (`BASIC_ENERGY_SETS`). The illustrator guard below
applies to these too: Base Set 2's Electrode reprints Base Set's (Kinebuchi),
not Jungle's (Arita), whose catalog scan shows the same picture by mistake.
A reprint set takes each card from ONE of its sources, so a group never holds
two of them (Base Set's Haunter and Fossil's are different drawings, and
Legendary Collection reprints Fossil's). Matching art windows are merged into one group,
in both `groups` (the accept margin, the alternatives) and `artGroups` (what
the scanners count as one card). Vectors and the accept rule are untouched.
The bank is rewritten in place; re-run after bank.py or bank_update.py.

Japan's cards (catalog ids `jp-...`, TCGplayer's list: English names, no
illustrator) cannot cluster on name + illustrator. Japan prints the same
artwork as the Western card, months earlier, and reprints it across its own
decks and High Class packs, so left alone every one of them is a rival of its
twin in the accept margin and an English scan flips to the Japanese print.
Each Japanese row is therefore compared with its --neighbours nearest bank
rows of the SAME NAME in another set (the embedding picks the candidates, the
art window decides), Western or Japanese, with --neighbour-inliers as the bar.
On inliers alone that bar had to be high: two Japanese cards share their name
bar and frame, so two DIFFERENT drawings of one Pokémon score 40-75 (a real
twin: 300-1000), and of the inlier-only merges that could be checked against
the Western illustrators 29% were wrong at 40-60, 8% at 60-80, 4% at 80-100.
The whole-window check refuses those whatever their inliers (the frame is
outside the window, and the background disagrees), so the bar is the same as
--inliers, and the twin a high bar missed (a plain Trainer: 22-38 inliers)
gets in. And whatever the score, a merge is refused when it would put two
different known illustrators in one group.

A daily card update has the art of the NEW prints
only, so it runs `--last N --fetch-missing` after bank_update.py appended N
rows: only those rows are looked at, each against its same-name neighbours as
above (whatever its language: the Western set that reprints a Japanese one
arrives months later), and a neighbour's scan that is not on disk is fetched
from the catalog's image URL (User-Agent: RECOG_USER_AGENT, else this
repository's). The name + illustrator clusters are skipped there: they need
the whole corpus.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import unicodedata
import urllib.request
from collections import defaultdict
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np

import bankio
from common import data_root, image_root, sanitize_print_id

# The art window of a card scaled to 400x560 (portrait): generous enough for
# every frame from Base Set to Scarlet & Violet, tight enough to leave out the
# name bar and the attack text that every card of an era shares.
WINDOW = (slice(50, 285), slice(25, 375))

# Sent with --fetch-missing downloads; RECOG_USER_AGENT names another client.
USER_AGENT = os.environ.get("RECOG_USER_AGENT") or "inkwell-scan (+https://github.com/allanbrault/inkwell-scan)"

_orb = cv2.ORB_create(1500)

# Sets that reprint other sets' cards with the original art, and what they reprint.
REPRINT_SETS = {
    "pokemon": {
        "base4": {"base1", "base2"},                    # Base Set 2: Base Set + Jungle
        "lc": {"base1", "base2", "base3", "base5"},     # Legendary Collection: + Fossil, Team Rocket
        "xy12": {"base1"},                              # Evolutions: Base Set
    },
}

# Japan's originals of the first WOTC sets, card for card (one name, one drawing each,
# Japan first). Their TCGplayer photos are holo shots that ORB and the window check can
# rarely prove (Base Set Charizard / jp-577031: structure 0.36), so like REPRINT_SETS the
# name is the proof, with the low bar, and the pair must not be `refuted`. Later sets
# (Gym, Neo, e-Card) split and regroup Japan's sets and reuse names for other drawings
# (Gym Heroes' three Brock's Onix, Neo Genesis' two Chikorita): those go by picture.
JAPANESE_ORIGINALS = {
    "pokemon": {
        "jp-g23721": "base1",   # Expansion Pack
        "jp-g23740": "base1",   # Expansion Pack (No Rarity Symbol)
        "jp-g23722": "base2",   # Pokemon Jungle
        "jp-g23723": "base3",   # Mystery of the Fossils
        "jp-g23724": "base5",   # Rocket Gang
    },
}

# WOTC's basic Energies: one drawing per type (Keiji Kinebuchi) in every set that prints
# them, with no set symbol, so the camera cannot tell them apart and the scan of one is
# closer to another set's than to its own 1st Edition row. Too plain for ORB (no
# features), so the name is the proof between these sets.
BASIC_ENERGY_SETS = {
    "pokemon": {"base1", "base4", "gym1", "gym2", "neo1", "jp-g23721", "jp-g23740"},
}
BASIC_ENERGY_NAMES = {f"{kind}energy" for kind in ("grass", "fire", "water", "lightning", "psychic", "fighting")}


def name_proof(game: str, set_a: str | None, set_b: str | None, key_a: str, key_b: str) -> str | None:
    """Why two prints of the same name are the same drawing without a picture check:
    'reprint-set' (REPRINT_SETS), 'japanese-original' (JAPANESE_ORIGINALS) or
    'basic-energy' (BASIC_ENERGY_SETS); None when only the picture can tell."""
    if key_a != key_b or not set_a or not set_b or set_a == set_b:
        return None
    reprints = REPRINT_SETS.get(game, {})
    if set_a in reprints.get(set_b, ()) or set_b in reprints.get(set_a, ()):
        return "reprint-set"
    originals = JAPANESE_ORIGINALS.get(game, {})
    if originals.get(set_a) == set_b or originals.get(set_b) == set_a or (
            set_a in originals and originals.get(set_a) == originals.get(set_b)):
        return "japanese-original"
    energy = BASIC_ENERGY_SETS.get(game, set())
    if key_a in BASIC_ENERGY_NAMES and set_a in energy and set_b in energy:
        return "basic-energy"
    return None


_COLLECTION = re.compile(r"promo|trainer kit|\bdecks?\b|starter", re.IGNORECASE)


def collection_sets(sets: list[dict]) -> set[str]:
    """Sets that list one drawing twice without it being a variant: promo series (a
    stamped and an unstamped Professor's Research), trainer kits and decks (a Trainer in
    both halves). Two prints of one of these may share an art group; two prints of any
    other set never do (a holo and its non-holo twin, a rainbow and a gold secret rare)."""
    return {s["code"] for s in sets if _COLLECTION.search(s.get("name", "")) or s["code"].startswith("tk-")}


def name_of(name: str) -> str:
    """A card name as both catalogs agree on it: TCGdex's "Poké Ball", "Fire Energy" and
    "Boss's Orders" are TCGplayer's "Poke Ball", "Basic Fire Energy" and "Boss's Orders [Ghetsis] (GYM)".
    Base Set's "Nidoran♂" is Legendary Collection's "Nidoran ♂" and TCGplayer's "Nidoran M"
    (and never "Nidoran♀"), Base Set's "Impostor Professor Oak" Celebrations' "Imposter
    Professor Oak" (the price matcher's nameKey has the same rules)."""
    plain = unicodedata.normalize("NFKD", name).casefold().replace("♂", " m").replace("♀", " f")
    plain = re.sub(r"\bimposter\b", "impostor", plain)
    plain = re.sub(r"\([^()]*\)|\[[^\[\]]*\]", " ", plain)
    key = "".join(ch for ch in plain if ch.isalnum())
    return key.removeprefix("basic") or key


def sanitize(print_id: str) -> str:
    """common.sanitize_print_id, the file name a print's scan is stored under."""
    return sanitize_print_id(print_id)


SIZE = (700, 470)


@lru_cache(maxsize=512)
def _window(path: str) -> np.ndarray | None:
    image = cv2.imread(path, cv2.IMREAD_COLOR)
    return None if image is None else cv2.resize(cv2.resize(image, (400, 560))[WINDOW], SIZE)


class Art:
    """A scan's ORB features on its art window (None: too few to compare). The colour
    window itself is re-read when a comparison needs it (a few hundred stay cached): the
    whole Pokémon catalog's would not fit in memory."""

    def __init__(self, path: Path, window: np.ndarray):
        self.path = str(path)
        keypoints, descriptors = _orb.detectAndCompute(cv2.cvtColor(window, cv2.COLOR_BGR2GRAY), None)
        self.features = None if descriptors is None or len(keypoints) < 8 else (
            np.float32([k.pt for k in keypoints]), descriptors)

    @property
    def window(self) -> np.ndarray:
        return _window(self.path)


def features(path: Path) -> Art | None:
    """The art window of the scan at `path`; None when it cannot be read."""
    window = _window(str(path))
    return None if window is None else Art(path, window)


# What else a matching window must show, besides the inlier bar, to be the same picture
# (`compare`). Picked on ~90 pairs of the Pokémon bank checked by eye (2026-12-02): the
# same drawing in another frame or scan scores cover 0.13-0.68, structure 0.41-0.99 and
# recolour 0-0.21 (0.30 for one Japanese web-era reprint); a Ken Sugimori figure on
# another background, another drawing of a Trainer or a gold outline print fails cover
# (0.01-0.17) or structure (0.08-0.47), and a shiny, rainbow or gold recolour of the
# same drawing fails recolour (0.27-0.90).
MIN_COVER = 0.12      # the inliers' convex hull over the window
MIN_STRUCTURE = 0.40  # edges of the whole aligned window
MAX_RECOLOUR = 0.25   # share of the aligned window whose chroma moved by more than 20
MAX_RECOLOUR_CLOSE = 0.45  # the same, for prints whose embeddings are within 0.7 (`same_picture`)


def _gradient(gray: np.ndarray) -> np.ndarray:
    blurred = cv2.GaussianBlur(gray.astype(np.float32), (0, 0), 3)
    return cv2.magnitude(cv2.Sobel(blurred, cv2.CV_32F, 1, 0), cv2.Sobel(blurred, cv2.CV_32F, 0, 1))


def compare(a: Art, b: Art, bar: int = 8) -> dict:
    """ORB inliers between two art windows and, once aligned by their homography, how much
    of the window agrees: `cover` (the inliers' convex hull over the window), `structure`
    (correlation of the edges over the whole overlap) and `recolour` (the share of the
    overlap whose Lab a/b chroma differs by more than 20, each window centred on its own
    mean, so a scan's colour cast is not a difference but a shiny or gold recolour is)."""
    if a.features is None or b.features is None:
        return {"inliers": -1}
    pairs = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(a.features[1], b.features[1], k=2)
    good = [m for m, n in (p for p in pairs if len(p) == 2) if m.distance < 0.75 * n.distance]
    if len(good) < 8:
        return {"inliers": 0}
    src = a.features[0][[m.queryIdx for m in good]]
    dst = b.features[0][[m.trainIdx for m in good]]
    homography, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
    if mask is None or homography is None:
        return {"inliers": 0}
    kept = mask.ravel().astype(bool)
    out = {"inliers": int(kept.sum()), "cover": 0.0, "structure": 0.0, "recolour": 1.0}
    if out["inliers"] < max(bar, 8):  # not worth aligning
        return out
    out["cover"] = float(cv2.contourArea(cv2.convexHull(src[kept]))) / (SIZE[0] * SIZE[1])
    try:
        back = np.linalg.inv(homography)
    except np.linalg.LinAlgError:
        return out
    warped = cv2.warpPerspective(b.window, back, SIZE)
    valid = cv2.warpPerspective(np.full(b.window.shape[:2], 255, np.uint8), back, SIZE) > 200
    if valid.mean() < 0.3:
        return out
    ga = _gradient(cv2.cvtColor(a.window, cv2.COLOR_BGR2GRAY))[valid]
    gb = _gradient(cv2.cvtColor(warped, cv2.COLOR_BGR2GRAY))[valid]
    if ga.std() > 0 and gb.std() > 0:
        out["structure"] = float(np.corrcoef(ga, gb)[0, 1])
    la = cv2.cvtColor(cv2.GaussianBlur(a.window, (0, 0), 6), cv2.COLOR_BGR2LAB).astype(np.float32)[..., 1:][valid]
    lb = cv2.cvtColor(cv2.GaussianBlur(warped, (0, 0), 6), cv2.COLOR_BGR2LAB).astype(np.float32)[..., 1:][valid]
    la -= la.mean(0)
    lb -= lb.mean(0)
    out["recolour"] = float((np.linalg.norm(la - lb, axis=1) > 20).mean())
    return out


def same_picture(m: dict, bar: int, cosine: float | None = None) -> bool:
    """`compare`'s verdict: enough inliers, spread over the window, and the whole aligned
    window agreeing in edges and in colour. With the two prints' embedding cosine at 0.7
    or closer the colour may move more (MAX_RECOLOUR_CLOSE): a TCGplayer photo of a
    Japanese card renders colour its own way (0.26-0.41 against the Western scan), while
    every shiny / rainbow / gold recolour checked by eye sat under 0.6 cosine."""
    limit = MAX_RECOLOUR_CLOSE if cosine is not None and cosine >= 0.7 else MAX_RECOLOUR
    return (m["inliers"] >= bar and m.get("cover", 0) >= MIN_COVER
            and m.get("structure", 0) >= MIN_STRUCTURE and m.get("recolour", 1) <= limit)


def refuted(m: dict, cosine: float) -> bool:
    """Evidence of two DIFFERENT pictures, from a `compare` made with bar 8 and the two
    prints' embedding cosine. Weaker than the reverse of `same_picture` on purpose: a
    Japanese card photographed by TCGplayer (foil, glare, its own colour rendering) next to
    a Western scan often proves nothing either way (Hitmonchan base1-7 / jp-575607: cover
    0.08, structure 0.37; Pikachu bw1-115 / jp-600820: recolour 0.41). So:
    - embeddings at 0.7 or closer: never refuted (every wrong pair checked by eye sat
      under 0.65, plain Energies aside; same-picture photo pairs sit at 0.72-0.85);
    - nothing matches at all (under 8 inliers) and the embeddings disagree (< 0.6);
    - the inliers sit on one spot (cover < 0.05) or the aligned edges disagree
      (structure < 0.30): another background around one figure, another drawing;
    - the colours moved (recolour over MAX_RECOLOUR) and the embeddings disagree
      (< 0.5): a shiny, rainbow or gold print of the drawing sat at 0.07-0.47, a
      vintage Japanese holo photographed next to its Western scan at 0.51-0.6."""
    if m["inliers"] < 0 or cosine >= 0.7:
        return False                      # nothing to compare (a plain Energy), or vouched for
    if m["inliers"] < 8:
        return cosine < 0.6
    return (m.get("structure", 0) < 0.30 or m.get("cover", 0) < 0.05
            or (m.get("recolour", 1) > MAX_RECOLOUR and cosine < 0.5))


def inliers(a: Art, b: Art) -> int:
    return compare(a, b)["inliers"]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", default="pokemon")
    ap.add_argument("--bank", type=Path, help="default: data/<game>/recognition/card_embeddings.bin")
    ap.add_argument("--image-dir", type=Path, help="default: the recognition image root's <game>/")
    ap.add_argument("--inliers", type=int, default=25, help="the inlier bar of same_picture")
    ap.add_argument("--reprint-inliers", type=int, default=10, help="the bar between REPRINT_SETS pairs")
    ap.add_argument("--neighbours", type=int, default=6, help="same-name bank neighbours tried per Japanese row")
    ap.add_argument("--neighbour-inliers", type=int, default=25, help="the inlier bar for those pairs (same_picture checks the rest)")
    ap.add_argument("--any-name", type=float, default=0.9, help="cosine above which a Japanese row's nearest rows are tried whatever their name")
    ap.add_argument("--last", type=int, help="only the last N bank rows (what bank_update.py just added)")
    ap.add_argument("--fetch-missing", action="store_true", help="download a compared scan that is not on disk")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--report", type=Path, help="write every merge [a, b, inliers] as JSON")
    args = ap.parse_args()

    bank_path = args.bank or data_root() / args.game / "recognition" / "card_embeddings.bin"
    image_dir = args.image_dir or image_root() / args.game
    bank = bankio.read_bank(bank_path)
    catalog = json.loads((data_root() / args.game / "output" / "cards.json").read_text())
    cards = catalog["cards"]
    collections = collection_sets(catalog.get("sets", []))
    row_of = {p: i for i, p in enumerate(bank.print_ids)}
    first_row: dict[str, int] = {}
    for i, p in enumerate(bank.print_ids):
        first_row.setdefault(p, i)

    def cosine(p: str, q: str) -> float:
        """Of the two prints' own scans (their first rows). Not their extra rows: some
        sources show one print's scan for its reprint too (art_groups_audit.py)."""
        return float(bank.vectors[first_row[p]] @ bank.vectors[first_row[q]])

    set_of = {card["id"]: card["setCode"] for card in cards}
    image_url = {card["id"]: card.get("imageLarge") for card in cards}
    subjects = set(bank.print_ids[-args.last:]) if args.last else None
    clusters: dict[tuple[str, str], list[str]] = defaultdict(list)
    key_of = {card["id"]: name_of(card["name"]) for card in cards}
    for card in cards:
        if subjects is not None:
            break
        if card.get("artist") and card["id"] in row_of:
            clusters[(key_of[card["id"]], card["artist"].casefold())].append(card["id"])
    # Between the sets `name_proof` vouches for, the name is enough to compare (Trainers and
    # Energies often have no illustrator in the catalog, Japan's cards never have one).
    reprints = REPRINT_SETS.get(args.game, {})
    family = (set(reprints) | {code for sources in reprints.values() for code in sources}
              | set(JAPANESE_ORIGINALS.get(args.game, {})) | set(JAPANESE_ORIGINALS.get(args.game, {}).values())
              | BASIC_ENERGY_SETS.get(args.game, set()))
    for card in cards:
        if subjects is None and card["setCode"] in family and card["id"] in row_of:
            clusters[(key_of[card["id"]], "")].append(card["id"])
    clusters = {k: list(dict.fromkeys(v)) for k, v in clusters.items() if len(v) > 1}

    def proof(a: str, b: str) -> str | None:
        return name_proof(args.game, set_of.get(a), set_of.get(b), key_of.get(a, ""), key_of.get(b, ""))

    art = list(bank.meta.get("artGroups") or bank.groups)
    groups = [int(g) for g in bank.groups]
    parent = list(range(len(bank.print_ids)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    # Rows already sharing an art group stay together.
    first: dict[int, int] = {}
    for i, g in enumerate(art):
        parent[find(i)] = find(first.setdefault(g, i))

    cache: dict[str, object] = {}

    def scan_path(p: str) -> Path:
        path = image_dir / f"{sanitize(p)}.webp"
        if path.exists() or not args.fetch_missing or not image_url.get(p):
            return path
        # Kept apart from the recognition images: this is the source file, not their re-encode.
        twin = image_dir / ".twins" / f"{sanitize(p)}.img"
        if not twin.exists():
            try:
                request = urllib.request.Request(image_url[p], headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(request, timeout=30) as response:
                    data = response.read()
                twin.parent.mkdir(parents=True, exist_ok=True)
                twin.write_bytes(data)
            except Exception as error:  # a scan we cannot fetch is a pair we cannot compare
                print(f"  {p}: {error}")
        return twin

    def cached(p: str):
        if p not in cache:
            cache[p] = features(scan_path(p))
        return cache[p]

    candidates, compared = [], 0
    seen: set[tuple[str, str]] = set()
    for ids in clusters.values():
        feats = {p: cached(p) for p in ids}
        for x in range(len(ids)):
            for y in range(x + 1, len(ids)):
                seen.add((ids[x], ids[y]))
                seen.add((ids[y], ids[x]))
        for x in range(len(ids)):
            for y in range(x + 1, len(ids)):
                a, b = feats[ids[x]], feats[ids[y]]
                if set_of[ids[x]] == set_of[ids[y]]:
                    continue
                why = proof(ids[x], ids[y])
                if a is None or b is None or a.features is None or b.features is None:
                    if why:
                        candidates.append((ids[x], ids[y], 0))
                    continue
                compared += 1
                cos = cosine(ids[x], ids[y])
                m = compare(a, b, 8 if why else args.inliers)
                # A set `name_proof` vouches for: the name is near-proof, a holo scan hides the
                # drawing from ORB and moves its colour, so the low bar alone (and, for Japan's
                # photos, no evidence against). Anywhere else the whole window must agree: same
                # name + illustrator is also a shared figure on another background (Ken
                # Sugimori's) or a shiny / rainbow / gold recolour.
                if why:
                    ok = m["inliers"] >= args.reprint_inliers and (why != "japanese-original" or not refuted(m, cos))
                else:
                    ok = same_picture(m, args.inliers, cos)
                if ok:
                    candidates.append((ids[x], ids[y], m["inliers"]))

    # Japan's cards (or, with --last, the rows just added): each one's same-name neighbours.
    japanese = 0
    name_key = {card["id"]: name_of(card["name"]) for card in cards}
    rows_of_name: dict[str, list[int]] = defaultdict(list)
    for p, i in row_of.items():
        if p in name_key:
            rows_of_name[name_key[p]].append(i)
    vectors = bank.vectors.astype(np.float32)
    for p, i in row_of.items():
        if p not in name_key or not (p in subjects if subjects is not None else p.startswith("jp-")):
            continue
        same = [j for j in rows_of_name[name_key[p]] if j != i and set_of.get(bank.print_ids[j]) != set_of[p]]
        sims = vectors[same] @ vectors[i] if same else np.zeros(0, dtype=np.float32)
        tried = [same[int(k)] for k in np.argsort(-sims)[: args.neighbours]]
        # A name the two catalogs spell apart ("Nidoran M" / "Nidoran ♂"): the closest
        # rows of all, when they are close enough to be the same picture.
        every = vectors @ vectors[i]
        for k in np.argsort(-every)[: 4]:
            j = int(k)
            if j != i and every[j] >= args.any_name and set_of.get(bank.print_ids[j]) != set_of[p] and j not in tried:
                tried.append(j)
        for j in tried:
            q = bank.print_ids[j]
            if (p, q) in seen:
                continue
            seen.add((p, q))
            seen.add((q, p))
            a, b = cached(p), cached(q)
            if a is None or b is None:
                continue
            compared += 1
            japanese += 1
            why, cos = proof(p, q), cosine(p, q)
            m = compare(a, b, 8 if why else args.neighbour_inliers)
            if why:
                ok = (m["inliers"] < 0 or m["inliers"] >= args.reprint_inliers) and (
                    why != "japanese-original" or not refuted(m, cos))
            else:
                ok = same_picture(m, args.neighbour_inliers, cos)
            if ok:
                candidates.append((p, q, m["inliers"]))
    if japanese:
        print(f"{japanese} same-name neighbour pairs compared")

    sets_in = {i: {set_of.get(p)} for i, p in enumerate(bank.print_ids)}
    for i in range(len(parent)):
        if find(i) != i:
            sets_in[find(i)] |= sets_in.pop(i)
    # The illustrators of each group, as far as the catalog knows them (Japan's cards have none).
    artist_of = {card["id"]: "".join(ch for ch in card["artist"].casefold() if ch.isalnum()) for card in cards if card.get("artist")}
    artists_in: dict[int, set[str]] = defaultdict(set)
    for i, p in enumerate(bank.print_ids):
        if p in artist_of:
            artists_in[find(i)].add(artist_of[p])
    merged, refused, other_artist = [], 0, 0
    for a, b, n in sorted(candidates, key=lambda m: -m[2]):
        ra, rb = find(row_of[a]), find(row_of[b])
        if ra == rb:
            continue
        joined = sets_in[ra] | sets_in[rb]
        if (sets_in[ra] & sets_in[rb]) - collections or any(len(joined & sources) > 1 for sources in reprints.values()):
            refused += 1
            continue
        # Two drawings by two illustrators are two artworks, however the windows scored:
        # the strongest matches merge first, so a weak bridge between two twins stops here.
        if artists_in[ra] and artists_in[rb] and not (artists_in[ra] & artists_in[rb]):
            other_artist += 1
            continue
        parent[rb] = ra
        sets_in[ra] |= sets_in.pop(rb)
        artists_in[ra] |= artists_in.pop(rb, set())
        merged.append((a, b, n))

    # Every row of a component takes the smallest art group in it.
    smallest: dict[int, int] = {}
    for i in range(len(art)):
        r = find(i)
        smallest[r] = min(smallest.get(r, art[i]), art[i])
    new_art = [smallest[find(i)] for i in range(len(art))]
    # `groups` follow: an art-level bank's groups are its art groups; a name or card
    # level bank's identity groups merge where their art does.
    to_group: dict[int, int] = {}
    for i in range(len(art)):
        r = find(i)
        to_group[r] = min(to_group.get(r, groups[i]), groups[i])
    new_groups = [to_group[find(i)] for i in range(len(groups))]
    if args.last:
        # Only the new rows: the others' groups may be kept apart from their art groups on purpose.
        kept = len(groups) - args.last
        new_groups[:kept] = groups[:kept]

    print(f"{len(clusters)} name+artist clusters, {compared} pairs compared, {len(merged)} merges, "
          f"{refused} refused (a second print of one set), {other_artist} refused (another illustrator)")
    print(f"art groups {len(set(art))} -> {len(set(new_art))}, groups {len(set(groups))} -> {len(set(new_groups))}")
    for a, b, n in merged[:25]:
        print(f"  {a} = {b} ({n})")
    if args.report:
        args.report.write_text(json.dumps(merged))
    if args.dry_run:
        return
    bank.groups = np.asarray(new_groups, dtype=np.int64)
    bank.meta["artGroups"] = new_art
    bank.meta["artReprints"] = {
        "rule": "same name + illustrator, ORB art-window homography, whole aligned window (cover, structure, recolour)",
        "inliers": args.inliers, "cover": MIN_COVER, "structure": MIN_STRUCTURE, "recolour": MAX_RECOLOUR, "recolourClose": MAX_RECOLOUR_CLOSE,
    }
    size = bankio.write_bank(bank_path, bank)
    print(f"wrote {bank_path} ({size} bytes)")


if __name__ == "__main__":
    main()
