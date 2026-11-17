/**
 * Synthesized camera detections, for the bench and the dev page.
 *
 * A reference scan (a borderless thumbnail) is turned into what the scanner
 * would hand the detector for a physical copy of that card: the black border
 * is added back, the card is shrunk to a phone-scan width, blurred, lit
 * unevenly, noised, optionally turned upside down, and wrapped in a quad
 * whose corners are jittered the way the pose head's are. The result is an
 * `OcrInput` that goes through `scoreTemplates` exactly as a live detection
 * does.
 *
 * Shared by the offline bench (the numbers) and a dev page (the same
 * degradations, one card at a time, with every intermediate on screen), so
 * what the page shows is what the bench measured. DOM-free: pixels are
 * `OcrImage`, not canvas.
 *
 * Honest limit: these are a model of the scanner's frames, not the frames
 * themselves. Real camera footage is the check against reality.
 */

import { CARD_BORDER } from './regions';
import type { OcrImage, OcrInput } from './types';
import { resizeImage } from './warp';

/** Deterministic PRNG (mulberry32) so a run is reproducible by seed. */
export function rng(seedValue: number): () => number {
  let a = seedValue >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(random: () => number): number {
  const u = 1 - random();
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Pad the borderless scan with the physical black border. */
export function addBorder(image: OcrImage): OcrImage {
  const bx = Math.round((image.width * CARD_BORDER.x) / (1 - 2 * CARD_BORDER.x));
  const by = Math.round((image.height * CARD_BORDER.y) / (1 - 2 * CARD_BORDER.y));
  const width = image.width + 2 * bx;
  const height = image.height + 2 * by;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  for (let y = 0; y < image.height; y++) {
    data.set(image.data.subarray(y * image.width * 4, (y + 1) * image.width * 4), ((y + by) * width + bx) * 4);
  }
  return { data, width, height };
}

/** Separable Gaussian blur, sigma in pixels. */
export function blur(image: OcrImage, sigma: number): OcrImage {
  if (sigma <= 0) return image;
  const radius = Math.ceil(sigma * 2.5);
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    kernel[i + radius] = Math.exp(-(i * i) / (2 * sigma * sigma));
    sum += kernel[i + radius];
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const { width, height } = image;
  const temp = new Float32Array(width * height * 4);
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) {
        let acc = 0;
        for (let k = -radius; k <= radius; k++) {
          const sx = Math.min(width - 1, Math.max(0, x + k));
          acc += kernel[k + radius] * image.data[(y * width + sx) * 4 + c];
        }
        temp[(y * width + x) * 4 + c] = acc;
      }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) {
        let acc = 0;
        for (let k = -radius; k <= radius; k++) {
          const sy = Math.min(height - 1, Math.max(0, y + k));
          acc += kernel[k + radius] * temp[(sy * width + x) * 4 + c];
        }
        out[(y * width + x) * 4 + c] = acc;
      }
    }
  }
  return { data: out, width, height };
}

export interface Degradation {
  name: string;
  blurSigma: number;
  noise: number;
  /** Multiplicative brightness ramp across the card, e.g. 0.3 means 0.7..1.3. */
  gradient: number;
  gamma: number;
  /** Corner jitter as a fraction of the card width. */
  jitter: number;
}

/**
 * The three conditions the thresholds were measured under
 * (`detect-language.ts`, `DEFAULT_THRESHOLDS`).
 */
export const DEGRADATIONS: readonly Degradation[] = [
  { name: 'clean', blurSigma: 0.6, noise: 3, gradient: 0.1, gamma: 1, jitter: 0.004 },
  { name: 'phone', blurSigma: 1.2, noise: 8, gradient: 0.35, gamma: 1.2, jitter: 0.012 },
  { name: 'harsh', blurSigma: 2.0, noise: 12, gradient: 0.5, gamma: 0.8, jitter: 0.02 },
];

/** One synthesized camera detection of `scan` (a borderless reference). */
export function synthesize(
  scan: OcrImage,
  width: number,
  degradation: Degradation,
  random: () => number,
  flip: boolean,
): OcrInput {
  const bordered = addBorder(scan);
  const height = Math.round((bordered.height * width) / bordered.width);
  // Pre-blur before the bilinear shrink so the shrink behaves like a camera's
  // area sampling rather than point sampling.
  const preSigma = (bordered.width / width) * 0.5;
  let small = resizeImage(blur(bordered, preSigma), width, height)!;
  small = blur(small, degradation.blurSigma);

  const horizontal = random() < 0.5;
  const sign = random() < 0.5 ? -1 : 1;
  const out = new Uint8ClampedArray(small.data.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = horizontal ? x / (width - 1) : y / (height - 1);
      const gain = 1 + sign * degradation.gradient * (t - 0.5) * 2;
      const p = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        let v = (small.data[p + c] / 255) * gain;
        v = Math.pow(Math.max(0, v), degradation.gamma) * 255;
        v += gaussian(random) * degradation.noise;
        out[p + c] = v;
      }
      out[p + 3] = 255;
    }
  }
  let frame: OcrImage = { data: out, width, height };
  if (flip) {
    const flipped = new Uint8ClampedArray(frame.data.length);
    for (let i = 0; i < width * height; i++) {
      flipped.set(frame.data.subarray(i * 4, i * 4 + 4), (width * height - 1 - i) * 4);
    }
    frame = { data: flipped, width, height };
  }

  const jitter = degradation.jitter * width;
  const j = () => (random() * 2 - 1) * jitter;
  return {
    kind: 'quad',
    imageData: frame,
    quad: [
      { x: 0 + j(), y: 0 + j() },
      { x: width - 1 + j(), y: 0 + j() },
      { x: width - 1 + j(), y: height - 1 + j() },
      { x: 0 + j(), y: height - 1 + j() },
    ],
  };
}
