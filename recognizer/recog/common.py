"""Shared pieces of the card recognizer pipeline: paths, the print index, the
warp contract and image I/O.

THE RUNTIME CONTRACT (what the browser / iOS embedder must reproduce):

  1. The detector's four corners, in the card's own order TL, TR, BR, BL, are
     warped to an upright 240x334 card (`warp_card`). This is exactly what
     the scan engine does with `warpQuadToCard` (getPerspectiveTransform
     + warpPerspective, INTER_LINEAR, BORDER_REPLICATE), so the embedder takes
     the same image the pHash takes now.
  2. That 240x334 card is resized to the model's input, INPUT_W x INPUT_H, with
     area interpolation (`to_model_input`), RGB, float32 in [0, 1]. The
     ImageNet normalisation is baked INTO the exported graph, so a runtime
     never has to know the mean and std.
  3. The model returns one L2-normalised embedding per card.
  4. The runtime's corner order is geometric, not semantic (an upside-down card
     comes out upside down), so it embeds the card AND its 180-degree rotation
     and keeps the better of the two matches. The bank only holds upright cards.

Landscape art (a Lorcana location) is printed sideways on a portrait card, so
reference art is always turned to portrait with `to_portrait`: a quarter turn
clockwise, the same turn the renderer gives a landscape texture (scene.ts
`loadFaceTex`).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
PKG = HERE.parent                      # this package (recog/'s parent)


def _workspace_root() -> Path:
    """The repo root `data/` hangs off: the nearest ancestor holding bun.lock,
    the same rule as game-catalogs' paths.ts. Found, not counted, so the
    package can sit at any depth."""
    for d in PKG.parents:
        if (d / "bun.lock").exists():
            return d
    return PKG.parent.parent


REPO = _workspace_root()

# The warp target the scanner already uses (scan-core opencv-card-processing.ts:
# TARGET_WIDTH 240, aspect 120/167).
WARP_W, WARP_H = 240, 334
# Model input. 160/224 = 0.714, the card's own 63/88 = 0.716.
INPUT_W, INPUT_H = 160, 224

GAMES = ("lorcana", "riftbound", "pokemon", "mtg", "onepiece", "swu", "fab", "yugioh", "cyberpunk")

# Mirrors card-recognition's src/paths.ts. Kept in step by hand: it is a few
# lines, and a Python import of a TypeScript module is not on offer.


def external_drive_roots(purpose: str) -> list[str]:
    """game-catalogs' `externalDriveRoots`: the machine-local drives listed under
    `purpose` in that package's external-drives.json, a local setting that a
    fresh checkout does not have (then: no external drive, everything in data/)."""
    for pkg in (REPO / "packages" / "game-catalogs", REPO / "cards"):
        try:
            roots = json.loads((pkg / "external-drives.json").read_text()).get(purpose)
        except (OSError, ValueError, AttributeError):
            continue
        return [r for r in roots if isinstance(r, str)] if isinstance(roots, list) else []
    return []


def data_root() -> Path:
    return Path(os.environ.get("GAME_CATALOG_DATA_DIR") or REPO / "data")


def image_root() -> Path:
    if os.environ.get("RECOGNITION_IMAGE_DIR"):
        return Path(os.environ["RECOGNITION_IMAGE_DIR"]).resolve()
    for candidate in external_drive_roots("recognitionImages"):
        if Path(candidate).parent.exists():
            return Path(candidate)
    return data_root() / "recognition-images"


def print_index_path(game: str) -> Path:
    return data_root() / game / "recognition" / "prints.json"


def sanitize_print_id(print_id: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", print_id)


def print_image_path(game: str, print_ref: dict) -> Path:
    """resolvePrintImagePath in paths.ts: localPath wins, else the download path."""
    if print_ref.get("localPath"):
        return Path(print_ref["localPath"]).resolve()
    return image_root() / game / f"{sanitize_print_id(print_ref['printId'])}.webp"


def card_backs(game: str) -> list[Path]:
    """The game's own card-back images, for the negatives: Lorcana's ships in the
    repo; any game can add more as <RECOG_CARD_BACKS>/<game>/*.{jpg,png,webp}.
    Sleeved backs are generated (augment.sleeve_back), so none are required."""
    found: list[Path] = []
    if game == "lorcana":
        p = Path(os.environ.get("LORCANA_IMAGE_DIR") or REPO / "public" / "lorcana" / "images") / "card-back.jpg"
        if p.exists():
            found.append(p)
    extra = os.environ.get("RECOG_CARD_BACKS")
    if extra and (Path(extra) / game).is_dir():
        found += sorted(q for q in (Path(extra) / game).iterdir() if q.suffix.lower() in (".jpg", ".png", ".webp"))
    return found


def work_root() -> Path:
    """Everything the recognizer generates (gitignored): indexes, runs, banks."""
    return Path(os.environ.get("RECOG_WORK_DIR") or HERE / "work")


# ---------------------------------------------------------------------------
# images


def read_rgb(path: str | Path) -> np.ndarray:
    """Any format OpenCV reads (webp/jpg/png), as RGB uint8. Raises if unreadable."""
    data = np.fromfile(str(path), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"unreadable image: {path}")
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def write_rgb(path: str | Path, img: np.ndarray, quality: int = 92) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    ext = path.suffix.lower()
    params = ([cv2.IMWRITE_JPEG_QUALITY, quality] if ext in (".jpg", ".jpeg")
              else [cv2.IMWRITE_WEBP_QUALITY, 101] if ext == ".webp" else [])   # 101 = lossless
    ok, buf = cv2.imencode(ext, cv2.cvtColor(img, cv2.COLOR_RGB2BGR), params)
    if not ok:
        raise ValueError(f"could not encode {path}")
    buf.tofile(str(path))


def to_portrait(img: np.ndarray) -> np.ndarray:
    """Landscape art turned a quarter turn clockwise; portrait art unchanged."""
    h, w = img.shape[:2]
    return cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE) if w > h else img


def reference_card(img: np.ndarray) -> np.ndarray:
    """Reference art as the runtime would see a perfect warp of it: 240x334, upright."""
    if img.shape[:2] == (WARP_H, WARP_W):           # already one (read_reference's cache)
        return img
    return cv2.resize(to_portrait(img), (WARP_W, WARP_H), interpolation=cv2.INTER_AREA)


def art_cache_dir(game: str) -> Path:
    return work_root() / game / "artcache"


def _art_cache_file(game: str, path: str | Path) -> Path:
    return art_cache_dir(game) / (hashlib.sha1(str(path).encode()).hexdigest()[:20] + ".npy")


def read_reference(game: str, path: str | Path) -> np.ndarray:
    """`reference_card(read_rgb(path))`, from a per-game cache of raw arrays.

    Training decodes every print's art thousands of times, and a full-size
    decode plus the resize cost ~40% of the data loader's CPU (a 2048 px card
    back alone took 25 ms). The cache holds the 240x334 result as .npy (240 KB,
    0.05 ms to load); `build_art_cache` fills it up front, and a miss falls
    back to the decode. Keyed by the source path, so new art is a new entry.
    """
    f = _art_cache_file(game, path)
    try:
        return np.load(f)
    except (FileNotFoundError, ValueError, OSError):
        return reference_card(read_rgb(path))


def _cache_one(job: tuple[str, str]) -> int:
    game, path = job
    f = _art_cache_file(game, path)
    if f.exists():
        return 0
    try:
        img = reference_card(read_rgb(path))
    except ValueError:
        return 0
    tmp = f.with_suffix(f".{os.getpid()}.tmp")
    with open(tmp, "wb") as fh:
        np.save(fh, np.ascontiguousarray(img))
    os.replace(tmp, f)                  # atomic: a reader never sees half a file
    return 1


def build_art_cache(game: str, paths: list[str], workers: int = 8) -> int:
    """Fill `read_reference`'s cache for these images; returns how many were new."""
    from multiprocessing import Pool
    art_cache_dir(game).mkdir(parents=True, exist_ok=True)
    jobs = [(game, str(p)) for p in dict.fromkeys(paths)]
    if workers <= 1:
        return sum(map(_cache_one, jobs))
    with Pool(workers) as pool:
        return sum(pool.imap_unordered(_cache_one, jobs, chunksize=64))


def warp_card(img: np.ndarray, corners: np.ndarray) -> np.ndarray:
    """Corners TL, TR, BR, BL (pixels, float) -> the upright 240x334 card."""
    src = np.asarray(corners, dtype=np.float32).reshape(4, 2)
    dst = np.array([[0, 0], [WARP_W, 0], [WARP_W, WARP_H], [0, WARP_H]], dtype=np.float32)
    m = cv2.getPerspectiveTransform(src, dst)
    return cv2.warpPerspective(img, m, (WARP_W, WARP_H), flags=cv2.INTER_LINEAR,
                               borderMode=cv2.BORDER_REPLICATE)


def to_model_input(card: np.ndarray) -> np.ndarray:
    """240x334 upright card (uint8 RGB) -> INPUT_H x INPUT_W x 3 float32 in [0, 1]."""
    if card.shape[:2] != (INPUT_H, INPUT_W):
        card = cv2.resize(card, (INPUT_W, INPUT_H), interpolation=cv2.INTER_AREA)
    return card.astype(np.float32) / 255.0


# ---------------------------------------------------------------------------
# identity groups
#
# Two prints whose art is the same picture must not compete: a Lorcana reprint
# and its original, or two MTG printings Scryfall lists as separate artworks
# but that scan identically. They form one identity GROUP. Training classes are
# groups, a match is right when it lands in the right group, and the accept
# margin is measured against the best match from a DIFFERENT group.


def art_signature(img: np.ndarray) -> np.ndarray:
    """A 256-bit difference hash of the portrait art, for near-duplicate grouping
    only (never shipped, never compared against the scanner's pHash)."""
    g = cv2.cvtColor(reference_card(img), cv2.COLOR_RGB2GRAY)
    small = cv2.resize(g, (17, 16), interpolation=cv2.INTER_AREA).astype(np.int16)
    return (small[:, 1:] > small[:, :-1]).flatten()


@dataclass
class Index:
    """The recognizer's view of a game: prints that have art, and their groups."""
    game: str
    prints: list[dict] = field(default_factory=list)   # printId, cardId, image, group, holdout
    groups: int = 0

    @staticmethod
    def path(game: str) -> Path:
        return work_root() / game / "index.json"

    @classmethod
    def load(cls, game: str) -> "Index":
        p = cls.path(game)
        if not p.exists():
            raise SystemExit(f"no index at {p} -- run: recog/index.py --game {game}")
        d = json.loads(p.read_text())
        return cls(game=d["game"], prints=d["prints"], groups=d["groups"])

    def save(self) -> Path:
        p = self.path(self.game)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps({"game": self.game, "groups": self.groups, "prints": self.prints}))
        return p

    def by_print(self) -> dict[str, dict]:
        return {p["printId"]: p for p in self.prints}


def stable_fraction(key: str, salt: str = "") -> float:
    """A deterministic number in [0, 1) for a key: splits that never move."""
    h = hashlib.sha1(f"{salt}:{key}".encode()).digest()
    return int.from_bytes(h[:8], "big") / 2**64


def pick_device(requested: str = "auto"):
    import torch
    if requested != "auto":
        return torch.device(requested)
    if torch.cuda.is_available():
        return torch.device("cuda")
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")
