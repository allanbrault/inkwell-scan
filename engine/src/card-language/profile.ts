/**
 * The language profile: a small, lighting-invariant picture of a card's text
 * panel, and the arithmetic that compares two of them.
 *
 * A profile is the panel area-averaged down to a few dozen pixels a side,
 * high-passed so that only local contrast survives (ink against paper, not
 * the lamp on the left of the desk), and normalized to zero mean and unit
 * RMS so two profiles compare with a plain dot product: the zero-mean
 * normalized cross-correlation, 1 for identical panels, about 0 for
 * unrelated ones, negative for a panel against its own photographic
 * negative.
 *
 * Why this and not a hash: the recognizer's perceptual hashes are built to
 * find one card among thousands, so they compress the whole card into 256
 * bits and shrug off exactly the fine differences a translation makes. Here
 * the card is already known and the candidates are its own five or six
 * reference scans, so the profile keeps the panel itself — at a resolution
 * where a blurred camera frame and a clean scan still agree on where the
 * lines break and how long the words are — and the comparison is a
 * correlation rather than a Hamming distance, which is what lets a blurred,
 * dim, slightly misaligned photo still pick the right one of two templates
 * that differ by a subtitle.
 *
 * Everything is dependency-free and DOM-free: the offline generator
 * (in Bun), the worker (in a browser) and the
 * tests all import this one file, and one definition is what keeps a
 * template written on a laptop comparable to a profile taken on a phone.
 */

import type { OcrImage } from './types';
import type { PixelBox } from './regions';

/** Luma, 0..255, one float per pixel, row-major. */
export interface GrayImage {
  width: number;
  height: number;
  data: Float32Array;
}

/**
 * Summed-area table of a {@link GrayImage}: `(width + 1) x (height + 1)`,
 * `sums[(y) * (width + 1) + x]` is the sum of every pixel above and left of
 * `(x, y)`, so any box sum is four lookups. Float64 because a 480x668 card
 * sums past 2^24, where float32 loses whole pixels.
 */
export interface IntegralImage {
  width: number;
  height: number;
  sums: Float64Array;
}

/** Rec. 601 luma, the same weights the hashing path uses. */
export function toGray(image: OcrImage): GrayImage {
  const { width, height, data } = image;
  const out = new Float32Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return { width, height, data: out };
}

export function integralImage(gray: GrayImage): IntegralImage {
  const { width, height, data } = gray;
  const stride = width + 1;
  const sums = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const rowIn = y * width;
    const rowOut = (y + 1) * stride;
    const rowAbove = y * stride;
    for (let x = 0; x < width; x++) {
      rowSum += data[rowIn + x];
      sums[rowOut + x + 1] = sums[rowAbove + x + 1] + rowSum;
    }
  }
  return { width, height, sums };
}

/** Mean of the half-open integer box `[x0, x1) x [y0, y1)`, clamped to the image. */
export function boxMean(integral: IntegralImage, x0: number, y0: number, x1: number, y1: number): number {
  const { width, height, sums } = integral;
  const stride = width + 1;
  const ax = Math.min(Math.max(x0, 0), width);
  const ay = Math.min(Math.max(y0, 0), height);
  const bx = Math.min(Math.max(x1, ax + 1), width);
  const by = Math.min(Math.max(y1, ay + 1), height);
  if (bx <= ax || by <= ay) return 0;
  const total = sums[by * stride + bx] - sums[ay * stride + bx] - sums[by * stride + ax] + sums[ay * stride + ax];
  return total / ((bx - ax) * (by - ay));
}

/**
 * Area-average a pixel box of the image down to `width x height` samples.
 * Each output sample is the mean of the source pixels under its cell; cell
 * edges are rounded to whole source pixels, which at the canonical 480 px
 * card width is under a twentieth of a template cell — far below the
 * alignment search's own step. Averaging (rather than point sampling) is
 * what makes a profile of a blurred frame and a profile of a clean scan
 * agree: both are means over the same area.
 */
export function sampleProfile(
  integral: IntegralImage,
  box: PixelBox,
  width: number,
  height: number,
): Float32Array {
  const out = new Float32Array(width * height);
  const cellWidth = box.width / width;
  const cellHeight = box.height / height;
  for (let j = 0; j < height; j++) {
    const y0 = Math.round(box.y + j * cellHeight);
    const y1 = Math.max(y0 + 1, Math.round(box.y + (j + 1) * cellHeight));
    for (let i = 0; i < width; i++) {
      const x0 = Math.round(box.x + i * cellWidth);
      const x1 = Math.max(x0 + 1, Math.round(box.x + (i + 1) * cellWidth));
      out[j * width + i] = boxMean(integral, x0, y0, x1, y1);
    }
  }
  return out;
}

/**
 * Local-mean window radius, in template cells, removed before normalizing —
 * the one number the generator and the worker must agree on, so it lives
 * here and both import it.
 *
 * Two cells either side: a 5x5 mean, which on a 40x24 portrait panel is
 * about two text lines. Measured on the offline bench: radius 1
 * left 17% of queries unknown, radius 2 left 10% with no wrong answer on any
 * Latin or Japanese card, radius 3 gained nothing further. A wider window
 * keeps more of the line-to-line contrast that distinguishes one language's
 * paragraph shape from another's; a narrower one keeps only edges, which
 * blur takes first.
 */
export const HIGH_PASS_RADIUS = 2;

/**
 * Subtract the local mean over a `(2r+1)^2` window (clamped at the edges),
 * leaving only local contrast. This is what removes a lighting gradient, a
 * shadow across half the panel, or a sleeve's tint — all of which are smooth
 * at this scale, while ink is not.
 */
export function highPass(values: Float32Array, width: number, height: number, radius: number): Float32Array {
  const out = new Float32Array(values.length);
  if (radius <= 0) {
    out.set(values);
    return out;
  }
  // Separable box blur via a summed-area table of the profile itself.
  const stride = width + 1;
  const sums = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      rowSum += values[y * width + x];
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + rowSum;
    }
  }
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const total = sums[y1 * stride + x1] - sums[y0 * stride + x1] - sums[y1 * stride + x0] + sums[y0 * stride + x0];
      out[y * width + x] = values[y * width + x] - total / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

/**
 * Zero mean, unit RMS, in a new array. Returns null for a flat input (a
 * panel with no contrast at all — a card back, a glare-white crop), which
 * must never be compared: its correlation with anything is 0/0.
 */
export function normalize(values: Float32Array): Float32Array | null {
  const n = values.length;
  if (n === 0) return null;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;
  let energy = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    energy += d * d;
  }
  const rms = Math.sqrt(energy / n);
  if (!(rms > 1e-6)) return null;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (values[i] - mean) / rms;
  return out;
}

/**
 * Correlation of two normalized profiles: their mean product, in [-1, 1].
 * Both inputs must come from {@link normalize} (or a dequantized template of
 * one), or the number means nothing.
 */
export function correlate(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return dot / n;
}

/**
 * Per-cell weights that say where a card's templates disagree.
 *
 * Most of a language panel is the same in every language — the banner
 * shapes, the stat badges, the box frames, a name that is not translated —
 * and a plain correlation is dominated by it: two languages of one card
 * correlate at 0.8 before a single word is compared. The variance across the
 * card's own templates at each cell is exactly the map of where the
 * languages differ, so a correlation weighted by it compares the words and
 * ignores the furniture. Normalized to mean 1; the floor keeps a small share
 * of every cell so a panel that matches nowhere still scores low rather than
 * dividing by nothing.
 */
export function templateWeights(profiles: readonly Float32Array[], floor = 0.05): Float32Array {
  const n = profiles[0]?.length ?? 0;
  const weights = new Float32Array(n);
  if (profiles.length < 2) {
    weights.fill(1);
    return weights;
  }
  let total = 0;
  for (let i = 0; i < n; i++) {
    let mean = 0;
    for (const profile of profiles) mean += profile[i];
    mean /= profiles.length;
    let variance = 0;
    for (const profile of profiles) {
      const d = profile[i] - mean;
      variance += d * d;
    }
    weights[i] = variance / profiles.length;
    total += weights[i];
  }
  const scale = total > 0 ? n / total : 0;
  for (let i = 0; i < n; i++) weights[i] = weights[i] * scale * (1 - floor) + floor;
  return weights;
}

/**
 * Weighted zero-mean normalized cross-correlation. Means and variances are
 * taken under the weights, so the result is a proper correlation over the
 * weighted cells and stays in [-1, 1].
 */
export function weightedCorrelate(a: Float32Array, b: Float32Array, weights: Float32Array): number {
  const n = Math.min(a.length, b.length, weights.length);
  if (n === 0) return 0;
  let sw = 0;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < n; i++) {
    sw += weights[i];
    sa += weights[i] * a[i];
    sb += weights[i] * b[i];
  }
  if (!(sw > 0)) return 0;
  const ma = sa / sw;
  const mb = sb / sw;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    cov += weights[i] * da * db;
    va += weights[i] * da * da;
    vb += weights[i] * db * db;
  }
  const denominator = Math.sqrt(va * vb);
  return denominator > 1e-12 ? cov / denominator : 0;
}

/**
 * The four values a stored template cell can take: the quartile centres of
 * a unit-RMS profile. Two bits per cell, and not more, was measured, not
 * chosen for size: on the offline bench two-bit templates answered
 * 94% of queries with no wrong answer on any Latin or Japanese card, against
 * 90% for full Int8 and 92% (with a few wrong) for one bit. Coarse levels
 * act as a regularizer — a template says "dark, light, darker, lighter" and
 * a blurred, noisy frame agrees with that far more often than with exact
 * intensities — and they are what let every card in every language fit in
 * one file a phone downloads once.
 */
export const TEMPLATE_LEVELS: readonly number[] = [-1.15, -0.32, 0.32, 1.15];
const TEMPLATE_THRESHOLDS: readonly number[] = [-0.67, 0, 0.67];
export const TEMPLATE_BITS = 2;

/** Bytes one stored template of `cells` cells occupies in the file. */
export function templateBytes(cells: number): number {
  return Math.ceil((cells * TEMPLATE_BITS) / 8);
}

/** Normalized profile -> one level code (0..3) per cell. */
export function quantizeProfile(values: Float32Array): Uint8Array {
  const out = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    out[i] = v < TEMPLATE_THRESHOLDS[0] ? 0 : v < TEMPLATE_THRESHOLDS[1] ? 1 : v < TEMPLATE_THRESHOLDS[2] ? 2 : 3;
  }
  return out;
}

/**
 * Level codes -> comparable profile. Re-normalized after dequantization so
 * a template whose cells are not evenly spread over the four levels is
 * still zero-mean, unit-RMS.
 */
export function dequantizeProfile(codes: Uint8Array): Float32Array {
  const values = new Float32Array(codes.length);
  for (let i = 0; i < codes.length; i++) values[i] = TEMPLATE_LEVELS[codes[i] & 3];
  return normalize(values) ?? values;
}

/** Four level codes per byte, cell `i` in bits `(i % 4) * 2` of byte `i / 4`. */
export function packTemplate(codes: Uint8Array): Uint8Array {
  const out = new Uint8Array(templateBytes(codes.length));
  for (let i = 0; i < codes.length; i++) out[i >> 2] |= (codes[i] & 3) << ((i & 3) * 2);
  return out;
}

export function unpackTemplate(bytes: Uint8Array, cells: number): Uint8Array {
  const out = new Uint8Array(cells);
  for (let i = 0; i < cells; i++) out[i] = (bytes[i >> 2] >> ((i & 3) * 2)) & 3;
  return out;
}

/**
 * The whole pipeline for one panel: sample, high-pass, normalize. Null when
 * the panel is flat.
 */
export function panelProfile(
  integral: IntegralImage,
  box: PixelBox,
  width: number,
  height: number,
  highPassRadius: number,
): Float32Array | null {
  const sampled = sampleProfile(integral, box, width, height);
  return normalize(highPass(sampled, width, height, highPassRadius));
}
