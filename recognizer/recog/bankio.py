"""The embedding bank file ("IWEB") and the matcher, in numpy.

The TypeScript reader is the scan engine's src/embedding-bank.ts, and every
other reader (Inkwell's native apps have one each) must agree with it byte for
byte, so the layout is spelled out once, here and there.

Format version 2 (what `write_bank` writes):

  offset  size  field
  0       4     magic, the ASCII bytes "IWEB"
  4       2     format version (uint16 LE) = 2
  6       1     dtype: 1 = float16, 2 = int8 + a float32 scale per row (the default)
  7       1     reserved, 0
  8       4     dim (uint32 LE)
  12      4     count (uint32 LE)
  16      4     metadata length in bytes (uint32 LE)
  20      4     tables length in bytes (uint32 LE)
  24      8     reserved, 0
  32      n     metadata, UTF-8 JSON: gameId, accept {tau, delta}, model {...},
                builtAt, views, grouping, cropMode, ... -- everything but the
                four per-row tables below
  ...           zero padding to a multiple of 16
  ...     t     tables, in order: printIds, cardIds (string columns), groups,
                artGroups (integer columns)
  ...           zero padding to a multiple of 16
  ...           vectors. float16: count x dim float16 LE, row-major. int8:
                count float32 LE scales, then count x dim int8, row-major; a
                row is its int8 values times its scale, and the scale is
                1 / the int8 row's norm, so a decoded row is unit length.

A string column:

  u8   kind     0 = the printIds column again (cardIds only: every card id is
                its print id), nothing follows; 1 = strings
  u8   form     0 = UTF-8: each entry is u8 length + bytes; 1 = UUID: each entry
                is the 16 bytes of a canonical lowercase UUID, then u8 length +
                the UTF-8 bytes that follow it in the id (MTG's ":1" back faces)
  u8   index    0 = one entry per row, in row order; 2 / 4 = the distinct
                entries (a pool), then a uint16 / uint32 LE pool index per row
  u8   reserved
  u32  entries  (LE)
  ...           entries, then the per-row index when there is one

An integer column: u8 width (0 = absent, artGroups only; 2 = uint16 LE;
4 = int32 LE), 3 reserved bytes, then count values.

Version 1 (still read, written only by `write_bank(..., version=1)` and by the
TypeScript `encodeEmbeddingBankV1` for the readers that predate version 2) has
no tables: bytes 20-31 are reserved, the per-row arrays printIds, cardIds,
groups and artGroups are keys of the metadata JSON, and the vectors are always
float16.

A match is the row with the highest cosine similarity; its MARGIN is that score
minus the best score of any row in a DIFFERENT identity group. A match is shown
only when score >= tau and margin >= delta -- a reprint never shrinks the margin
of its own original, and a lookalike that is not the same card makes the
matcher abstain instead of guess.

int8 against float16 moves a cosine by at most ~0.003 (every shipped bank,
noisy copies of its own rows), well inside the 0.01 grid the accept rules are
picked on.

`python bankio.py <bank.bin>...` rewrites banks in the current format.
"""
from __future__ import annotations

import json
import re
import struct
import sys
import uuid
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

MAGIC = b"IWEB"
VERSION = 2
DTYPE_F16 = 1
DTYPE_I8 = 2
HEADER = 32
TABLE_KEYS = ("printIds", "cardIds", "groups", "artGroups")
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


@dataclass
class Bank:
    vectors: np.ndarray                 # count x dim float32, unit rows
    print_ids: list[str]
    card_ids: list[str]
    groups: np.ndarray                  # count, int
    meta: dict = field(default_factory=dict)

    @property
    def dim(self) -> int:
        return int(self.vectors.shape[1])


def _pad16(n: int) -> int:
    return (-n) % 16


def _quantize(vectors: np.ndarray) -> bytes:
    """int8 rows scaled to their largest component, each with the scale that makes it unit length."""
    v = np.asarray(vectors, np.float32)
    peak = np.abs(v).max(axis=1, keepdims=True)
    q = np.clip(np.rint(v / np.where(peak > 0, peak, 1) * 127), -127, 127).astype(np.int8)
    norm = np.linalg.norm(q.astype(np.float32), axis=1)
    scale = np.where(norm > 0, 1 / np.where(norm > 0, norm, 1), 0).astype("<f4")
    return scale.tobytes() + q.tobytes()


def _string_entry(form: int, s: str) -> bytes:
    if form == 1:
        tail = s[36:].encode()
        head = uuid.UUID(s[:36]).bytes
    else:
        head, tail = b"", s.encode()
    if len(tail) > 255:
        raise ValueError(f"id too long for a bank: {s!r}")
    return head + bytes([len(tail)]) + tail


def _string_column(ids: list[str]) -> bytes:
    form = 1 if ids and all(_UUID.match(i) for i in ids) else 0
    pool = list(dict.fromkeys(ids))
    if len(pool) == len(ids):
        index, entries, rows = 0, ids, b""
    else:
        at = {s: i for i, s in enumerate(pool)}
        index = 2 if len(pool) <= 0x10000 else 4
        entries = pool
        rows = np.asarray([at[i] for i in ids], "<u2" if index == 2 else "<u4").tobytes()
    body = b"".join(_string_entry(form, i) for i in entries)
    return struct.pack("<BBBBI", 1, form, index, 0, len(entries)) + body + rows


def _int_column(values) -> bytes:
    if values is None:
        return bytes(4)
    a = np.asarray(values, np.int64)
    if len(a) and a.min() >= 0 and a.max() <= 0xFFFF:
        return bytes([2, 0, 0, 0]) + a.astype("<u2").tobytes()
    return bytes([4, 0, 0, 0]) + a.astype("<i4").tobytes()


def write_bank(path: str | Path, bank: Bank, version: int = VERSION, dtype: int = DTYPE_I8) -> int:
    count, dim = bank.vectors.shape
    meta = dict(bank.meta)
    if version == 1:
        meta.update(printIds=bank.print_ids, cardIds=bank.card_ids, groups=[int(g) for g in bank.groups])
        blob = json.dumps(meta, separators=(",", ":")).encode()
        head = MAGIC + struct.pack("<HBBIII", 1, DTYPE_F16, 0, dim, count, len(blob)) + bytes(12)
        data = head + blob + bytes(_pad16(HEADER + len(blob))) + bank.vectors.astype("<f2").tobytes()
    else:
        art = meta.pop("artGroups", None)
        for key in TABLE_KEYS:
            meta.pop(key, None)
        if not (len(bank.print_ids) == len(bank.card_ids) == len(bank.groups) == count) or (art is not None and len(art) != count):
            raise ValueError("bank tables do not match its row count")
        cards = bytes(8) if bank.card_ids == bank.print_ids else _string_column(bank.card_ids)
        tables = _string_column(bank.print_ids) + cards + _int_column(bank.groups) + _int_column(art)
        blob = json.dumps(meta, separators=(",", ":")).encode()
        head = MAGIC + struct.pack("<HBBIIII", version, dtype, 0, dim, count, len(blob), len(tables)) + bytes(8)
        body = _quantize(bank.vectors) if dtype == DTYPE_I8 else bank.vectors.astype("<f2").tobytes()
        meta_end = HEADER + len(blob) + _pad16(HEADER + len(blob))
        data = head + blob + bytes(_pad16(HEADER + len(blob))) + tables + bytes(_pad16(meta_end + len(tables))) + body
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(data)
    return len(data)


class _Cursor:
    def __init__(self, data: bytes, at: int):
        self.data, self.at = data, at

    def take(self, n: int) -> bytes:
        if self.at + n > len(self.data):
            raise ValueError("bank is truncated")
        out = self.data[self.at:self.at + n]
        self.at += n
        return out


def _read_strings(c: _Cursor, count: int, print_ids: list[str] | None) -> list[str]:
    kind, form, index, _, entries = struct.unpack("<BBBBI", c.take(8))
    if kind == 0:
        if print_ids is None:
            raise ValueError("bank printIds cannot refer to themselves")
        return list(print_ids)
    if kind != 1 or form not in (0, 1) or index not in (0, 2, 4):
        raise ValueError(f"unsupported bank string column {kind}/{form}/{index}")
    pool = []
    for _ in range(entries):
        head = str(uuid.UUID(bytes=c.take(16))) if form == 1 else ""
        pool.append(head + c.take(c.take(1)[0]).decode())
    if index == 0:
        if entries != count:
            raise ValueError("bank tables do not match its row count")
        return pool
    rows = np.frombuffer(c.take(count * index), "<u2" if index == 2 else "<u4")
    return [pool[i] for i in rows]


def _read_ints(c: _Cursor, count: int) -> np.ndarray | None:
    width = c.take(4)[0]
    if width == 0:
        return None
    if width not in (2, 4):
        raise ValueError(f"unsupported bank integer column width {width}")
    return np.frombuffer(c.take(count * width), "<u2" if width == 2 else "<i4").astype(np.int64)


def read_bank(path: str | Path) -> Bank:
    data = Path(path).read_bytes()
    if data[:4] != MAGIC:
        raise ValueError(f"{path}: not an IWEB bank")
    version, dtype, _, dim, count, mlen, tlen = struct.unpack_from("<HBBIIII", data, 4)
    if version not in (1, 2) or dtype not in ((DTYPE_F16,) if version == 1 else (DTYPE_F16, DTYPE_I8)):
        raise ValueError(f"{path}: unsupported bank version {version} / dtype {dtype}")
    meta = json.loads(data[HEADER:HEADER + mlen])
    start = HEADER + mlen + _pad16(HEADER + mlen)
    if version == 1:
        print_ids, card_ids, groups = meta.pop("printIds"), meta.pop("cardIds"), np.asarray(meta.pop("groups"))
    else:
        c = _Cursor(data, start)
        print_ids = _read_strings(c, count, None)
        card_ids = _read_strings(c, count, print_ids)
        groups = _read_ints(c, count)
        art = _read_ints(c, count)
        if groups is None or c.at != start + tlen:
            raise ValueError(f"{path}: bad bank tables")
        if art is not None:
            meta["artGroups"] = [int(g) for g in art]
        start += tlen + _pad16(start + tlen)
    if dtype == DTYPE_F16:
        vec = np.frombuffer(data, dtype="<f2", count=count * dim, offset=start).astype(np.float32).reshape(count, dim)
    else:
        scale = np.frombuffer(data, dtype="<f4", count=count, offset=start)
        q = np.frombuffer(data, dtype=np.int8, count=count * dim, offset=start + 4 * count).reshape(count, dim)
        vec = q.astype(np.float32) * scale[:, None]
    return Bank(vec, print_ids, card_ids, groups, meta)


@dataclass
class Matches:
    best: np.ndarray        # row index per query
    score: np.ndarray       # cosine of the best row
    margin: np.ndarray      # score - best cosine of a different group
    orient: np.ndarray      # 0 upright, 1 rotated 180 (when both were given)


def match(bank: Bank, queries: np.ndarray, rotated: np.ndarray | None = None, chunk: int = 512) -> Matches:
    """Best row + margin for each query; with `rotated`, the better orientation wins."""
    vec = bank.vectors
    groups = bank.groups

    def one(q: np.ndarray):
        best = np.empty(len(q), np.int64)
        score = np.empty(len(q), np.float32)
        margin = np.empty(len(q), np.float32)
        for s in range(0, len(q), chunk):
            sims = q[s:s + chunk] @ vec.T
            b = sims.argmax(axis=1)
            sc = sims[np.arange(len(b)), b]
            same = groups[None, :] == groups[b][:, None]
            other = np.where(same, -np.inf, sims).max(axis=1)
            best[s:s + chunk], score[s:s + chunk] = b, sc
            margin[s:s + chunk] = sc - np.where(np.isfinite(other), other, -1.0)
        return best, score, margin

    b0, s0, m0 = one(queries)
    if rotated is None:
        return Matches(b0, s0, m0, np.zeros(len(b0), np.int64))
    b1, s1, m1 = one(rotated)
    flip = s1 > s0
    return Matches(np.where(flip, b1, b0), np.where(flip, s1, s0), np.where(flip, m1, m0), flip.astype(np.int64))


def correct(bank: Bank, best: np.ndarray, true_rows: np.ndarray) -> np.ndarray:
    """Right when the matched row is in the true row's group, or is the same catalog card.
    A negative (true row -1: no card at all) is never right."""
    rows = np.maximum(true_rows, 0)
    same_group = bank.groups[best] == bank.groups[rows]
    cards = np.asarray(bank.card_ids)
    return (same_group | (cards[best] == cards[rows])) & (true_rows >= 0)


def rates(ok: np.ndarray, score: np.ndarray, margin: np.ndarray, tau: float, delta: float,
          positive: np.ndarray | None = None) -> dict:
    """named right = shown and right / card queries; wrong of shown = shown and wrong / shown,
    where a negative that is shown at all is wrong (a name shown over a card back)."""
    positive = np.ones(len(ok), bool) if positive is None else positive
    shown = (score >= tau) & (margin >= delta)
    n_pos, n_neg = int(positive.sum()), int((~positive).sum())
    out = {
        "named_right": float((shown & ok & positive).sum() / max(1, n_pos)),
        "wrong_of_shown": float((shown & ~ok).sum() / max(1, shown.sum())),
        "abstain": float((~shown & positive).sum() / max(1, n_pos)),
        "top1": float((ok & positive).sum() / max(1, n_pos)),
        "n": int(len(ok)),
    }
    if n_neg:
        out["negatives_shown"] = float((shown & ~positive).sum() / n_neg)
    return out


def calibrate(ok: np.ndarray, score: np.ndarray, margin: np.ndarray, max_wrong: float,
              positive: np.ndarray | None = None) -> dict:
    """The (tau, delta) that names the most cards while keeping wrong-of-shown under max_wrong."""
    best = {"tau": 1.0, "delta": 1.0, "named_right": -1.0}
    # integer grids, rounded: the thresholds tested are exactly the ones reported
    for tau in (round(t / 100, 2) for t in range(20, 96)):
        for delta in (round(d / 1000, 3) for d in range(0, 201, 5)):
            r = rates(ok, score, margin, tau, delta, positive)
            if r["wrong_of_shown"] <= max_wrong and r["named_right"] > best["named_right"] + 1e-9:
                best = {"tau": tau, "delta": delta, **r}
    return best


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        before = Path(arg).stat().st_size
        after = write_bank(arg, read_bank(arg))
        print(f"{arg}: {before / 1e6:.2f} MB -> {after / 1e6:.2f} MB")
