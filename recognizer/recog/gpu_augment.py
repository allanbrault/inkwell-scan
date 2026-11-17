"""`augment.finish` for a whole batch on the GPU.

Training is CPU-bound: ten loader workers run the degradations while the GPU
waits. The camera half of the chain (`finish`: white balance, contrast,
gamma, vignette, a far-away card's few pixels, blur, noise, JPEG) is the same
for every view and vectorises cleanly, so with `--gpu-aug` the workers stop
at the raw 240x334 warp and `finish_batch` runs it here.

It mirrors `finish` draw for draw: the same probabilities and ranges, from a
numpy Generator seeded by the step (so a resumed run sees the same stream).
The parameters and the blur kernels are drawn on the CPU, in the main process,
with the same OpenCV calls `finish` makes; the pixels are done in torch.

Two pieces are rebuilt rather than called, because one library call per row
(or per JPEG quality) is what made a first version take 300 ms a batch:

  resizes  OpenCV's INTER_AREA and INTER_LINEAR are separable linear maps, so
           their weights are read off by resizing an identity matrix with
           OpenCV itself, and a resize is two matrix products. The far-away
           card's down-and-up is one precomputed map per width.
  JPEG     baseline JPEG as libjpeg does it at a given quality: YCbCr, 4:2:0
           chroma, 8x8 DCT, the standard tables scaled by the IJG formula,
           rounding. Every row at its own quality in one pass.

Differences from the CPU path, all below what the model can tell apart: no
rounding to uint8 between the photometric steps or inside the far-away
resize, and JPEG's chroma upsampling is bilinear where libjpeg's is its
"fancy" triangle filter.
"""
from __future__ import annotations

import cv2
import numpy as np
import torch
import torch.nn.functional as F

from common import INPUT_H, INPUT_W, WARP_H, WARP_W

KSIZE = 21                      # blur kernels are padded to this (defocus sigma <= 2.9 -> 19)
SMALL_MIN, SMALL_MAX = 24, 200  # the far-away card's width in real pixels
_CACHE: dict = {}


def _resize_matrix(n: int, m: int, interp: int) -> np.ndarray:
    """[m, n]: OpenCV's 1-D resize of n samples to m, as a matrix."""
    return cv2.resize(np.eye(n, dtype=np.float32), (n, m), interpolation=interp)


def area_resize(x: torch.Tensor, h: int = INPUT_H, w: int = INPUT_W) -> torch.Tensor:
    """OpenCV's INTER_AREA as two matrix products ([B, C, H, W] float).

    torch's mode="area" is adaptive average pooling, which for 334 -> 224 is
    not OpenCV's weighting (2.4 levels apart on average, 60 at worst), and the
    clean anchor has to be the image the bank sees.
    """
    H, W = x.shape[-2:]
    key = ("area", H, W, h, w, x.device)
    if key not in _CACHE:
        _CACHE[key] = (torch.as_tensor(_resize_matrix(H, h, cv2.INTER_AREA), device=x.device),
                       torch.as_tensor(_resize_matrix(W, w, cv2.INTER_AREA).T.copy(), device=x.device))
    my, mx = _CACHE[key]
    return my @ x @ mx


def _small_maps(dev: torch.device) -> tuple[torch.Tensor, torch.Tensor]:
    """For every width SMALL_MIN..SMALL_MAX: the [H, H] and [W, W] maps of
    `finish`'s down (INTER_AREA) and back up (INTER_LINEAR)."""
    key = ("small", dev)
    if key not in _CACHE:
        ys, xs = [], []
        for cw in range(SMALL_MIN, SMALL_MAX + 1):
            chh = max(8, int(cw * WARP_H / WARP_W))
            ys.append(_resize_matrix(chh, WARP_H, cv2.INTER_LINEAR) @ _resize_matrix(WARP_H, chh, cv2.INTER_AREA))
            xs.append((_resize_matrix(cw, WARP_W, cv2.INTER_LINEAR) @ _resize_matrix(WARP_W, cw, cv2.INTER_AREA)).T)
        _CACHE[key] = (torch.as_tensor(np.stack(ys), device=dev), torch.as_tensor(np.stack(xs), device=dev))
    return _CACHE[key]


# ---------------------------------------------------------------------------
# JPEG


_LUMA = np.array([
    [16, 11, 10, 16, 24, 40, 51, 61], [12, 12, 14, 19, 26, 58, 60, 55],
    [14, 13, 16, 24, 40, 57, 69, 56], [14, 17, 22, 29, 51, 87, 80, 62],
    [18, 22, 37, 56, 68, 109, 103, 77], [24, 35, 55, 64, 81, 104, 113, 92],
    [49, 64, 78, 87, 103, 121, 120, 101], [72, 92, 95, 98, 112, 100, 103, 99]], np.float32)
_CHROMA = np.full((8, 8), 99, np.float32)
_CHROMA[:4, :4] = [[17, 18, 24, 47], [18, 21, 26, 66], [24, 26, 56, 99], [47, 66, 99, 99]]


def _tables(quality: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """libjpeg's jpeg_set_quality: the standard tables scaled, per row."""
    q = np.clip(quality, 1, 100).astype(np.float32)
    scale = np.where(q < 50, 5000 / q, 200 - 2 * q)[:, None, None]
    t = lambda base: np.clip(np.floor((base * scale + 50) / 100), 1, 255)
    return t(_LUMA), t(_CHROMA)


def _dct_matrix(dev: torch.device) -> torch.Tensor:
    """[64, 64]: the 2-D 8x8 DCT of a row-major block, as one matrix (D kron D)."""
    key = ("dct", dev)
    if key not in _CACHE:
        k = np.arange(8)
        d = np.cos((2 * k[None, :] + 1) * k[:, None] * np.pi / 16) * np.sqrt(2 / 8)
        d[0] /= np.sqrt(2)                       # orthonormal DCT-II = JPEG's 1/4 C(u) C(v)
        _CACHE[key] = torch.as_tensor(np.kron(d, d), dtype=torch.float32, device=dev)
    return _CACHE[key]


def _blockwise(p: torch.Tensor, table: torch.Tensor, d: torch.Tensor) -> torch.Tensor:
    """[n, H, W] plane (H, W multiples of 8) -> quantised and back, per 8x8 block.
    Every block of every row is one GEMM each way."""
    n, H, W = p.shape
    b = p.reshape(n, H // 8, 8, W // 8, 8).permute(0, 1, 3, 2, 4).reshape(n, -1, 64)   # [n, blocks, 64]
    c = b @ d.T
    t = table.reshape(n, 1, 64)
    c = torch.round(c / t) * t
    return (c @ d).reshape(n, H // 8, W // 8, 8, 8).permute(0, 1, 3, 2, 4).reshape(n, H, W)


def jpeg(x: torch.Tensor, quality: np.ndarray) -> torch.Tensor:
    """[n, 3, H, W] RGB float in 0..255 -> its JPEG round trip at `quality` per row."""
    n, _, H, W = x.shape
    ph, pw = -H % 16, -W % 16
    x = F.pad(x, (0, pw, 0, ph), mode="replicate")
    r, g, b = x[:, 0], x[:, 1], x[:, 2]
    y = 0.299 * r + 0.587 * g + 0.114 * b - 128
    cb = -0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 0.5 * r - 0.418688 * g - 0.081312 * b
    lt, ct = (torch.as_tensor(t, device=x.device) for t in _tables(quality))
    d = _dct_matrix(x.device)
    y = _blockwise(y, lt, d)
    sub = F.avg_pool2d(torch.stack([cb, cr], 1), 2)                            # 4:2:0, h2v2 average
    sub = torch.stack([_blockwise(sub[:, 0], ct, d), _blockwise(sub[:, 1], ct, d)], 1)
    cb, cr = F.interpolate(sub, scale_factor=2, mode="bilinear", align_corners=False).unbind(1)
    y = y + 128
    out = torch.stack([y + 1.402 * cr, y - 0.344136 * cb - 0.714136 * cr, y + 1.772 * cb], 1)
    return out[:, :, :H, :W].clamp(0, 255).round()


# ---------------------------------------------------------------------------


def _gauss_kernel(sigma: float) -> np.ndarray:
    k = int(round(sigma * 6 + 1)) | 1              # OpenCV's size for 8-bit images
    g = cv2.getGaussianKernel(k, sigma).astype(np.float32)
    return g @ g.T


def _motion_kernel(k: int, angle: float) -> np.ndarray:
    ker = np.zeros((k, k), np.float32)
    ker[k // 2, :] = 1.0 / k
    ker = cv2.warpAffine(ker, cv2.getRotationMatrix2D((k / 2 - 0.5, k / 2 - 0.5), angle, 1.0), (k, k))
    return ker / max(float(ker.sum()), 1e-6)


def _pad_kernel(ker: np.ndarray) -> np.ndarray:
    out = np.zeros((KSIZE, KSIZE), np.float32)
    k = min(ker.shape[0], KSIZE)
    o, i = (KSIZE - k) // 2, (ker.shape[0] - k) // 2
    out[o:o + k, o:o + k] = ker[i:i + k, i:i + k]
    return out


def _filter(x: torch.Tensor, ker: torch.Tensor) -> torch.Tensor:
    """cv2.filter2D per row ([r, 3, H, W], [r, K, K]), border reflect-101, by FFT:
    a grouped 21x21 conv over a few hundred planes is cuDNN's slow case."""
    r, _, H, W = x.shape
    h = KSIZE // 2
    xp = F.pad(x, (h, h, h, h), mode="reflect")                                # reflect = OpenCV's REFLECT_101
    Hp, Wp = xp.shape[-2:]
    k = torch.zeros(r, Hp, Wp, device=x.device)
    k[:, :KSIZE, :KSIZE] = ker.flip(-1, -2)                                     # correlation, as filter2D
    k = torch.roll(k, (-h, -h), (-2, -1))                                       # centre the kernel at (0, 0)
    out = torch.fft.irfft2(torch.fft.rfft2(xp) * torch.fft.rfft2(k)[:, None], s=(Hp, Wp))
    return out[..., h:h + H, h:h + W]


# per-row scalar parameters, packed into one array (one upload a batch)
_COLS = ("wb", "g0", "g1", "g2", "expo", "cs", "contrast", "sat", "gamma", "gam", "vig", "vamt", "noise")


def draw_params(strength: np.ndarray, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray, np.ndarray, list]:
    """Every random choice of `finish` for each row, in `finish`'s order:
    (scalars [n, len(_COLS)], far-away width or 0 [n], JPEG quality or 0 [n], blur kernel or None per row)."""
    n = len(strength)
    v = np.zeros((n, len(_COLS)), np.float32)
    v[:, [_COLS.index(c) for c in ("g0", "g1", "g2", "expo", "contrast", "sat", "gam")]] = 1
    col = {c: i for i, c in enumerate(_COLS)}
    small = np.zeros(n, int)
    quality = np.zeros(n, int)
    kernels: list = [None] * n
    u = lambda a, b: float(rng.uniform(a, b))
    for i, s in enumerate(strength):
        if s <= 0:
            continue
        if rng.random() < 0.8:
            v[i, col["wb"]] = 1
            v[i, col["g0"]:col["g2"] + 1] = rng.uniform(1 - 0.18 * s, 1 + 0.18 * s, 3)
            v[i, col["expo"]] = u(1 - 0.35 * s, 1 + 0.25 * s)
        if rng.random() < 0.6:
            v[i, col["cs"]] = 1
            v[i, col["contrast"]] = u(1 - 0.35 * s, 1 + 0.25 * s)
            v[i, col["sat"]] = u(1 - 0.45 * s, 1 + 0.2 * s)
        if rng.random() < 0.5:
            v[i, col["gamma"]] = 1
            v[i, col["gam"]] = u(1 - 0.35 * s, 1 + 0.6 * s)
        if rng.random() < 0.3 * s:
            v[i, col["vig"]] = 1
            v[i, col["vamt"]] = u(0.1, 0.45)
        if rng.random() < min(0.85, 0.65 * s):
            small[i] = int(np.clip(int(np.exp(u(np.log(SMALL_MIN), np.log(SMALL_MAX)))), SMALL_MIN, SMALL_MAX))
        r = rng.random()
        if r < 0.35 * s:
            kernels[i] = _pad_kernel(_gauss_kernel(u(0.3, 1.0 + 1.6 * s)))
        elif r < 0.5 * s:
            k = int(u(3, 3 + 8 * s)) | 1
            kernels[i] = _pad_kernel(_motion_kernel(k, u(0, 180)))
        if rng.random() < 0.5 * s:
            v[i, col["noise"]] = u(2, 4 + 10 * s)
        if rng.random() < 0.8:
            quality[i] = int(u(max(20, 95 - 65 * s), 95))
    return v, small, quality, kernels


@torch.no_grad()
def finish_batch(raw: torch.Tensor, strength: np.ndarray, rng: np.random.Generator) -> torch.Tensor:
    """uint8 [B, 3, 334, 240] on the device -> float [B, 3, 224, 160] in [0, 1], finished.

    Rows whose strength is 0 are resized only, which is the clean anchor's
    `to_model_input`.
    """
    dev = raw.device
    n = raw.shape[0]
    assert raw.shape[1:] == (3, WARP_H, WARP_W), raw.shape
    vals, small, quality, kernels = draw_params(np.asarray(strength, np.float32), rng)
    P = torch.as_tensor(vals, device=dev)[:, :, None, None, None]               # [n, cols, 1, 1, 1]
    c = {name: P[:, i] for i, name in enumerate(_COLS)}
    x = raw.float()

    # photometric, as per-row masks (a row a branch skips keeps its pixels)
    gain = torch.cat([c["g0"], c["g1"], c["g2"]], 1) * c["expo"]
    x = torch.where(c["wb"] > 0, x * gain, x)
    m = x.mean(dim=(1, 2, 3), keepdim=True)
    y = m + (x - m) * c["contrast"]
    g = y.mean(dim=1, keepdim=True)
    x = torch.where(c["cs"] > 0, g + (y - g) * c["sat"], x)
    x = torch.where(c["gamma"] > 0, 255 * (x.clamp(0, 255) / 255) ** c["gam"], x)
    yy = (torch.arange(WARP_H, device=dev, dtype=torch.float32) / WARP_H - 0.5)[:, None]
    xx = (torch.arange(WARP_W, device=dev, dtype=torch.float32) / WARP_W - 0.5)[None, :]
    vig = 1 - c["vamt"] * ((xx ** 2 + yy ** 2).sqrt() / 0.707)
    x = torch.where(c["vig"] > 0, x * vig, x)
    x = x.clamp(0, 255).round()

    # a far-away card: down to a few pixels and back up, one map per width
    rows = np.flatnonzero(small)
    if len(rows):
        my, mx = _small_maps(dev)
        w = torch.as_tensor(small[rows] - SMALL_MIN, device=dev)
        ri = torch.as_tensor(rows, device=dev)
        x[ri] = my[w][:, None] @ x[ri] @ mx[w][:, None]

    # defocus / motion blur: one depthwise conv over the rows that blur
    rows = [i for i in range(n) if kernels[i] is not None]
    if rows:
        ker = torch.as_tensor(np.stack([kernels[i] for i in rows]), device=dev)  # [r, K, K]
        ri = torch.as_tensor(rows, device=dev)
        x[ri] = _filter(x[ri], ker)

    # sensor noise
    gen = torch.Generator(device=dev)
    gen.manual_seed(int(rng.integers(0, 2**62)))
    x = x + torch.randn(x.shape, device=dev, generator=gen) * c["noise"]
    x = x.clamp(0, 255).round()

    rows = np.flatnonzero(quality)
    if len(rows):
        ri = torch.as_tensor(rows, device=dev)
        x[ri] = jpeg(x[ri], quality[rows])

    return area_resize(x) / 255.0


def resize_only(x: torch.Tensor) -> torch.Tensor:
    """uint8 model-size or warp-size batch -> float model input, no degradation."""
    x = x.float()
    if x.shape[-2:] != (INPUT_H, INPUT_W):
        x = area_resize(x)
    return x / 255.0
