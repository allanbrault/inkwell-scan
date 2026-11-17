/**
 * Pure-JS rectification for card-language detection: a perspective warp, a bilinear resize and
 * quarter-turn rotations, with no OpenCV and no canvas.
 *
 * Why not reuse `warpQuadToCard` from `opencv-card-processing.ts`: that path
 * needs opencv-js (2.5 MB of wasm the card-language worker has no other use for), it
 * warps to the hashing size 240x334 and throws the result away, and it cannot
 * run in a bun test. This module is the same transform written out, at the
 * canonical card-language size, so the geometry that decides whether a text
 * panel lines up with its template is testable without a browser.
 *
 * It matches the recognizer's conventions exactly, because both paths warp
 * the same quads and a disagreement would be invisible until a card read
 * upside down:
 *
 * 1. Corner mapping. `warpQuadToCard` builds its destination as
 *    `[0,0, targetWidth,0, targetWidth,targetHeight, 0,targetHeight]` against
 *    source `[corners[0..3]]`, where `corners = toOrderedQuad(...)` is
 *    TL, TR, BR, BL -- so ordered corner i maps to destination corner i, and
 *    `orderRectanglePoints` decides the order from geometry, never from the
 *    model's keypoint index.
 * 2. The landscape rule. It measures `quadWidth = distance(corners[0],
 *    corners[1])` (the top edge) against `quadHeight = distance(corners[0],
 *    corners[3])` (the left edge) and, when `quadWidth > quadHeight`, swaps
 *    the target dimensions: `targetWidth = TARGET_HEIGHT`, `targetHeight =
 *    TARGET_WIDTH`. A card lying on its side is therefore warped into a
 *    landscape image of the same pixel count, never squashed into portrait.
 * 3. The rotation direction. It then calls `getVerticalImageData`, which
 *    rotates anything wider than it is tall by `ctx.translate(0, width)` +
 *    `ctx.rotate(-Math.PI / 2)` -- a 90-degree *counter-clockwise* turn: a
 *    source pixel (x, y) lands at (y, width - x), so the landscape image's
 *    top-right corner becomes the portrait's top-left. Note this is a
 *    geometric fix, not a semantic one: which physical end of the card ends
 *    up on top is unknowable from the quad, which is why the caller carries a
 *    180-degree hypothesis.
 * 4. Sampling. `cv.INTER_LINEAR` + `cv.BORDER_REPLICATE`: bilinear, with
 *    coordinates outside the source clamped to the edge pixel rather than
 *    filled with a constant. A card clipped by the frame has a real corner
 *    outside the crop (`pose-quad.ts` deliberately does not clamp it), so the
 *    border rule is load-bearing, not defensive.
 *
 * Performance: a 480x668 warp from a 600x800 source runs in ~4 ms in Bun on
 * an M-series laptop. The inner loop allocates nothing -- the homography is a
 * 9-element Float64Array, and each output row walks the numerators and the
 * denominator by a constant increment (they are affine in x) instead of
 * re-evaluating the matrix per pixel.
 */

import { toOrderedQuad, type Point2D, type Quad } from '../pose-quad';
import { CARD_HEIGHT, CARD_WIDTH } from './regions';
import type { CardOrientation, OcrImage, OcrInput } from './types';

/** A 3x3 homography in row-major order. */
export type Homography = Float64Array;

const isValidImage = (image: OcrImage | undefined | null): image is OcrImage =>
  !!image &&
  Number.isInteger(image.width) &&
  Number.isInteger(image.height) &&
  image.width > 0 &&
  image.height > 0 &&
  !!image.data &&
  image.data.length >= image.width * image.height * 4;

const distance = (a: Point2D, b: Point2D): number => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Solve the 8-DOF perspective transform that maps the destination rectangle
 * `(0,0) (w,0) (w,h) (0,h)` onto the four source corners `src` (TL, TR, BR,
 * BL, as `toOrderedQuad` returns them).
 *
 * The direction is destination -> source on purpose: the warp is an inverse
 * sampler, so it needs, for each output pixel, where in the input to read.
 * Returns null when the system is singular -- three collinear corners, a
 * zero-area quad, a non-finite coordinate -- which is the same class of quad
 * `toOrderedQuad` rejects for repeated points, caught one step later.
 */
export function computeHomography(src: Quad, dstWidth: number, dstHeight: number): Homography | null {
  if (!(dstWidth > 0) || !(dstHeight > 0)) return null;

  const dst: Point2D[] = [
    { x: 0, y: 0 },
    { x: dstWidth, y: 0 },
    { x: dstWidth, y: dstHeight },
    { x: 0, y: dstHeight },
  ];

  // Each correspondence (u, v) -> (x, y) contributes two rows:
  //   [u v 1 0 0 0 -u*x -v*x] . h = x
  //   [0 0 0 u v 1 -u*y -v*y] . h = y
  // with h = (h0..h7) and h8 fixed at 1.
  const a = new Float64Array(8 * 9);
  for (let i = 0; i < 4; i++) {
    const { x: u, y: v } = dst[i];
    const { x, y } = src[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    const r0 = i * 2 * 9;
    a[r0] = u; a[r0 + 1] = v; a[r0 + 2] = 1;
    a[r0 + 6] = -u * x; a[r0 + 7] = -v * x; a[r0 + 8] = x;

    const r1 = (i * 2 + 1) * 9;
    a[r1 + 3] = u; a[r1 + 4] = v; a[r1 + 5] = 1;
    a[r1 + 6] = -u * y; a[r1 + 7] = -v * y; a[r1 + 8] = y;
  }

  // Gaussian elimination with partial pivoting on the 8x9 augmented matrix.
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    let best = Math.abs(a[col * 9 + col]);
    for (let row = col + 1; row < 8; row++) {
      const value = Math.abs(a[row * 9 + col]);
      if (value > best) {
        best = value;
        pivot = row;
      }
    }
    if (!(best > 1e-9)) return null;

    if (pivot !== col) {
      for (let k = col; k < 9; k++) {
        const tmp = a[col * 9 + k];
        a[col * 9 + k] = a[pivot * 9 + k];
        a[pivot * 9 + k] = tmp;
      }
    }

    const diagonal = a[col * 9 + col];
    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const factor = a[row * 9 + col] / diagonal;
      if (factor === 0) continue;
      for (let k = col; k < 9; k++) {
        a[row * 9 + k] -= factor * a[col * 9 + k];
      }
    }
  }

  const h = new Float64Array(9);
  for (let i = 0; i < 8; i++) {
    const value = a[i * 9 + 8] / a[i * 9 + i];
    if (!Number.isFinite(value)) return null;
    h[i] = value;
  }
  h[8] = 1;
  return h;
}

/** Map one point through a homography. Exported for tests and debug overlays. */
export function applyHomography(h: Homography, x: number, y: number): Point2D {
  const w = h[6] * x + h[7] * y + h[8];
  if (w === 0) return { x: NaN, y: NaN };
  return {
    x: (h[0] * x + h[1] * y + h[2]) / w,
    y: (h[3] * x + h[4] * y + h[5]) / w,
  };
}

/**
 * Bilinear sample of `src` at a possibly fractional position, with
 * border-replicate clamping, written into `out` at `outIndex`.
 *
 * Clamping happens on the coordinate, not on the corner indices: a
 * coordinate outside the image reads the edge pixel exactly (OpenCV's
 * BORDER_REPLICATE), where clamping only the indices would extrapolate the
 * fractional weights past the edge.
 */
function sampleBilinear(
  src: OcrImage,
  sx: number,
  sy: number,
  out: Uint8ClampedArray,
  outIndex: number,
): void {
  const maxX = src.width - 1;
  const maxY = src.height - 1;
  const cx = sx < 0 ? 0 : sx > maxX ? maxX : sx;
  const cy = sy < 0 ? 0 : sy > maxY ? maxY : sy;

  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 < maxX ? x0 + 1 : maxX;
  const y1 = y0 < maxY ? y0 + 1 : maxY;
  const fx = cx - x0;
  const fy = cy - y0;

  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  const i00 = (y0 * src.width + x0) * 4;
  const i10 = (y0 * src.width + x1) * 4;
  const i01 = (y1 * src.width + x0) * 4;
  const i11 = (y1 * src.width + x1) * 4;
  const data = src.data;

  for (let c = 0; c < 4; c++) {
    out[outIndex + c] =
      data[i00 + c] * w00 + data[i10 + c] * w10 + data[i01 + c] * w01 + data[i11 + c] * w11;
  }
}

/**
 * Inverse-sample `image` through `h` (destination -> source) into a
 * `dstWidth` x `dstHeight` buffer. The plain perspective warp, with no
 * landscape rule: `warpQuad` is the card-shaped wrapper around it.
 */
export function warpPerspective(
  image: OcrImage,
  h: Homography,
  dstWidth: number,
  dstHeight: number,
): OcrImage | null {
  if (!isValidImage(image) || !(dstWidth > 0) || !(dstHeight > 0)) return null;

  const width = Math.round(dstWidth);
  const height = Math.round(dstHeight);
  const out = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    // Numerators and denominator are affine in x, so each row is walked with
    // three additions instead of nine multiplications per pixel.
    let numX = h[1] * y + h[2];
    let numY = h[4] * y + h[5];
    let den = h[7] * y + h[8];
    let outIndex = y * width * 4;

    for (let x = 0; x < width; x++, outIndex += 4) {
      if (den !== 0) {
        sampleBilinear(image, numX / den, numY / den, out, outIndex);
      } else {
        // Points on the horizon of the transform have no preimage; the edge
        // pixel is the closest thing to one, and BORDER_REPLICATE agrees.
        sampleBilinear(image, 0, 0, out, outIndex);
      }
      numX += h[0];
      numY += h[3];
      den += h[6];
    }
  }

  return { data: out, width, height };
}

/**
 * Rectify one card quad into a `dstWidth` x `dstHeight` portrait image,
 * reproducing `warpQuadToCard` step for step (see the module header): order
 * the corners geometrically, swap the target dimensions for a landscape quad,
 * warp, then turn a landscape result 90 degrees counter-clockwise.
 *
 * Returns null for a quad that is not four distinct finite corners, or whose
 * transform is singular -- the same refusal `warpQuadToCard` makes with its
 * `invalid_quad` failure, rather than a warp from a corner nobody saw.
 */
export function warpQuad(
  image: OcrImage,
  quad: Quad | Point2D[],
  dstWidth: number,
  dstHeight: number,
): OcrImage | null {
  if (!isValidImage(image)) return null;

  const corners = toOrderedQuad(quad.map((corner) => ({ x: corner.x, y: corner.y })));
  if (!corners) return null;

  const topEdge = distance(corners[0], corners[1]);
  const leftEdge = distance(corners[0], corners[3]);
  if (!(topEdge > 0) || !(leftEdge > 0)) return null;
  const isLandscape = topEdge > leftEdge;

  const targetWidth = isLandscape ? dstHeight : dstWidth;
  const targetHeight = isLandscape ? dstWidth : dstHeight;

  const h = computeHomography(corners, targetWidth, targetHeight);
  if (!h) return null;

  const warped = warpPerspective(image, h, targetWidth, targetHeight);
  if (!warped) return null;

  return isLandscape ? rotateImage(warped, 270) : warped;
}

/**
 * Bilinear resize. Destination pixel centres map to source pixel centres
 * (`(x + 0.5) * scale - 0.5`), so the result is centred rather than shifted
 * by half a pixel per axis, and out-of-range coordinates clamp to the edge.
 */
export function resizeImage(image: OcrImage, dstWidth: number, dstHeight: number): OcrImage | null {
  if (!isValidImage(image) || !(dstWidth > 0) || !(dstHeight > 0)) return null;

  const width = Math.round(dstWidth);
  const height = Math.round(dstHeight);
  if (width === image.width && height === image.height) {
    return { data: new Uint8ClampedArray(image.data.subarray(0, width * height * 4)), width, height };
  }

  const scaleX = image.width / width;
  const scaleY = image.height / height;
  const out = new Uint8ClampedArray(width * height * 4);

  // Source x per destination column is the same for every row.
  const sourceX = new Float64Array(width);
  for (let x = 0; x < width; x++) sourceX[x] = (x + 0.5) * scaleX - 0.5;

  for (let y = 0; y < height; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    let outIndex = y * width * 4;
    for (let x = 0; x < width; x++, outIndex += 4) {
      sampleBilinear(image, sourceX[x], sy, out, outIndex);
    }
  }

  return { data: out, width, height };
}

/**
 * Quarter-turn rotation of the whole image, clockwise, by 90, 180 or 270
 * degrees (0 returns a copy). Clockwise means the source's left edge becomes
 * the destination's top edge; `rotateImage(image, 270)` is therefore the
 * counter-clockwise turn `getVerticalImageData` applies to a landscape warp.
 * Exact: pixels are moved, never resampled.
 */
export function rotateImage(image: OcrImage, degrees: CardOrientation): OcrImage {
  const { width, height, data } = image;

  if (degrees === 0) {
    return { data: new Uint8ClampedArray(data.subarray(0, width * height * 4)), width, height };
  }

  const swapped = degrees === 90 || degrees === 270;
  const outWidth = swapped ? height : width;
  const outHeight = swapped ? width : height;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);

  for (let y = 0; y < height; y++) {
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x++) {
      let dx: number;
      let dy: number;
      if (degrees === 90) {
        // Clockwise: (x, y) -> (height - 1 - y, x)
        dx = height - 1 - y;
        dy = x;
      } else if (degrees === 180) {
        dx = width - 1 - x;
        dy = height - 1 - y;
      } else {
        // Counter-clockwise: (x, y) -> (y, width - 1 - x)
        dx = y;
        dy = width - 1 - x;
      }
      const from = rowStart + x * 4;
      const to = (dy * outWidth + dx) * 4;
      out[to] = data[from];
      out[to + 1] = data[from + 1];
      out[to + 2] = data[from + 2];
      out[to + 3] = data[from + 3];
    }
  }

  return { data: out, width: outWidth, height: outHeight };
}

/**
 * Turn either input kind into the canonical card, with `orientation` applied
 * to the whole card.
 *
 * `0` and `180` return the canonical 480x668 portrait; the quarter turns
 * return 668x480, which is a hypothesis about a sideways card and not a
 * portrait card -- nothing in `card-language/` scores one.
 */
export function rectifyCard(input: OcrInput, orientation: CardOrientation = 0): OcrImage | null {
  const card =
    input.kind === 'quad'
      ? warpQuad(input.imageData, input.quad, CARD_WIDTH, CARD_HEIGHT)
      : resizeImage(input.imageData, CARD_WIDTH, CARD_HEIGHT);

  if (!card) return null;
  return orientation === 0 ? card : rotateImage(card, orientation);
}
