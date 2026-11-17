import { describe, expect, test } from 'bun:test';
import {
  HIGH_PASS_RADIUS,
  TEMPLATE_LEVELS,
  boxMean,
  correlate,
  dequantizeProfile,
  highPass,
  integralImage,
  normalize,
  packTemplate,
  panelProfile,
  quantizeProfile,
  sampleProfile,
  templateBytes,
  templateWeights,
  toGray,
  unpackTemplate,
  weightedCorrelate,
} from './profile';
import type { OcrImage } from './types';

function makeImage(width: number, height: number, fill: (x: number, y: number) => number): OcrImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = fill(x, y);
      const i = (y * width + x) * 4;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

describe('toGray and integralImage', () => {
  test('a grey pixel keeps its value and box means are exact', () => {
    const image = makeImage(8, 6, (x, y) => x * 10 + y);
    const gray = toGray(image);
    expect(gray.data[0]).toBeCloseTo(0, 5);
    expect(gray.data[3 * 8 + 5]).toBeCloseTo(53, 4);

    const integral = integralImage(gray);
    // Mean of the 2x2 block at (2,1): values 21, 31, 22, 32 -> 26.5.
    expect(boxMean(integral, 2, 1, 4, 3)).toBeCloseTo(26.5, 4);
    // The whole image.
    let total = 0;
    for (const v of gray.data) total += v;
    expect(boxMean(integral, 0, 0, 8, 6)).toBeCloseTo(total / 48, 4);
  });

  test('a box off the image is clamped rather than read out of bounds', () => {
    const integral = integralImage(toGray(makeImage(4, 4, () => 100)));
    expect(boxMean(integral, -3, -3, 2, 2)).toBeCloseTo(100, 6);
    expect(boxMean(integral, 3, 3, 10, 10)).toBeCloseTo(100, 6);
  });
});

describe('sampleProfile', () => {
  test('area-averages each cell of the box', () => {
    // Left half black, right half white: a 2x1 profile of the whole image
    // reads 0 then 255, and a 1x1 profile reads the mean.
    const image = makeImage(20, 10, (x) => (x < 10 ? 0 : 255));
    const integral = integralImage(toGray(image));
    const two = sampleProfile(integral, { x: 0, y: 0, width: 20, height: 10 }, 2, 1);
    expect(two[0]).toBeCloseTo(0, 4);
    expect(two[1]).toBeCloseTo(255, 4);
    const one = sampleProfile(integral, { x: 0, y: 0, width: 20, height: 10 }, 1, 1);
    expect(one[0]).toBeCloseTo(127.5, 4);
  });

  test('a fractional box is rounded to whole source pixels', () => {
    const image = makeImage(10, 10, (x) => x * 20);
    const integral = integralImage(toGray(image));
    // x 2.4..7.6 rounds to [2, 8): mean of columns 2..7 -> 4.5 * 20.
    const profile = sampleProfile(integral, { x: 2.4, y: 0, width: 5.2, height: 10 }, 1, 1);
    expect(profile[0]).toBeCloseTo(90, 4);
  });
});

describe('highPass', () => {
  test('removes a linear gradient and keeps a local spike', () => {
    const width = 9;
    const height = 1;
    const values = new Float32Array(width);
    for (let x = 0; x < width; x++) values[x] = x * 10;
    values[4] += 100;
    const out = highPass(values, width, height, 1);
    // Interior cells of the pure ramp cancel with their 3-cell mean; the
    // spike survives at two thirds of its height (it is a third of its own
    // window).
    expect(out[2]).toBeCloseTo(0, 4);
    expect(out[4]).toBeCloseTo(100 - 100 / 3, 3);
  });

  test('radius 0 is the identity', () => {
    const values = new Float32Array([1, 2, 3, 4]);
    expect([...highPass(values, 2, 2, 0)]).toEqual([1, 2, 3, 4]);
  });

  test('the shared radius is the measured one', () => {
    expect(HIGH_PASS_RADIUS).toBe(2);
  });
});

describe('normalize and correlate', () => {
  test('a normalized profile has zero mean and unit RMS', () => {
    const out = normalize(new Float32Array([1, 2, 3, 4, 10]))!;
    let mean = 0;
    let energy = 0;
    for (const v of out) {
      mean += v;
      energy += v * v;
    }
    expect(mean / out.length).toBeCloseTo(0, 6);
    expect(Math.sqrt(energy / out.length)).toBeCloseTo(1, 6);
  });

  test('a flat profile cannot be normalized', () => {
    expect(normalize(new Float32Array([5, 5, 5]))).toBeNull();
    expect(normalize(new Float32Array(0))).toBeNull();
  });

  test('correlation is 1 with itself, -1 with its negative, and scale-free', () => {
    const a = normalize(new Float32Array([0, 3, 1, 7, 2, 9]))!;
    const scaled = normalize(new Float32Array([0, 6, 2, 14, 4, 18].map((v) => v + 40)))!;
    const negative = normalize(new Float32Array([0, -3, -1, -7, -2, -9]))!;
    expect(correlate(a, a)).toBeCloseTo(1, 6);
    expect(correlate(a, scaled)).toBeCloseTo(1, 6);
    expect(correlate(a, negative)).toBeCloseTo(-1, 6);
  });
});

describe('templateWeights and weightedCorrelate', () => {
  test('cells where the templates agree get only the floor', () => {
    const a = new Float32Array([1, -1, 0.5, -0.5]);
    const b = new Float32Array([1, -1, -0.5, 0.5]);
    const weights = templateWeights([a, b], 0.1);
    // The first two cells are identical across templates: floor only. The
    // last two carry all the variance, so they get the rest, and the mean
    // weight is 1.
    expect(weights[0]).toBeCloseTo(0.1, 6);
    expect(weights[1]).toBeCloseTo(0.1, 6);
    expect(weights[2]).toBeCloseTo(1.9, 6);
    expect(weights[3]).toBeCloseTo(1.9, 6);
    expect((weights[0] + weights[1] + weights[2] + weights[3]) / 4).toBeCloseTo(1, 6);
  });

  test('a single template gets uniform weights', () => {
    expect([...templateWeights([new Float32Array([1, 2, 3])])]).toEqual([1, 1, 1]);
  });

  test('the weighted correlation ignores the furniture and reads the words', () => {
    // Two templates share a big common structure and differ in two cells.
    const common = [5, -5, 5, -5, 5, -5, 5, -5];
    const a = normalize(new Float32Array([...common, 1, -1]))!;
    const b = normalize(new Float32Array([...common, -1, 1]))!;
    // A query that is `a` plus noise on the common cells.
    const query = normalize(new Float32Array([5.4, -4.6, 5.2, -5.3, 4.7, -5.1, 5.3, -4.8, 1, -1]))!;
    const weights = templateWeights([a, b]);
    const plainMargin = correlate(query, a) - correlate(query, b);
    const weightedMargin = weightedCorrelate(query, a, weights) - weightedCorrelate(query, b, weights);
    expect(weightedMargin).toBeGreaterThan(plainMargin);
    expect(weightedCorrelate(query, a, weights)).toBeGreaterThan(0.9);
    expect(weightedCorrelate(query, b, weights)).toBeLessThan(0.5);
  });

  test('weighted correlation of a profile with itself is 1', () => {
    const a = normalize(new Float32Array([3, 1, 4, 1, 5, 9, 2, 6]))!;
    const weights = new Float32Array([2, 0.1, 1, 1, 3, 0.5, 1, 0.4]);
    expect(weightedCorrelate(a, a, weights)).toBeCloseTo(1, 6);
  });
});

describe('quantization', () => {
  test('maps a normalized profile onto four levels and back with high correlation', () => {
    const profile = normalize(new Float32Array([0, 1, 2, 4, 8, 16, 32, 3, 5, 7, 9, 11]))!;
    const codes = quantizeProfile(profile);
    expect(codes).toBeInstanceOf(Uint8Array);
    for (const code of codes) expect(code).toBeLessThanOrEqual(3);
    const back = dequantizeProfile(codes);
    expect(correlate(profile, back)).toBeGreaterThan(0.85);
    // Monotone: a larger value never gets a smaller code.
    for (let i = 0; i < profile.length; i++) {
      for (let j = 0; j < profile.length; j++) {
        if (profile[i] < profile[j]) expect(codes[i]).toBeLessThanOrEqual(codes[j]);
      }
    }
  });

  test('the levels are symmetric quartile centres', () => {
    expect(TEMPLATE_LEVELS).toEqual([-1.15, -0.32, 0.32, 1.15]);
    expect(quantizeProfile(new Float32Array([-2, -0.5, 0.5, 2]))).toEqual(new Uint8Array([0, 1, 2, 3]));
  });

  test('packs four cells a byte and unpacks them exactly', () => {
    const codes = new Uint8Array([3, 0, 1, 2, 2, 2, 1, 0, 3]);
    const packed = packTemplate(codes);
    expect(packed.length).toBe(templateBytes(codes.length));
    expect(packed.length).toBe(3);
    expect(packed[0]).toBe(3 | (0 << 2) | (1 << 4) | (2 << 6));
    expect([...unpackTemplate(packed, codes.length)]).toEqual([...codes]);
  });
});

describe('panelProfile', () => {
  test('is null for a flat panel and normalized otherwise', () => {
    const flat = integralImage(toGray(makeImage(50, 30, () => 128)));
    expect(panelProfile(flat, { x: 0, y: 0, width: 50, height: 30 }, 5, 3, 1)).toBeNull();

    const striped = integralImage(toGray(makeImage(50, 30, (_x, y) => (y % 6 < 3 ? 0 : 255))));
    const profile = panelProfile(striped, { x: 0, y: 0, width: 50, height: 30 }, 5, 10, 1)!;
    expect(profile.length).toBe(50);
    let energy = 0;
    for (const v of profile) energy += v * v;
    expect(Math.sqrt(energy / profile.length)).toBeCloseTo(1, 5);
  });
});
