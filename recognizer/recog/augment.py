"""2D degradations for the recognizer, all deterministic in a numpy Generator.

Three entry points:

  synth_capture(art, rng)   clean catalog art -> what the scanner's warp of a
                            real card looks like: imperfect corners (so a sliver
                            of table shows), a finger, another card over an
                            edge, a hot spot, a sleeve's sheen, a foil's
                            rainbow, the wrong white balance, a far-away card's
                            low resolution, blur, noise and JPEG. This is the
                            "art stream": it gives EVERY print training views,
                            including prints the 3D renderer never drew.
  finish(card, rng)         the photometric and quality half alone, for crops
                            that already came out of the renderer.
  bank_view(art, seed)      a mild, seeded view for building the reference
                            bank: no occluders, small corner error, light
                            photometrics. The bank row of a card is the mean of
                            its clean view and a few of these.
  synth_negative(rng, ...)  something that is not a card face -- a back, an
                            empty table, a hand -- framed the same way, for the
                            loss that keeps non-cards away from every card.

Every function takes and returns RGB uint8 at the warp size (240x334), so the
result goes through the same `to_model_input` as a real scan.
"""
from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

from common import WARP_H, WARP_W, reference_card, to_portrait, warp_card

SKIN = np.array([
    [236, 188, 160], [224, 172, 140], [198, 142, 110], [166, 112, 84], [120, 80, 58], [86, 58, 42],
], dtype=np.float32)


def _u(rng: np.random.Generator, a: float, b: float) -> float:
    return float(rng.uniform(a, b))


def _chance(rng: np.random.Generator, p: float) -> bool:
    return bool(rng.random() < p)


# ---------------------------------------------------------------------------
# backgrounds and the canvas the card sits on


def _background(rng: np.random.Generator, h: int, w: int) -> np.ndarray:
    kind = rng.integers(0, 4)
    if kind == 0:                                     # flat colour
        bg = np.empty((h, w, 3), np.float32)
        bg[:] = rng.uniform(10, 230, 3)
    elif kind == 1:                                   # gradient
        a, b = rng.uniform(10, 230, 3), rng.uniform(10, 230, 3)
        t = np.linspace(0, 1, h if _chance(rng, 0.5) else w, dtype=np.float32)
        t = t[:, None, None] if t.shape[0] == h else t[None, :, None]
        bg = np.broadcast_to(a * (1 - t) + b * t, (h, w, 3)).copy()
    elif kind == 2:                                   # noisy fabric / wood-ish
        base = rng.uniform(20, 200, 3)
        n = cv2.resize(rng.normal(0, 1, (h // 8 + 1, w // 8 + 1)).astype(np.float32), (w, h))
        bg = base + n[..., None] * _u(rng, 8, 30)
    else:                                             # stripes (playmat print, wood grain)
        base = rng.uniform(20, 200, 3)
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        ang = _u(rng, 0, np.pi)
        s = np.sin((xx * np.cos(ang) + yy * np.sin(ang)) * _u(rng, 0.02, 0.15))
        bg = base + s[..., None] * _u(rng, 5, 35)
    return np.clip(bg, 0, 255)


def _round_corners(card: np.ndarray, bg: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A printed card has 3 mm corners: the background shows in them."""
    h, w = card.shape[:2]
    r = int(round(w * 3 / 63 * _u(rng, 0.8, 1.1)))
    mask = np.full((h, w), 255, np.uint8)
    for cx, cy in ((r, r), (w - r - 1, r), (r, h - r - 1), (w - r - 1, h - r - 1)):
        x0, y0 = (0 if cx == r else w - r), (0 if cy == r else h - r)
        mask[y0:y0 + r, x0:x0 + r] = 0
        cv2.circle(mask, (cx, cy), r, 255, -1)
    m = (mask.astype(np.float32) / 255.0)[..., None]
    return card * m + bg * (1 - m)


# ---------------------------------------------------------------------------
# occluders, drawn on the canvas in card space


def _finger(canvas: np.ndarray, rng: np.random.Generator, box: tuple[int, int, int, int]) -> np.ndarray:
    """A fingertip coming in from one edge of the card: a shaded capsule."""
    x0, y0, x1, y1 = box
    cw, ch = x1 - x0, y1 - y0
    h, w = canvas.shape[:2]
    side = rng.integers(0, 4)
    width = _u(rng, 0.13, 0.22) * cw
    length = _u(rng, 0.18, 0.45) * ch
    if side in (0, 1):                                # from the left / right edge
        sx = x0 if side == 0 else x1
        sy = _u(rng, y0 + 0.1 * ch, y1 - 0.1 * ch)
        d = np.array([1.0 if side == 0 else -1.0, _u(rng, -0.5, 0.5)])
    else:                                             # from the top / bottom edge
        sx = _u(rng, x0 + 0.1 * cw, x1 - 0.1 * cw)
        sy = y0 if side == 2 else y1
        d = np.array([_u(rng, -0.5, 0.5), 1.0 if side == 2 else -1.0])
    d /= np.linalg.norm(d)
    start = np.array([sx, sy]) - d * length * 0.8     # the finger enters from outside
    end = np.array([sx, sy]) + d * length
    mask = np.zeros((h, w), np.uint8)
    cv2.line(mask, tuple(int(v) for v in start), tuple(int(v) for v in end), 255, int(width))
    cv2.circle(mask, tuple(int(v) for v in end), int(width / 2), 255, -1)
    soft = cv2.GaussianBlur(mask, (0, 0), max(0.6, width * 0.04)).astype(np.float32) / 255.0
    core = cv2.GaussianBlur(mask, (0, 0), width * 0.3).astype(np.float32) / 255.0
    skin = SKIN[rng.integers(0, len(SKIN))] * _u(rng, 0.8, 1.15)
    shade = (0.55 + 0.45 * core)[..., None]           # rounded: darker at the sides
    finger = np.clip(skin * shade, 0, 255)
    return canvas * (1 - soft[..., None]) + finger * soft[..., None]


def _other_card(canvas: np.ndarray, rng: np.random.Generator, box: tuple[int, int, int, int],
                other: np.ndarray | None) -> np.ndarray:
    """Another card lying over an edge or a corner, with its shadow."""
    x0, y0, x1, y1 = box
    cw, ch = x1 - x0, y1 - y0
    h, w = canvas.shape[:2]
    if other is None:                                 # a sleeved back
        face = np.empty((ch, cw, 3), np.float32)
        face[:] = rng.uniform(10, 200, 3)
    else:
        face = cv2.resize(other, (cw, ch), interpolation=cv2.INTER_AREA).astype(np.float32)
    ang = _u(rng, 0, 2 * np.pi)
    cover = _u(rng, 0.62, 0.92)                       # how far the other card sits from the centre
    cx = (x0 + x1) / 2 + np.cos(ang) * cw * cover
    cy = (y0 + y1) / 2 + np.sin(ang) * ch * cover
    rot = cv2.getRotationMatrix2D((cw / 2, ch / 2), _u(rng, -40, 40), 1.0)
    rot[:, 2] += [cx - cw / 2, cy - ch / 2]
    warped = cv2.warpAffine(face, rot, (w, h))
    m = cv2.warpAffine(np.ones((ch, cw), np.float32), rot, (w, h))
    shadow = cv2.GaussianBlur(cv2.warpAffine(np.ones((ch, cw), np.float32), rot, (w, h)), (0, 0), cw * 0.04)
    shadow = np.roll(shadow, (int(ch * 0.02), int(cw * 0.02)), (0, 1))
    canvas = canvas * (1 - 0.45 * shadow[..., None])
    return canvas * (1 - m[..., None]) + warped * m[..., None]


def _blob(canvas: np.ndarray, rng: np.random.Generator, box: tuple[int, int, int, int]) -> np.ndarray:
    """A die, a token, a pen cap: a small opaque shape somewhere on the card."""
    x0, y0, x1, y1 = box
    cw = x1 - x0
    mask = np.zeros(canvas.shape[:2], np.uint8)
    c = (int(_u(rng, x0, x1)), int(_u(rng, y0, y1)))
    ax = (int(cw * _u(rng, 0.06, 0.18)), int(cw * _u(rng, 0.06, 0.18)))
    cv2.ellipse(mask, c, ax, _u(rng, 0, 180), 0, 360, 255, -1)
    m = cv2.GaussianBlur(mask, (0, 0), 1.0).astype(np.float32)[..., None] / 255.0
    col = rng.uniform(0, 255, 3)
    return canvas * (1 - m) + col * m


# ---------------------------------------------------------------------------
# light on the card's surface (applied in card space, before the warp)


def _glare(card: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A specular hot spot or a streak: the lamp mirrored in a sleeve."""
    h, w = card.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    cx, cy = _u(rng, 0, w), _u(rng, 0, h)
    sx = _u(rng, 0.05, 0.35) * w
    sy = sx * (_u(rng, 2.5, 6) if _chance(rng, 0.35) else _u(rng, 0.7, 1.4))   # streak or spot
    a = _u(rng, 0, np.pi)
    dx, dy = xx - cx, yy - cy
    u = dx * np.cos(a) + dy * np.sin(a)
    v = -dx * np.sin(a) + dy * np.cos(a)
    g = np.exp(-(u ** 2 / (2 * sx ** 2) + v ** 2 / (2 * sy ** 2)))
    peak = _u(rng, 0.35, 1.0)
    tint = np.array([1.0, 1.0, 1.0]) * 255 - rng.uniform(0, 25, 3)
    return card + (tint - card) * (g * peak)[..., None]


def _sleeve(card: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A sleeve: a faint milky film, a broad sheen, a touch less saturation."""
    h, w = card.shape[:2]
    film = _u(rng, 0.03, 0.12)
    card = card * (1 - film) + 235 * film
    t = np.linspace(-1, 1, h, dtype=np.float32)[:, None] * _u(rng, -1, 1) + \
        np.linspace(-1, 1, w, dtype=np.float32)[None, :] * _u(rng, -1, 1)
    sheen = np.clip(t, 0, 1) * _u(rng, 0.0, 0.18)
    card = card + (255 - card) * sheen[..., None]
    gray = card.mean(axis=2, keepdims=True)
    return gray + (card - gray) * _u(rng, 0.8, 1.0)


def _foil(card: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A holo foil: rainbow bands sliding across the face, strongest in blotches."""
    h, w = card.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    ang = _u(rng, 0, np.pi)
    phase = (xx * np.cos(ang) + yy * np.sin(ang)) * _u(rng, 0.01, 0.04) + _u(rng, 0, 6)
    hue = ((phase % (2 * np.pi)) / (2 * np.pi) * 180).astype(np.uint8)
    hsv = np.stack([hue, np.full_like(hue, 200), np.full_like(hue, 255)], -1)
    rainbow = cv2.cvtColor(hsv, cv2.COLOR_HSV2RGB).astype(np.float32)
    blot = cv2.resize(rng.random((6, 4)).astype(np.float32), (w, h), interpolation=cv2.INTER_CUBIC)
    alpha = np.clip(blot, 0, 1) * _u(rng, 0.10, 0.35)
    return card * (1 - alpha[..., None]) + rainbow * alpha[..., None]


# ---------------------------------------------------------------------------
# the camera: colour, resolution, blur, noise, compression (applied to the warp)


def finish(card: np.ndarray, rng: np.random.Generator, strength: float = 1.0) -> np.ndarray:
    """Photometric + quality degradations of an upright 240x334 card (uint8 -> uint8)."""
    x = card.astype(np.float32)
    s = strength
    if _chance(rng, 0.8):                             # white balance + exposure
        x = x * rng.uniform(1 - 0.18 * s, 1 + 0.18 * s, 3) * _u(rng, 1 - 0.35 * s, 1 + 0.25 * s)
    if _chance(rng, 0.6):                             # contrast / saturation
        m = x.mean()
        x = m + (x - m) * _u(rng, 1 - 0.35 * s, 1 + 0.25 * s)
        g = x.mean(axis=2, keepdims=True)
        x = g + (x - g) * _u(rng, 1 - 0.45 * s, 1 + 0.2 * s)
    if _chance(rng, 0.5):                             # gamma
        x = 255 * (np.clip(x, 0, 255) / 255) ** _u(rng, 1 - 0.35 * s, 1 + 0.6 * s)
    if _chance(rng, 0.3 * s):                         # vignette
        h, w = x.shape[:2]
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        d = ((xx / w - 0.5) ** 2 + (yy / h - 0.5) ** 2) ** 0.5
        x = x * (1 - _u(rng, 0.1, 0.45) * d / 0.707)[..., None]
    x = np.clip(x, 0, 255).astype(np.uint8)
    if _chance(rng, min(0.85, 0.65 * s)):             # a far-away card: few real pixels
        cw = int(np.exp(_u(rng, np.log(24), np.log(200))))   # log-uniform: as many tiny as mid-size
        chh = max(8, int(cw * WARP_H / WARP_W))
        x = cv2.resize(x, (cw, chh), interpolation=cv2.INTER_AREA)
        x = cv2.resize(x, (WARP_W, WARP_H), interpolation=cv2.INTER_LINEAR)
    r = rng.random()
    if r < 0.35 * s:                                  # defocus
        x = cv2.GaussianBlur(x, (0, 0), _u(rng, 0.3, 1.0 + 1.6 * s))
    elif r < 0.5 * s:                                 # motion blur
        k = int(_u(rng, 3, 3 + 8 * s)) | 1
        ker = np.zeros((k, k), np.float32)
        ker[k // 2, :] = 1.0 / k
        ker = cv2.warpAffine(ker, cv2.getRotationMatrix2D((k / 2 - 0.5, k / 2 - 0.5), _u(rng, 0, 180), 1.0), (k, k))
        x = cv2.filter2D(x, -1, ker / max(ker.sum(), 1e-6))
    if _chance(rng, 0.5 * s):                         # sensor noise
        n = rng.normal(0, _u(rng, 2, 4 + 10 * s), x.shape).astype(np.float32)
        x = np.clip(x.astype(np.float32) + n, 0, 255).astype(np.uint8)
    if _chance(rng, 0.8):                             # JPEG
        q = int(_u(rng, max(20, 95 - 65 * s), 95))   # stream video sits around 30-60
        ok, buf = cv2.imencode(".jpg", x, [cv2.IMWRITE_JPEG_QUALITY, q])
        if ok:
            x = cv2.imdecode(buf, cv2.IMREAD_UNCHANGED)
    return x


# ---------------------------------------------------------------------------


def _jitter_corners(corners: np.ndarray, rng: np.random.Generator, scale: float, sigma: float) -> np.ndarray:
    """Detector error: every corner moves, and now and then one moves a lot."""
    j = rng.normal(0, sigma * scale, corners.shape)
    if _chance(rng, 0.1):
        j[rng.integers(0, 4)] += rng.normal(0, 2.5 * sigma * scale, 2)
    return corners + j


def _loosen(corners: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A detection that is the wrong size or off-centre as a whole, not corner by
    corner: scaled 0.85-1.2, aspect 0.92-1.08, shifted up to 8% of the card --
    the box crop's jitter (0.8-1.25, 0.9-1.1, 15%, `_box_jitter`), reined in for
    a detector that finds corners, not a box."""
    c = corners.mean(axis=0)
    w = float(np.linalg.norm(corners[1] - corners[0]))
    h = float(np.linalg.norm(corners[3] - corners[0]))
    k, a = _u(rng, 0.85, 1.2), np.sqrt(_u(rng, 0.92, 1.08))
    out = c + (corners - c) * np.array([k * a, k / a], np.float32)
    return out + np.array([_u(rng, -0.08, 0.08) * w, _u(rng, -0.08, 0.08) * h], np.float32)


def _cutout(canvas: np.ndarray, rng: np.random.Generator, box: tuple[int, int, int, int]) -> np.ndarray:
    """Something flat and featureless over part of the card (a cutout):
    a dark or light rectangle of 3-20% of the card."""
    x0, y0, x1, y1 = box
    cw, ch = x1 - x0, y1 - y0
    area = _u(rng, 0.03, 0.2) * cw * ch
    w = int(np.clip(np.sqrt(area * _u(rng, 0.4, 2.5)), 6, cw))
    h = int(np.clip(area / max(w, 1), 6, ch))
    x, y = int(_u(rng, x0 - w / 3, x1 - 2 * w / 3)), int(_u(rng, y0 - h / 3, y1 - 2 * h / 3))
    out = canvas.copy()
    out[max(0, y):y + h, max(0, x):x + w] = rng.uniform(200, 250) if _chance(rng, 0.25) else rng.uniform(0, 45, 3)
    return out


def _neighbours(canvas: np.ndarray, rng: np.random.Generator, box: tuple[int, int, int, int],
                arts: list[np.ndarray]) -> np.ndarray:
    """Cards lying next to this one on a table: they show at the crop's edges
    once the framing is loose, as in a stream's board."""
    x0, y0, x1, y1 = box
    cw, ch = x1 - x0, y1 - y0
    out = canvas.copy()
    H, W = out.shape[:2]
    for art in arts:
        face = cv2.resize(to_portrait(art), (cw, ch), interpolation=cv2.INTER_AREA).astype(np.float32)
        gap = _u(rng, 0.02, 0.12)
        side = rng.integers(0, 4)
        dx = {0: -(1 + gap) * cw, 1: (1 + gap) * cw}.get(side, _u(rng, -0.2, 0.2) * cw)
        dy = {2: -(1 + gap) * ch, 3: (1 + gap) * ch}.get(side, _u(rng, -0.2, 0.2) * ch)
        nx, ny = int(x0 + dx), int(y0 + dy)
        sx0, sy0, sx1, sy1 = max(0, nx), max(0, ny), min(W, nx + cw), min(H, ny + ch)
        if sx1 > sx0 and sy1 > sy0:
            out[sy0:sy1, sx0:sx1] = face[sy0 - ny:sy1 - ny, sx0 - nx:sx1 - nx]
    return out


# ---------------------------------------------------------------------------
# the crop geometry the runtime will use (train.py --corner-jitter / --box-crop)


@dataclass(frozen=True)
class Geometry:
    """How a view is cut from its frame. The default (None everywhere) is the
    original quad warp with `_jitter_corners` and `_loosen`.

    box_prob       share of views cut as an axis-aligned BOX crop instead of a
                   quad warp (`box_view`): the runtime's box path, which squashes
                   the box to the portrait input and tries the quarter turns
    heavy_corners  quad warps get a real detector's measured corner error
                   (`heavy_corner_jitter`) instead of the Gaussian one and the
                   loosened box
    """
    box_prob: float = 0.0
    heavy_corners: bool = False


# A trained corner detector's error on real frames (the PCFT2_* names are that
# detector run's): GT vs detector corner, in the card's own frame (x along the top edge, y down
# the side), in units of the card diagonal. Max corner error per face: median
# 0.065, 71st percentile 0.096 (29 % of faces off by more than 0.1), 90th 0.19,
# 99th 0.44, and a bad face is bad at several corners at once. A scale mixture
# reproduces it (max-error quantiles 0.074 / 0.116 / 0.206 / 0.48): per face
# s ~ LogNormal(0, 0.75); per corner N(0, sigma) plus a shift shared by the four
# corners N(0, 0.7 sigma), both times s; sigma = (0.030, 0.036).
PCFT2_SIGMA = (0.030, 0.036)
PCFT2_SHIFT = 0.7
PCFT2_FACE_LOGSD = 0.75
PCFT2_MAX = 0.5


def heavy_corner_jitter(corners: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Corners TL, TR, BR, BL moved by the measured detector error (see PCFT2_*)."""
    c = np.asarray(corners, np.float32)
    u = c[1] - c[0]
    v = c[3] - c[0]
    u = u / (np.linalg.norm(u) or 1.0)
    v = v / (np.linalg.norm(v) or 1.0)
    diag = float(np.linalg.norm(c[2] - c[0]))
    sig = np.array(PCFT2_SIGMA, np.float32)
    s = float(np.exp(rng.normal(0.0, PCFT2_FACE_LOGSD)))
    e = (rng.normal(0, 1, (4, 2)) * sig + rng.normal(0, 1, (1, 2)) * sig * PCFT2_SHIFT) * s
    e = np.clip(e, -PCFT2_MAX, PCFT2_MAX)
    return (c + (e[:, :1] * u + e[:, 1:] * v) * diag).astype(np.float32)


def _box_jitter(x0: float, y0: float, x1: float, y1: float, rng: np.random.Generator) -> tuple[float, float, float, float]:
    """The box crop's jitter: scale 0.8-1.25, aspect 0.9-1.1, shift up to 15 %."""
    w, h = x1 - x0, y1 - y0
    k, a = _u(rng, 0.8, 1.25), np.sqrt(_u(rng, 0.9, 1.1))
    cx = (x0 + x1) / 2 + _u(rng, -0.15, 0.15) * w
    cy = (y0 + y1) / 2 + _u(rng, -0.15, 0.15) * h
    w, h = w * k * a, h * k / a
    return cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2


def box_view(img: np.ndarray, corners: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """The runtime's box path for a card whose corners (TL, TR, BR, BL) are known:
    the corners' axis-aligned box, jittered, turned by the quarter turn that puts
    the card upright (what the quarter-turn retry finds), squashed to 240x334.
    No perspective correction: a tilted card stays tilted, a foreshortened one
    stays short and is stretched to the portrait shape."""
    c = np.asarray(corners, np.float32)
    x0, y0, x1, y1 = _box_jitter(float(c[:, 0].min()), float(c[:, 1].min()),
                                 float(c[:, 0].max()), float(c[:, 1].max()), rng)
    box = np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], np.float32)
    k = min(range(4), key=lambda t: float(np.linalg.norm(np.roll(box, -t, axis=0) - c, axis=1).sum()))
    src = np.roll(box, -k, axis=0)
    dst = np.array([[0, 0], [WARP_W, 0], [WARP_W, WARP_H], [0, WARP_H]], np.float32)
    m = cv2.getAffineTransform(src[[0, 1, 3]], dst[[0, 1, 3]])
    return cv2.warpAffine(img, m, (WARP_W, WARP_H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def _tilted_box_view(canvas: np.ndarray, corners: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """`box_view` of a flat card seen the way a camera sees a table: a small turn
    in the image plane, and often foreshortened (shorter than it is wide, the far
    edge narrower), so the box is wide while the card is upright."""
    c = np.asarray(corners, np.float32)
    ctr = c.mean(axis=0)
    p = c - ctr
    if _chance(rng, 0.45):                            # the camera looks down at a slant
        p[:, 1] *= _u(rng, 0.45, 0.9)
        top = _u(rng, 0.0, 0.15)
        p[:2, 0] *= 1 - top                           # the far (top) edge is narrower
    if _chance(rng, 0.5):
        a = np.deg2rad(_u(rng, -20, 20))
        p = p @ np.array([[np.cos(a), np.sin(a)], [-np.sin(a), np.cos(a)]], np.float32)
    q = (p + ctr).astype(np.float32)
    h = cv2.getPerspectiveTransform(c, q)
    H, W = canvas.shape[:2]
    seen = cv2.warpPerspective(canvas, h, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return box_view(seen, q, rng)


def synth_capture(art: np.ndarray, rng: np.random.Generator, other: np.ndarray | None = None,
                  strength: float = 1.0, raw: bool = False, geometry: Geometry | None = None) -> np.ndarray:
    """Clean art (any size, any orientation) -> a degraded upright 240x334 'scan'.

    `other` is another card's art: the overlapping card, and the neighbours a
    loose framing shows (None draws plain sleeved backs). `strength` (about
    0.3-1.2) scales every degradation. `raw` stops before `finish`, for a
    caller that runs it on the GPU (gpu_augment.py) with the same strength.
    """
    s = strength
    card = reference_card(art).astype(np.float32)
    # surface effects, in card space
    if _chance(rng, 0.35 * s):
        card = _sleeve(card, rng)
    if _chance(rng, 0.12 * s):
        card = _foil(card, rng)
    if _chance(rng, 0.45 * s):
        card = _glare(card, rng)
    # place it on a canvas with a margin, so a wrong corner shows the table
    m = int(WARP_W * 0.35)
    H, W = WARP_H + 2 * m, WARP_W + 2 * m
    canvas = _background(rng, H, W)
    box = (m, m, m + WARP_W, m + WARP_H)
    if _chance(rng, 0.35 * s):                        # cards beside it on the table
        n = 1 + int(_chance(rng, 0.4))
        canvas = _neighbours(canvas, rng, box, [other if other is not None and _chance(rng, 0.7)
                                                else np.full((88, 63, 3), rng.uniform(10, 200, 3), np.uint8)
                                                for _ in range(n)])
    canvas[m:m + WARP_H, m:m + WARP_W] = _round_corners(card, canvas[m:m + WARP_H, m:m + WARP_W], rng)
    # occluders: one big one, and sometimes a second, smaller kind on top
    r = rng.random()
    if r < 0.3 * s:
        canvas = _finger(canvas, rng, box)
    elif r < 0.6 * s:
        canvas = _other_card(canvas, rng, box, other if _chance(rng, 0.7) else None)
    if _chance(rng, 0.2 * s):
        canvas = _cutout(canvas, rng, box)
    if _chance(rng, 0.12 * s):
        canvas = _blob(canvas, rng, box)
    canvas = np.clip(canvas, 0, 255).astype(np.uint8)
    # the detector's corners, with its error: per corner, and the box as a whole
    corners = np.array([[m, m], [m + WARP_W, m], [m + WARP_W, m + WARP_H], [m, m + WARP_H]], np.float32)
    if geometry is not None and geometry.box_prob > 0 and _chance(rng, geometry.box_prob):
        warped = _tilted_box_view(canvas, corners, rng)
    elif geometry is not None and geometry.heavy_corners:
        warped = warp_card(canvas, heavy_corner_jitter(corners, rng))
    else:
        if _chance(rng, 0.5 * s):
            corners = _loosen(corners, rng)
        sigma = _u(rng, 0.0, 0.045) * s
        warped = warp_card(canvas, _jitter_corners(corners, rng, WARP_H, sigma))
    return warped if raw else finish(warped, rng, s)


def render_view(crop: np.ndarray, corners: np.ndarray, rng: np.random.Generator,
                jitter: float = 0.035, strength: float = 0.6, raw: bool = False,
                geometry: Geometry | None = None) -> np.ndarray:
    """A rendered crop + its true corners -> a jittered upright warp, finished.

    The crop's 25% margin holds what the renderer put beside the card, so a
    loosened box shows real table and real neighbours. With `geometry`, a share
    of views is the runtime's box crop instead (the render already has its
    perspective), and the quad warps can take the measured detector corner error.
    """
    c = np.asarray(corners, np.float32)
    if geometry is not None and geometry.box_prob > 0 and _chance(rng, geometry.box_prob):
        warped = box_view(crop, c, rng)
        return warped if raw else finish(warped, rng, strength)
    if geometry is not None and geometry.heavy_corners:
        warped = warp_card(crop, heavy_corner_jitter(c, rng))
        return warped if raw else finish(warped, rng, strength)
    if _chance(rng, 0.3):
        c = _loosen(c, rng)
    diag = float(np.linalg.norm(c[2] - c[0]))
    warped = warp_card(crop, _jitter_corners(c, rng, diag, _u(rng, 0.0, jitter)))
    return warped if raw else finish(warped, rng, strength)


def bank_view(art: np.ndarray, seed: int) -> np.ndarray:
    """A mild, reproducible view of the clean art for the reference bank."""
    rng = np.random.default_rng(seed)
    card = reference_card(art)
    m = int(WARP_W * 0.1)
    canvas = cv2.copyMakeBorder(card, m, m, m, m, cv2.BORDER_REPLICATE)
    corners = np.array([[m, m], [m + WARP_W, m], [m + WARP_W, m + WARP_H], [m, m + WARP_H]], np.float32)
    warped = warp_card(canvas, _jitter_corners(corners, rng, WARP_H, 0.01))
    return finish(warped, rng, 0.35)


# ---------------------------------------------------------------------------
# negatives: what a scanner frames that is not a card face


def sleeve_back(rng: np.random.Generator) -> np.ndarray:
    """A card back nobody publishes art for: a sleeve's coloured panel, sometimes
    with a border and a printed motif. Most backs a scanner meets are sleeved."""
    h, w = 352, 252
    img = np.empty((h, w, 3), np.float32)
    img[:] = rng.uniform(5, 220, 3)
    t = np.linspace(-1, 1, h, dtype=np.float32)[:, None, None]
    img *= 1 - 0.25 * t * _u(rng, -1, 1)
    if _chance(rng, 0.6):                              # a printed border
        b = int(w * _u(rng, 0.03, 0.1))
        inner = img[b:h - b, b:w - b].copy()
        img[:] = rng.uniform(5, 240, 3)
        img[b:h - b, b:w - b] = inner
    if _chance(rng, 0.6):                              # a motif in the middle
        motif = np.zeros((h, w), np.uint8)
        c = (w // 2 + int(_u(rng, -10, 10)), h // 2 + int(_u(rng, -10, 10)))
        if _chance(rng, 0.5):
            cv2.circle(motif, c, int(w * _u(rng, 0.15, 0.4)), 255, -1 if _chance(rng, 0.5) else int(_u(rng, 3, 10)))
        else:
            r = int(w * _u(rng, 0.15, 0.35))
            pts = np.array([[c[0], c[1] - r], [c[0] + r, c[1]], [c[0], c[1] + r], [c[0] - r, c[1]]], np.int32)
            cv2.fillPoly(motif, [pts], 255)
        m = (cv2.GaussianBlur(motif, (0, 0), 1.0).astype(np.float32) / 255)[..., None]
        img = img * (1 - m) + rng.uniform(0, 255, 3) * m
    return np.clip(img, 0, 255).astype(np.uint8)


def synth_negative(rng: np.random.Generator, backs: list[np.ndarray], strength: float = 1.0,
                   raw: bool = False, geometry: Geometry | None = None) -> tuple[np.ndarray, bool]:
    """An upright 240x334 'scan' of something that is not a card face, and
    whether it is a card back (the loss holds backs further from every card).

    Half are card backs -- the game's own (`backs`) or a sleeve -- through the
    same capture chain as a face; the rest are an empty stretch of table, a
    playmat, a hand or a die where the detector put a card-shaped box.
    """
    if _chance(rng, 0.5):
        back = backs[int(rng.integers(0, len(backs)))] if backs and _chance(rng, 0.6) else sleeve_back(rng)
        return synth_capture(back, rng, None, strength, raw, geometry), True
    m = int(WARP_W * 0.35)
    H, W = WARP_H + 2 * m, WARP_W + 2 * m
    canvas = _background(rng, H, W)
    box = (m, m, m + WARP_W, m + WARP_H)
    for _ in range(int(rng.integers(0, 3))):
        k = rng.random()
        canvas = (_finger(canvas, rng, box) if k < 0.45 else _blob(canvas, rng, box) if k < 0.8
                  else _cutout(canvas, rng, box))
    canvas = np.clip(canvas, 0, 255).astype(np.uint8)
    corners = _loosen(np.array([[m, m], [m + WARP_W, m], [m + WARP_W, m + WARP_H], [m, m + WARP_H]], np.float32), rng)
    warped = warp_card(canvas, _jitter_corners(corners, rng, WARP_H, 0.03))
    return (warped if raw else finish(warped, rng, strength)), False
