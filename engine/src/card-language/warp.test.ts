import { describe, expect, test } from 'bun:test';
import {
  applyHomography,
  computeHomography,
  rectifyCard,
  resizeImage,
  rotateImage,
  warpPerspective,
  warpQuad,
  type Homography,
} from './warp';
import { CARD_HEIGHT, CARD_WIDTH } from './regions';
import type { OcrImage } from './types';
import type { Quad } from '../pose-quad';

function makeImage(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number],
): OcrImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fill(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

const pixel = (image: OcrImage, x: number, y: number): number[] => {
  const i = (y * image.width + x) * 4;
  return [image.data[i], image.data[i + 1], image.data[i + 2], image.data[i + 3]];
};

/** Test-local 3x3 inverse (adjugate / determinant), for building fixtures. */
function invert3x3(h: Homography): Float64Array {
  const [a, b, c, d, e, f, g, i, j] = Array.from(h);
  const A = e * j - f * i;
  const B = -(d * j - f * g);
  const C = d * i - e * g;
  const det = a * A + b * B + c * C;
  const out = new Float64Array(9);
  out[0] = A / det;
  out[1] = -(b * j - c * i) / det;
  out[2] = (b * f - c * e) / det;
  out[3] = B / det;
  out[4] = (a * j - c * g) / det;
  out[5] = -(a * f - c * d) / det;
  out[6] = C / det;
  out[7] = -(a * i - b * g) / det;
  out[8] = (a * e - b * d) / det;
  return out;
}

/** Bilinear sample with border replicate, mirroring warp.ts's sampler. */
function samplePattern(image: OcrImage, sx: number, sy: number): [number, number, number] {
  const maxX = image.width - 1;
  const maxY = image.height - 1;
  const cx = Math.min(Math.max(sx, 0), maxX);
  const cy = Math.min(Math.max(sy, 0), maxY);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, maxX);
  const y1 = Math.min(y0 + 1, maxY);
  const fx = cx - x0;
  const fy = cy - y0;
  const out: number[] = [];
  for (let c = 0; c < 3; c++) {
    const p00 = image.data[(y0 * image.width + x0) * 4 + c];
    const p10 = image.data[(y0 * image.width + x1) * 4 + c];
    const p01 = image.data[(y1 * image.width + x0) * 4 + c];
    const p11 = image.data[(y1 * image.width + x1) * 4 + c];
    out.push(
      p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy,
    );
  }
  return [out[0], out[1], out[2]];
}

const PORTRAIT_QUAD: Quad = [
  { x: 60, y: 40 },
  { x: 540, y: 90 },
  { x: 520, y: 760 },
  { x: 80, y: 700 },
];

describe('computeHomography', () => {
  test('maps the destination rectangle exactly onto the quad corners', () => {
    const h = computeHomography(PORTRAIT_QUAD, 480, 668)!;
    expect(h).not.toBeNull();

    const corners: Array<[number, number]> = [
      [0, 0],
      [480, 0],
      [480, 668],
      [0, 668],
    ];
    corners.forEach(([u, v], i) => {
      const mapped = applyHomography(h, u, v);
      expect(mapped.x).toBeCloseTo(PORTRAIT_QUAD[i].x, 6);
      expect(mapped.y).toBeCloseTo(PORTRAIT_QUAD[i].y, 6);
    });
  });

  test('an axis-aligned quad gives a pure scale and translation', () => {
    const quad: Quad = [
      { x: 10, y: 20 },
      { x: 110, y: 20 },
      { x: 110, y: 120 },
      { x: 10, y: 120 },
    ];
    const h = computeHomography(quad, 50, 50)!;
    expect(h[6]).toBeCloseTo(0, 9);
    expect(h[7]).toBeCloseTo(0, 9);
    const mid = applyHomography(h, 25, 25);
    expect(mid.x).toBeCloseTo(60, 6);
    expect(mid.y).toBeCloseTo(70, 6);
  });

  test('refuses a degenerate destination or a non-finite corner', () => {
    expect(computeHomography(PORTRAIT_QUAD, 0, 668)).toBeNull();
    const broken: Quad = [
      { x: 0, y: 0 },
      { x: Number.NaN, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    expect(computeHomography(broken, 10, 10)).toBeNull();
  });
});

describe('warpQuad', () => {
  test('reproduces a known pattern warped through a known homography', () => {
    // The fixture is built backwards: a canonical gradient card is projected
    // into a 600x800 "frame" through the inverse of the very homography the
    // warp will use, so warping the frame back must return the card.
    const pattern = makeImage(CARD_WIDTH, CARD_HEIGHT, (x, y) => [
      Math.round((x / (CARD_WIDTH - 1)) * 255),
      Math.round((y / (CARD_HEIGHT - 1)) * 255),
      128,
    ]);

    const h = computeHomography(PORTRAIT_QUAD, CARD_WIDTH, CARD_HEIGHT)!;
    const inverse = invert3x3(h);
    const source = makeImage(600, 800, (x, y) => {
      const dst = applyHomography(inverse, x, y);
      const [r, g, b] = samplePattern(pattern, dst.x, dst.y);
      return [r, g, b];
    });

    const warped = warpQuad(source, PORTRAIT_QUAD, CARD_WIDTH, CARD_HEIGHT)!;
    expect(warped.width).toBe(CARD_WIDTH);
    expect(warped.height).toBe(CARD_HEIGHT);

    let worst = 0;
    for (let y = 12; y < CARD_HEIGHT - 12; y += 37) {
      for (let x = 12; x < CARD_WIDTH - 12; x += 29) {
        const got = pixel(warped, x, y);
        const want = pixel(pattern, x, y);
        for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(got[c] - want[c]));
        expect(got[3]).toBe(255);
      }
    }
    expect(worst).toBeLessThanOrEqual(10);
  });

  test('an axis-aligned quad cuts out exactly that window', () => {
    const source = makeImage(120, 160, (x, y) => [x, y, 0]);
    const quad: Quad = [
      { x: 20, y: 30 },
      { x: 60, y: 30 },
      { x: 60, y: 110 },
      { x: 20, y: 110 },
    ];
    const warped = warpQuad(source, quad, 40, 80)!;
    expect(warped.width).toBe(40);
    expect(warped.height).toBe(80);
    expect(pixel(warped, 0, 0)).toEqual([20, 30, 0, 255]);
    expect(pixel(warped, 20, 40)).toEqual([40, 70, 0, 255]);
  });

  test('a landscape quad becomes a portrait card the way the OpenCV path turns it', () => {
    // warpQuadToCard warps a landscape quad into a landscape image and then
    // getVerticalImageData turns it 90 degrees counter-clockwise, so the
    // quad's top-right corner ends up at the card's top-left.
    const quad: Quad = [
      { x: 40, y: 30 },
      { x: 760, y: 40 },
      { x: 750, y: 560 },
      { x: 50, y: 570 },
    ];
    const colors: Array<[number, number, number]> = [
      [255, 0, 0], // TL
      [0, 255, 0], // TR
      [0, 0, 255], // BR
      [255, 255, 0], // BL
    ];
    const source = makeImage(800, 600, (x, y) => {
      let best = 0;
      let bestDistance = Infinity;
      quad.forEach((corner, i) => {
        const distance = (corner.x - x) ** 2 + (corner.y - y) ** 2;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = i;
        }
      });
      return colors[best];
    });

    const card = warpQuad(source, quad, CARD_WIDTH, CARD_HEIGHT)!;
    expect(card.width).toBe(CARD_WIDTH);
    expect(card.height).toBe(CARD_HEIGHT);

    expect(pixel(card, 6, 6)).toEqual([0, 255, 0, 255]); // quad TR -> card TL
    expect(pixel(card, CARD_WIDTH - 7, 6)).toEqual([0, 0, 255, 255]); // BR -> TR
    expect(pixel(card, CARD_WIDTH - 7, CARD_HEIGHT - 7)).toEqual([255, 255, 0, 255]); // BL -> BR
    expect(pixel(card, 6, CARD_HEIGHT - 7)).toEqual([255, 0, 0, 255]); // TL -> BL
  });

  test('corner order does not depend on the order the corners arrive in', () => {
    const source = makeImage(200, 260, (x, y) => [x, y, 5]);
    const shifted: Quad = [PORTRAIT_QUAD[2], PORTRAIT_QUAD[3], PORTRAIT_QUAD[0], PORTRAIT_QUAD[1]];
    const a = warpQuad(source, PORTRAIT_QUAD, 48, 66)!;
    const b = warpQuad(source, shifted, 48, 66)!;
    expect(Array.from(b.data)).toEqual(Array.from(a.data));
  });

  test('returns null for an invalid or degenerate quad', () => {
    const source = makeImage(60, 80, () => [1, 2, 3]);
    const duplicate: Quad = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 0 },
      { x: 0, y: 10 },
    ];
    const collinear: Quad = [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 20 },
      { x: 30, y: 30 },
    ];
    const notFinite: Quad = [
      { x: Number.NaN, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    expect(warpQuad(source, duplicate, 20, 30)).toBeNull();
    expect(warpQuad(source, collinear, 20, 30)).toBeNull();
    expect(warpQuad(source, notFinite, 20, 30)).toBeNull();
    expect(warpQuad({ data: new Uint8ClampedArray(4), width: 0, height: 0 }, PORTRAIT_QUAD, 20, 30)).toBeNull();
  });

  test('runs a full-size warp well inside the per-frame budget', () => {
    const source = makeImage(600, 800, (x, y) => [x & 255, y & 255, (x + y) & 255]);
    warpQuad(source, PORTRAIT_QUAD, CARD_WIDTH, CARD_HEIGHT);
    const started = performance.now();
    for (let i = 0; i < 5; i++) {
      warpQuad(source, PORTRAIT_QUAD, CARD_WIDTH, CARD_HEIGHT);
    }
    const perWarp = (performance.now() - started) / 5;
    // Measured ~4 ms; the bound is loose so a busy CI box cannot flake it,
    // but it still catches an accidental per-pixel allocation.
    expect(perWarp).toBeLessThan(120);
  });
});

describe('border handling', () => {
  test('coordinates outside the source replicate the edge pixel', () => {
    // Column 0 is red, everything else is a blue ramp, so a replicated left
    // border is unmistakable.
    const source = makeImage(100, 100, (x) => (x === 0 ? [255, 0, 0] : [0, 0, 100 + x]));
    const quad: Quad = [
      { x: -50, y: 0 },
      { x: 99, y: 0 },
      { x: 99, y: 99 },
      { x: -50, y: 99 },
    ];
    // warpPerspective, not warpQuad: this quad is landscape and the rotation
    // would only make the assertion harder to read.
    const h = computeHomography(quad, 100, 100)!;
    const warped = warpPerspective(source, h, 100, 100)!;

    expect(pixel(warped, 0, 50)).toEqual([255, 0, 0, 255]);
    expect(pixel(warped, 30, 50)).toEqual([255, 0, 0, 255]);
    expect(warped.data.every((value, index) => (index % 4 === 3 ? value === 255 : true))).toBe(true);
  });
});

describe('rotateImage', () => {
  const image = makeImage(5, 3, (x, y) => [x * 10, y * 10, 0]);

  test('180 degrees is an involution', () => {
    const once = rotateImage(image, 180);
    const twice = rotateImage(once, 180);
    expect(twice.width).toBe(image.width);
    expect(twice.height).toBe(image.height);
    expect(Array.from(twice.data)).toEqual(Array.from(image.data));
    expect(pixel(once, 0, 0)).toEqual(pixel(image, 4, 2));
  });

  test('90 then 270 returns the original', () => {
    const turned = rotateImage(image, 90);
    expect(turned.width).toBe(3);
    expect(turned.height).toBe(5);
    const back = rotateImage(turned, 270);
    expect(Array.from(back.data)).toEqual(Array.from(image.data));
  });

  test('270 is the counter-clockwise turn getVerticalImageData applies', () => {
    // getVerticalImageData draws source (x, y) at (y, width - x).
    const turned = rotateImage(image, 270);
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        expect(pixel(turned, y, image.width - 1 - x)).toEqual(pixel(image, x, y));
      }
    }
  });

  test('0 degrees copies rather than aliases', () => {
    const copy = rotateImage(image, 0);
    image.data[0] = 99;
    expect(copy.data[0]).toBe(0);
  });
});

describe('resizeImage', () => {
  test('resizes to the requested size and keeps the corners', () => {
    const source = makeImage(4, 4, (x, y) => [x * 60, y * 60, 0]);
    const resized = resizeImage(source, 8, 8)!;
    expect(resized.width).toBe(8);
    expect(resized.height).toBe(8);
    expect(pixel(resized, 0, 0)).toEqual([0, 0, 0, 255]);
    expect(pixel(resized, 7, 7)).toEqual([180, 180, 0, 255]);
  });

  test('a same-size resize copies the pixels unchanged', () => {
    const source = makeImage(3, 2, (x, y) => [x, y, 9]);
    const resized = resizeImage(source, 3, 2)!;
    expect(Array.from(resized.data)).toEqual(Array.from(source.data));
    source.data[0] = 42;
    expect(resized.data[0]).toBe(0);
  });

  test('rejects an empty image or target', () => {
    const source = makeImage(3, 2, () => [0, 0, 0]);
    expect(resizeImage(source, 0, 10)).toBeNull();
    expect(resizeImage({ data: new Uint8ClampedArray(0), width: 0, height: 0 }, 4, 4)).toBeNull();
  });
});

describe('rectifyCard', () => {
  test('a fixed input is resized to the canonical card', () => {
    const source = makeImage(200, 300, (x, y) => [x, y, 0]);
    const card = rectifyCard({ kind: 'fixed', imageData: source })!;
    expect(card.width).toBe(CARD_WIDTH);
    expect(card.height).toBe(CARD_HEIGHT);
  });

  test('a quad input is warped to the canonical card', () => {
    const source = makeImage(600, 800, (x, y) => [x & 255, y & 255, 0]);
    const card = rectifyCard({ kind: 'quad', imageData: source, quad: PORTRAIT_QUAD })!;
    expect(card.width).toBe(CARD_WIDTH);
    expect(card.height).toBe(CARD_HEIGHT);
  });

  test('the orientation hypothesis turns the whole card', () => {
    const source = makeImage(200, 300, (x, y) => [x, y, 0]);
    const upright = rectifyCard({ kind: 'fixed', imageData: source }, 0)!;
    const flipped = rectifyCard({ kind: 'fixed', imageData: source }, 180)!;
    expect(flipped.width).toBe(CARD_WIDTH);
    expect(flipped.height).toBe(CARD_HEIGHT);
    expect(pixel(flipped, 0, 0)).toEqual(pixel(upright, CARD_WIDTH - 1, CARD_HEIGHT - 1));
  });

  test('a quarter turn yields a landscape image, which is not a card', () => {
    const source = makeImage(200, 300, (x, y) => [x, y, 0]);
    const turned = rectifyCard({ kind: 'fixed', imageData: source }, 90)!;
    expect(turned.width).toBe(CARD_HEIGHT);
    expect(turned.height).toBe(CARD_WIDTH);
  });

  test('an unusable quad settles as null instead of a plausible card', () => {
    const source = makeImage(60, 80, () => [0, 0, 0]);
    const degenerate: Quad = [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    expect(rectifyCard({ kind: 'quad', imageData: source, quad: degenerate })).toBeNull();
  });
});
