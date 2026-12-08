#!/usr/bin/env python3
"""Re-check a bank's art groups picture by picture: split the wrong ones, join the missed ones.

    recog/.venv/bin/python recog/art_groups_audit.py check --game pokemon --out DIR [--bank B]
    recog/.venv/bin/python recog/art_groups_audit.py apply --game pokemon --corrected DIR/artgroups-corrected.json [--bank B] [--dry-run]

art_reprints.py builds a bank's art groups one merge at a time, and a merge it
once made is never looked at again: a later, stricter rule does not undo it.
`check` looks at every group as it stands. Every pair of prints in a group is
compared with art_reprints.compare (ORB on the art window, then the aligned
window's spread, edges and colour), and the group is split into the connected
components of the pairs that are NOT `refuted`: a group only ever splits on
evidence of two pictures (another background, a recolour, nothing matching),
never on a pair that merely fails to prove one picture (a vintage holo photo:
too little survives the foil to prove anything). Kept without a picture check:
a wholesale reprint set and its source with the same name (the holo case, see
art_reprints.py), a near-duplicate (embedding cosine >= --near, index.py's own
rule), and a pair that cannot be checked (a scan not on disk, a plain Energy
with too few features). Then the opposite, with the strict rule: every two
prints of the same name in different groups and different sets whose
embeddings are within --join-cosine are compared, and their groups joined
when they pass `same_picture`, unless that would put two prints of one set or
two known illustrators in one group (art_reprints.py's guards).

It writes, under --out:
  artgroups-pairs.jsonl      every comparison: a, b, inliers, cover, structure, recolour, cosine, verdict
  artgroups-splits.json      each split group: its prints, and the components it becomes
  artgroups-joins.json       each join: the two groups' prints and the pair that joined them
  artgroups-corrected.json   {printId: component key} for every print of a multi-print group
                             after the splits and joins (the key is the component's smallest
                             print id): what `apply` writes into a bank

`apply` reads a corrected assignment and rewrites the bank's `artGroups` (and its
`groups`, when they partition the prints exactly as the art groups do, as in an
art-level bank) so that the listed prints are grouped as the file says. A print
the file does not list (a row added after the check) stays with the first listed
print of its current group. Rows of one print always share a group (extra rows).
Vectors, accept rule and every other key are untouched.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from multiprocessing import Pool
from pathlib import Path

import cv2
import numpy as np

import bankio
from art_reprints import MAX_RECOLOUR, REPRINT_SETS, collection_sets, compare, features, name_of, name_proof, refuted, same_picture, sanitize
from common import data_root, image_root

_ctx: dict = {}


def _scan(p: str) -> Path:
    image_dir: Path = _ctx["image_dir"]
    path = image_dir / f"{sanitize(p)}.webp"
    if path.exists():
        return path
    twin = image_dir / ".twins" / f"{sanitize(p)}.img"
    return twin if twin.exists() else path


def _init(ctx: dict) -> None:
    cv2.setNumThreads(1)
    _ctx.update(ctx)


PROOFS = ("reprint-set", "japanese-original", "basic-energy")
SAME = ("picture", "near-duplicate") + PROOFS


def _proof(a: str, b: str) -> str | None:
    return name_proof(_ctx["game"], _ctx["set_of"].get(a), _ctx["set_of"].get(b),
                      _ctx["name_of"].get(a, ""), _ctx["name_of"].get(b, ""))


def _two_illustrators(a: str, b: str) -> bool:
    x, y = _ctx["artist_of"].get(a), _ctx["artist_of"].get(b)
    return bool(x and y and x != y)


def confidently_refuted(m: dict, cos: float) -> bool:
    """`refuted` with the pictures clearly told apart, for `--split confident`. A scanner
    that offers every print of a group in its chooser (printChoice delta 2.0) loses a
    printing behind a wrong split, while a wrong join only adds a row, so a split must be
    sure: the line art matches (>= 25 inliers) and the colours moved (a shiny, rainbow or
    gold recolour) or it matches on one spot only (a figure on another background), or
    nothing matches and the embeddings are far apart (another drawing). A pair that only
    fails to match while the embeddings sit at 0.4-0.7 (a foil photo, a worn scan) is
    doubtful and keeps its group."""
    if not refuted(m, cos):
        return False
    if m["inliers"] < 8:
        return cos < 0.4
    if m["inliers"] >= 25 and m.get("recolour", 0) > MAX_RECOLOUR and cos < 0.5:
        return True
    if m["inliers"] >= 25 and m.get("cover", 1) < 0.05:
        return True
    return m.get("structure", 1) < 0.30 and cos < 0.4


def _verdict(a: str, b: str, m: dict, cos: float) -> str:
    """A pair inside a group: the same picture ('picture', 'near-duplicate' or a
    `name_proof`), 'no' (refuted: two pictures, or two known illustrators), 'doubt'
    (refuted, but not confidently: kept under `--split confident`), 'unsure' or
    'unchecked' (kept)."""
    if cos >= _ctx["near"]:
        return "near-duplicate"
    if _two_illustrators(a, b):
        return "no"           # art_reprints' guard, which merges made before it never met
    why = _proof(a, b)
    if why and (why != "japanese-original" or m["inliers"] < 0 or not refuted(m, cos)):
        return why
    if m["inliers"] == -1:
        return "unchecked"    # too few features to compare (a plain Energy)
    if same_picture(m, _ctx["inliers"], cos):
        return "picture"
    if not refuted(m, cos):
        return "unsure"
    return "no" if _ctx.get("split") != "confident" or confidently_refuted(m, cos) else "doubt"


def _across(a: str, b: str, m: dict, cos: float) -> str:
    """A pair in two groups: joined only on proof, never for lack of evidence."""
    if m["inliers"] == -2 or _two_illustrators(a, b):
        return "no"
    why = _proof(a, b)
    if why:
        if m["inliers"] == -1 or (m["inliers"] >= _ctx["reprint_inliers"]
                                  and (why != "japanese-original" or not refuted(m, cos))):
            return why
        return "no"
    return "picture" if same_picture(m, _ctx["inliers"], cos) else "no"


def _check_group(item):
    """Every pair of one art group: [(a, b, measurement, cosine, verdict)]."""
    prints, cosines = item
    arts = {p: features(_scan(p)) for p in prints}
    out = []
    for x in range(len(prints)):
        for y in range(x + 1, len(prints)):
            a, b = prints[x], prints[y]
            cos = float(cosines[x][y])
            if arts[a] is None or arts[b] is None:
                m = {"inliers": -2}  # no scan on disk: cannot be checked, so it is kept
                out.append((a, b, m, cos, "near-duplicate" if cos >= _ctx["near"] else "unchecked"))
                continue
            m = compare(arts[a], arts[b], 8)  # measured in full: `refuted` reads it below the bar
            out.append((a, b, m, cos, _verdict(a, b, m, cos)))
    return out


def _check_pair(item):
    a, b, cos = item
    fa, fb = features(_scan(a)), features(_scan(b))
    if fa is None or fb is None:
        return a, b, {"inliers": -2}, cos, "unchecked"
    m = compare(fa, fb, 8 if _proof(a, b) else _ctx["inliers"])
    return a, b, m, cos, _across(a, b, m, cos)


class Partition:
    def __init__(self, items):
        self.parent = {i: i for i in items}

    def find(self, i):
        while self.parent[i] != i:
            self.parent[i] = self.parent[self.parent[i]]
            i = self.parent[i]
        return i

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[max(ra, rb)] = min(ra, rb)


def first_rows(bank) -> dict[str, int]:
    first: dict[str, int] = {}
    for i, p in enumerate(bank.print_ids):
        first.setdefault(p, i)
    return first


def check(args) -> None:
    bank_path = args.bank or data_root() / args.game / "recognition" / "card_embeddings.bin"
    bank = bankio.read_bank(bank_path)
    catalog = json.loads((data_root() / args.game / "output" / "cards.json").read_text())
    cards = catalog["cards"]
    collections = collection_sets(catalog.get("sets", []))
    card_of = {c["id"]: c for c in cards}
    art = list(bank.meta.get("artGroups") or bank.groups)
    first = first_rows(bank)
    vectors = bank.vectors.astype(np.float32)
    rows_by_print: dict[str, list[int]] = defaultdict(list)
    for i, p in enumerate(bank.print_ids):
        rows_by_print[p].append(i)

    def own_cosines(ps: list[str]) -> np.ndarray:
        """Print x print, between their own scans (first rows): what every verdict reads.
        An extra row is another source's picture, and some sources show one print's
        scan for its reprint too (Professor's Letter xy8-146 sits at 0.996 from xy1-123
        through one), so extra rows only ever pick candidates."""
        x = vectors[[first[p] for p in ps]]
        return x @ x.T

    def cosines(ps: list[str]) -> np.ndarray:
        """Print x print: the closest pair of their rows (extra rows are more pictures)."""
        rows = [i for p in ps for i in rows_by_print[p]]
        owner = np.repeat(np.arange(len(ps)), [len(rows_by_print[p]) for p in ps])
        sims = vectors[rows] @ vectors[rows].T
        out = np.full((len(ps), len(ps)), -1.0, dtype=np.float32)
        np.maximum.at(out, (owner[:, None].repeat(len(rows), 1), owner[None, :].repeat(len(rows), 0)), sims)
        return out

    members: dict[int, list[str]] = defaultdict(list)
    for p, i in first.items():
        members[int(art[i])].append(p)
    ctx = {
        "image_dir": args.image_dir or image_root() / args.game,
        "set_of": {c["id"]: c["setCode"] for c in cards},
        "name_of": {c["id"]: name_of(c["name"]) for c in cards},
        "artist_of": {c["id"]: "".join(ch for ch in c["artist"].casefold() if ch.isalnum()) for c in cards if c.get("artist")},
        "game": args.game,
        "near": args.near,
        "inliers": args.inliers,
        "reprint_inliers": args.reprint_inliers,
        "split": args.split,
    }
    reprints = REPRINT_SETS.get(args.game, {})
    # --overrides: verdicts made by eye where the measurements mislead (a vintage holo photo
    # next to a scan, a source showing another print's picture). `same`: pairs kept in one
    # group; `detach`: prints taken out of their group and never joined to another.
    overrides = json.loads(args.overrides.read_text()) if args.overrides else {}
    same_by_eye = [tuple(pair) for pair in overrides.get("same", [])]
    detach = set(overrides.get("detach", []))
    _init(ctx)
    args.out.mkdir(parents=True, exist_ok=True)
    log = (args.out / "artgroups-pairs.jsonl").open("w")

    def record(a, b, m, cos, verdict, kind):
        log.write(json.dumps({"kind": kind, "a": a, "b": b, **{k: round(v, 3) for k, v in m.items()},
                              "cosine": round(cos, 3), "verdict": verdict}) + "\n")

    # 1. Splits: the verified components of every group.
    multi = sorted((g for g, ps in members.items() if len(ps) > 1), key=lambda g: -len(members[g]))
    items = []
    for g in multi:
        ps = members[g]
        items.append((ps, own_cosines(ps).tolist()))
    component = Partition(list(first.values()))
    splits = []
    # --reuse: the measurements of an earlier run (pictures unchanged), so a new rule
    # re-derives its verdicts in seconds; only pairs it lacks are compared.
    reused: dict[tuple[str, str, str], dict] = {}
    if args.reuse:
        for line in args.reuse.read_text().splitlines():
            r = json.loads(line)
            m = {k: r[k] for k in ("inliers", "cover", "structure", "recolour") if k in r}
            reused[(r["kind"], r["a"], r["b"])] = reused[(r["kind"], r["b"], r["a"])] = m

    def known(kind: str, a: str, b: str, cos: float):
        m = reused.get((kind, a, b))
        if m is None:
            return None
        if kind == "within":
            if m["inliers"] == -2:
                return a, b, m, cos, "near-duplicate" if cos >= args.near else "unchecked"
            return a, b, m, cos, _verdict(a, b, m, cos)
        if _proof(a, b) and m["inliers"] >= 8 and "cover" not in m:
            return None       # measured with the strict bar only: a proof pair needs it all
        return a, b, m, cos, _across(a, b, m, cos)

    def within_pairs(item):
        ps, cosines = item
        return [known("within", ps[x], ps[y], float(cosines[x][y])) for x in range(len(ps)) for y in range(x + 1, len(ps))]

    with Pool(args.workers, initializer=_init, initargs=(ctx,)) as pool:
        ready = [within_pairs(item) if reused else [None] for item in items]
        todo = [item for item, pairs in zip(items, ready) if None in pairs]
        fresh = pool.imap(_check_group, todo, chunksize=4)
        for done, (item, pairs) in enumerate(zip(items, ready), 1):
            if None in pairs:
                pairs = next(fresh)
            for a, b, m, cos, verdict in pairs:
                if a in detach or b in detach:
                    verdict = "no (by eye)"
                record(a, b, m, cos, verdict, "within")
                if not verdict.startswith("no"):
                    component.union(first[a], first[b])
            if done % 1000 == 0:
                print(f"  {done}/{len(multi)} groups checked", flush=True)
    # Decided by eye (--overrides): the same picture whatever the measurements say.
    for a, b in same_by_eye:
        if a in first and b in first:
            component.union(first[a], first[b])
    for g in multi:
        parts: dict[int, list[str]] = defaultdict(list)
        for p in members[g]:
            parts[component.find(first[p])].append(p)
        if len(parts) > 1:
            splits.append({"artGroup": g, "prints": members[g], "names": sorted({card_of.get(p, {}).get("name", "?") for p in members[g]}),
                           "components": sorted((sorted(v) for v in parts.values()), key=lambda v: v[0])})
    print(f"{len(multi)} multi-print groups, {len(splits)} split into {sum(len(s['components']) for s in splits)} components")

    # 2. Joins: same name, other group, other set, and something to go on: a name proof,
    # the same known illustrator (art_reprints' own clusters), or close embeddings.
    by_name: dict[str, list[str]] = defaultdict(list)
    for p in first:
        if p in ctx["name_of"]:
            by_name[ctx["name_of"][p]].append(p)
    candidates = []
    for ps in by_name.values():
        if len(ps) < 2:
            continue
        sims, own = cosines(ps), own_cosines(ps)
        for i in range(len(ps)):
            for j in range(i + 1, len(ps)):
                a, b = ps[i], ps[j]
                if a in detach or b in detach:
                    continue
                if ctx["set_of"][a] == ctx["set_of"][b] or component.find(first[a]) == component.find(first[b]):
                    continue
                artist_a, artist_b = ctx["artist_of"].get(a), ctx["artist_of"].get(b)
                if artist_a and artist_b and artist_a != artist_b:
                    continue
                if sims[i, j] >= args.join_cosine or (artist_a and artist_a == artist_b) or _proof(a, b):
                    candidates.append((a, b, float(own[i, j])))
    print(f"{len(candidates)} same-name pairs across groups (cosine >= {args.join_cosine}, same illustrator or a name proof)")
    sets_in: dict[int, set] = defaultdict(set)
    artists_in: dict[int, set] = defaultdict(set)
    for p, i in first.items():
        r = component.find(i)
        sets_in[r].add(ctx["set_of"].get(p))
        artist = (card_of.get(p, {}).get("artist") or "").casefold()
        if artist:
            artists_in[r].add("".join(ch for ch in artist if ch.isalnum()))
    verified = []
    done_pairs = [known("across", a, b, cos) for a, b, cos in candidates]
    todo = [c for c, d in zip(candidates, done_pairs) if d is None]
    with Pool(args.workers, initializer=_init, initargs=(ctx,)) as pool:
        for a, b, m, cos, verdict in [d for d in done_pairs if d] + list(pool.imap(_check_pair, todo, chunksize=16)):
            record(a, b, m, cos, verdict, "across")
            if verdict in SAME:
                verified.append((a, b, m, cos))
    joins, refused = [], defaultdict(int)
    for a, b, m, cos in sorted(verified, key=lambda v: (-v[2]["inliers"], -v[3])):
        ra, rb = component.find(first[a]), component.find(first[b])
        if ra == rb:
            continue
        if (sets_in[ra] & sets_in[rb]) - collections:
            refused["a print of one set on both sides (not a promo, kit or deck)"] += 1
            continue
        if artists_in[ra] and artists_in[rb] and not artists_in[ra] & artists_in[rb]:
            refused["two illustrators"] += 1
            continue
        if any(len((sets_in[ra] | sets_in[rb]) & sources) > 1 for sources in reprints.values()):
            refused["two sources of one reprint set"] += 1
            continue
        left = sorted(p for p, i in first.items() if component.find(i) == ra) if args.verbose_joins else None
        joins.append({"a": a, "b": b, "inliers": m["inliers"], "cosine": round(cos, 3),
                      "names": sorted({card_of.get(a, {}).get("name", "?"), card_of.get(b, {}).get("name", "?")}),
                      **({"left": left} if left else {})})
        component.union(ra, rb)
        r = component.find(ra)
        sets_in[r] = sets_in.pop(ra, set()) | sets_in.pop(rb, set())
        artists_in[r] = artists_in.pop(ra, set()) | artists_in.pop(rb, set())
    print(f"{len(verified)} pairs verified, {len(joins)} joins, refused: {dict(refused)}")
    log.close()

    final: dict[int, list[str]] = defaultdict(list)
    for p, i in first.items():
        final[component.find(i)].append(p)
    # Every print of the bank, singletons included, so `apply` leaves nothing to guess.
    corrected = {}
    for ps in final.values():
        key = min(ps)
        for p in ps:
            corrected[p] = key
    (args.out / "artgroups-splits.json").write_text(json.dumps(splits, indent=1))
    (args.out / "artgroups-joins.json").write_text(json.dumps(joins, indent=1))
    (args.out / "artgroups-corrected.json").write_text(json.dumps(
        {"game": args.game, "bank": str(bank_path), "rule": rule(args), "assignment": corrected}))
    before = len({int(a) for a in art})
    after = len({component.find(i) for i in first.values()})
    print(f"art groups {before} -> {after}; wrote {args.out}")


def rule(args) -> dict:
    import art_reprints
    return {"inliers": args.inliers, "cover": art_reprints.MIN_COVER, "structure": art_reprints.MIN_STRUCTURE,
            "recolour": art_reprints.MAX_RECOLOUR, "recolourClose": art_reprints.MAX_RECOLOUR_CLOSE, "near": args.near, "joinCosine": args.join_cosine, "split": args.split}


def apply(args) -> None:
    bank_path = args.bank or data_root() / args.game / "recognition" / "card_embeddings.bin"
    bank = bankio.read_bank(bank_path)
    corrected: dict[str, str] = json.loads(args.corrected.read_text())["assignment"]
    art = [int(a) for a in (bank.meta.get("artGroups") or bank.groups)]
    groups = [int(g) for g in bank.groups]
    # The identity groups follow the art groups only where they are the same partition.
    pairs = set(zip(art, groups))
    follow = len(pairs) == len(set(art)) == len(set(groups))
    rows = range(len(art))
    part = Partition(list(rows))
    first = first_rows(bank)
    for i, p in enumerate(bank.print_ids):
        part.union(i, first[p])
    by_key: dict[str, int] = {}
    for p, key in corrected.items():
        if p in first:
            if key in by_key:
                part.union(by_key[key], first[p])
            else:
                by_key[key] = first[p]
    # A print the file does not list (a row added after the check) joins the first listed
    # print of its current group; a group with no listed print stays as it is.
    anchor: dict[int, int] = {}
    for p, i in sorted(first.items(), key=lambda t: t[1]):
        if p in corrected:
            anchor.setdefault(art[i], i)
    untouched: dict[int, int] = {}
    unknown = 0
    for p, i in first.items():
        if p in corrected:
            continue
        if art[i] in anchor:
            part.union(i, anchor[art[i]])
            unknown += 1
        else:
            part.union(i, untouched.setdefault(art[i], i))
    # Each component keeps the smallest old art id it holds; a second component of one
    # old id gets a new one.
    by_comp: dict[int, list[int]] = defaultdict(list)
    for i in rows:
        by_comp[part.find(i)].append(i)
    used: set[int] = set()
    comp_ids: dict[int, int] = {}
    next_id = max(art + groups) + 1
    for r, members in sorted(by_comp.items(), key=lambda t: (min(art[j] for j in t[1]), min(t[1]))):
        candidate = min(art[j] for j in members)
        if candidate in used:
            candidate, next_id = next_id, next_id + 1
        used.add(candidate)
        comp_ids[r] = candidate
    new_art = [comp_ids[part.find(i)] for i in rows]
    new_groups = new_art if follow else groups
    print(f"art groups {len(set(art))} -> {len(set(new_art))}, groups {len(set(groups))} -> {len(set(new_groups))}"
          f" ({'follow the art groups' if follow else 'kept: not an art-level bank'}); {unknown} unlisted print(s) kept with their group")
    if args.dry_run:
        return
    bank.meta["artGroups"] = new_art
    bank.groups = np.asarray(new_groups, dtype=np.int64)
    audit = json.loads(args.corrected.read_text()).get("rule")
    bank.meta["artReprints"] = {**(bank.meta.get("artReprints") or {}), "audit": audit}
    size = bankio.write_bank(bank_path, bank)
    print(f"wrote {bank_path} ({size} bytes)")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="command", required=True)
    c = sub.add_parser("check")
    c.add_argument("--game", default="pokemon")
    c.add_argument("--bank", type=Path)
    c.add_argument("--image-dir", type=Path)
    c.add_argument("--out", type=Path, required=True)
    c.add_argument("--inliers", type=int, default=25, help="the inlier bar of same_picture (art_reprints.py's)")
    c.add_argument("--near", type=float, default=0.95, help="embedding cosine above which two prints are near-duplicates")
    c.add_argument("--join-cosine", type=float, default=0.6,
                   help="same-name pairs across groups compared from this cosine (their closest rows)")
    c.add_argument("--reprint-inliers", type=int, default=10, help="art_reprints' bar for name-proof pairs")
    c.add_argument("--split", choices=("confident", "evidence"), default="confident",
                   help="confident: split only on a confident refutation (recolour, figure on another "
                        "background, another drawing); evidence: on any `refuted` pair (the 2026-12-02 first pass)")
    c.add_argument("--workers", type=int, default=3)
    c.add_argument("--verbose-joins", action="store_true")
    c.add_argument("--reuse", type=Path, help="an earlier run's artgroups-pairs.jsonl: its measurements are reused")
    c.add_argument("--overrides", type=Path,
                   help='verdicts made by eye: {"same": [[a, b], ...], "detach": [printId, ...]} (recog/art_groups_overrides.<game>.json)')
    a = sub.add_parser("apply")
    a.add_argument("--game", default="pokemon")
    a.add_argument("--bank", type=Path)
    a.add_argument("--corrected", type=Path, required=True)
    a.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    (check if args.command == "check" else apply)(args)


if __name__ == "__main__":
    sys.exit(main())
