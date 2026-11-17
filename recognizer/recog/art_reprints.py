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
and illustrator, they are in DIFFERENT sets, and their art windows match: ORB
features on the window, a RANSAC homography, at least --inliers inliers. Same
artwork scores 80-1000, another drawing of the same Pokémon by the same artist
under 10 (Base Set vs Legendary Collection Mewtwo). Within one set the same
drawing is a variant on purpose (a rainbow or gold secret rare, a WOTC holo
and its non-holo twin): another colour, another price, which the camera does
see, so those stay apart; colour cannot tell them from reprints (a holo
pattern moves it as much as a recolour). Nor may a chain join them: a Double
Rare, its full-art Ultra Rare and its gold Hyper Rare all match the same
Prismatic Evolutions reprint, so matches are merged strongest first and never
into a group that already holds a print of the same set.

Holo scans are the hard case: the foil texture hides the drawing from ORB
(Base Set vs Base Set 2 Chansey scores 34, Magneton 10), while a different
drawing of the same card can reach 20-30 (Floragato's full art). So the low
bar (--reprint-inliers) applies only between a set and the sets that reprint
it wholesale (`REPRINT_SETS`), where the name alone is near-proof; a pair
there with too few features to compare (a plain Energy) counts as the same.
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
art window decides), Western or Japanese. With no illustrator to vouch for the
pair the bar is higher, --neighbour-inliers: two Japanese cards share their
name bar and frame, so two DIFFERENT drawings of one Pokémon score 40-75 there
(a real twin: 300-1000), and one such bridge chained three Volcarona artworks
into a group. Measured on the 26k Japanese rows, of the merges that could be
checked against the Western illustrators 29% were wrong at 40-60 inliers, 8%
at 60-80, 4% at 80-100 and 0.3% above. And whatever the score, a merge is
refused when it would put two different known illustrators in one group.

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


def name_of(name: str) -> str:
    """A card name as both catalogs agree on it: TCGdex's "Poké Ball", "Fire Energy" and
    "Boss's Orders" are TCGplayer's "Poke Ball", "Basic Fire Energy" and "Boss's Orders [Ghetsis] (GYM)"."""
    plain = unicodedata.normalize("NFKD", name).casefold()
    plain = re.sub(r"\([^()]*\)|\[[^\[\]]*\]", " ", plain)
    key = "".join(ch for ch in plain if ch.isalnum())
    return key.removeprefix("basic") or key


def sanitize(print_id: str) -> str:
    """common.sanitize_print_id, the file name a print's scan is stored under."""
    return sanitize_print_id(print_id)


def features(path: Path):
    image = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        return None
    window = cv2.resize(cv2.resize(image, (400, 560))[WINDOW], (700, 470))
    keypoints, descriptors = _orb.detectAndCompute(window, None)
    if descriptors is None or len(keypoints) < 8:
        return None
    return np.float32([k.pt for k in keypoints]), descriptors


def inliers(a, b) -> int:
    pairs = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(a[1], b[1], k=2)
    good = [m for m, n in (p for p in pairs if len(p) == 2) if m.distance < 0.75 * n.distance]
    if len(good) < 8:
        return 0
    src = a[0][[m.queryIdx for m in good]]
    dst = b[0][[m.trainIdx for m in good]]
    _, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
    return int(mask.sum()) if mask is not None else 0


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--game", default="pokemon")
    ap.add_argument("--bank", type=Path, help="default: data/<game>/recognition/card_embeddings.bin")
    ap.add_argument("--image-dir", type=Path, help="default: the recognition image root's <game>/")
    ap.add_argument("--inliers", type=int, default=40)
    ap.add_argument("--reprint-inliers", type=int, default=10, help="the bar between REPRINT_SETS pairs")
    ap.add_argument("--neighbours", type=int, default=6, help="same-name bank neighbours tried per Japanese row")
    ap.add_argument("--neighbour-inliers", type=int, default=80, help="the bar for those pairs (no illustrator to check)")
    ap.add_argument("--any-name", type=float, default=0.9, help="cosine above which a Japanese row's nearest rows are tried whatever their name")
    ap.add_argument("--last", type=int, help="only the last N bank rows (what bank_update.py just added)")
    ap.add_argument("--fetch-missing", action="store_true", help="download a compared scan that is not on disk")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--report", type=Path, help="write every merge [a, b, inliers] as JSON")
    args = ap.parse_args()

    bank_path = args.bank or data_root() / args.game / "recognition" / "card_embeddings.bin"
    image_dir = args.image_dir or image_root() / args.game
    bank = bankio.read_bank(bank_path)
    cards = json.loads((data_root() / args.game / "output" / "cards.json").read_text())["cards"]
    row_of = {p: i for i, p in enumerate(bank.print_ids)}

    set_of = {card["id"]: card["setCode"] for card in cards}
    image_url = {card["id"]: card.get("imageLarge") for card in cards}
    subjects = set(bank.print_ids[-args.last:]) if args.last else None
    clusters: dict[tuple[str, str], list[str]] = defaultdict(list)
    for card in cards:
        if subjects is not None:
            break
        if card.get("artist") and card["id"] in row_of:
            clusters[(card["name"].casefold(), card["artist"].casefold())].append(card["id"])
    # Within the wholesale reprint sets the name is enough to compare (Trainers and
    # Energies often have no illustrator in the catalog).
    reprints = REPRINT_SETS.get(args.game, {})
    family = set(reprints) | {code for sources in reprints.values() for code in sources}
    for card in cards:
        if subjects is None and card["setCode"] in family and card["id"] in row_of:
            clusters[(card["name"].casefold(), "")].append(card["id"])
    clusters = {k: list(dict.fromkeys(v)) for k, v in clusters.items() if len(v) > 1}

    def is_reprint(a: str, b: str) -> bool:
        sa, sb = set_of[a], set_of[b]
        return sa in reprints.get(sb, ()) or sb in reprints.get(sa, ())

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
                reprint = is_reprint(ids[x], ids[y])
                if a is None or b is None:
                    if reprint:
                        candidates.append((ids[x], ids[y], 0))
                    continue
                compared += 1
                n = inliers(a, b)
                if n >= (args.reprint_inliers if reprint else args.inliers):
                    candidates.append((ids[x], ids[y], n))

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
            n = inliers(a, b)
            if n >= args.neighbour_inliers:
                candidates.append((p, q, n))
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
        if sets_in[ra] & sets_in[rb] or any(len(joined & sources) > 1 for sources in reprints.values()):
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
    bank.meta["artReprints"] = {"rule": "same name + illustrator, ORB art-window homography", "inliers": args.inliers}
    size = bankio.write_bank(bank_path, bank)
    print(f"wrote {bank_path} ({size} bytes)")


if __name__ == "__main__":
    main()
