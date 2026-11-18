import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_HASH_SIZE,
  HashMode,
  calculateDHash,
  calculatePHash,
  calculateAHash,
  hashImageData,
  hashImageDataDetailed,
  normalizeImageForHashing,
} from './image-hashing';

/** Plain-object ImageData (Node path — no OffscreenCanvas needed). */
function makeImageData(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const i = (y * width + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
    }
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

const gradient = makeImageData(256, 256, (x) => [x, x, x, 255]);
const halfBlackWhite = makeImageData(256, 256, (x) => (x < 128 ? [0, 0, 0, 255] : [255, 255, 255, 255]));

describe('DEFAULT_HASH_SIZE', () => {
  test('is 16 (256-bit hashes, 64 hex chars)', () => {
    expect(DEFAULT_HASH_SIZE).toBe(16);
  });
});

describe('normalizeImageForHashing', () => {
  test('resizes to 256x256', () => {
    const out = normalizeImageForHashing(makeImageData(10, 20, () => [1, 2, 3, 255]));
    expect(out.width).toBe(256);
    expect(out.height).toBe(256);
    expect(out.data.length).toBe(256 * 256 * 4);
  });

  test('nearest-neighbor keeps exact pixel values', () => {
    const out = normalizeImageForHashing(makeImageData(2, 2, (x, y) => [x * 100, y * 100, 0, 255]));
    // Top-left quadrant comes from source (0,0)
    expect(out.data[0]).toBe(0);
    // Far right column comes from source x=1 -> r=100
    const lastIdx = (0 * 256 + 255) * 4;
    expect(out.data[lastIdx]).toBe(100);
  });
});

describe('calculateDHash', () => {
  test('monotonically increasing gradient yields all-ones hash', () => {
    // Every adjacent pair satisfies left < right after nearest-neighbor resize
    expect(calculateDHash(gradient)).toBe('f'.repeat(64));
  });

  test('uniform image yields all-zero hash', () => {
    const flat = makeImageData(64, 64, () => [128, 128, 128, 255]);
    expect(calculateDHash(flat)).toBe('0'.repeat(64));
  });

  test('hash length scales with hashSize (hashSize^2 / 4 hex chars)', () => {
    expect(calculateDHash(gradient, 8)).toHaveLength(16);
    expect(calculateDHash(gradient, 24)).toHaveLength(144);
  });
});

describe('calculateAHash', () => {
  test('half black / half white splits around the average', () => {
    // Each 16-bit row: 8 zero bits then 8 one bits -> '00ff'
    expect(calculateAHash(halfBlackWhite)).toBe('00ff'.repeat(16));
  });
});

describe('calculatePHash', () => {
  test('is deterministic and 64 hex chars at default size', () => {
    const a = calculatePHash(halfBlackWhite);
    const b = calculatePHash(halfBlackWhite);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  test('differs between structurally different images', () => {
    expect(calculatePHash(halfBlackWhite)).not.toBe(calculatePHash(gradient));
  });
});

describe('hashImageDataDetailed', () => {
  test('PHASH_ONLY returns only phash', () => {
    const r = hashImageDataDetailed(gradient, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    expect(r.phash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.dhash).toBeUndefined();
    expect(r.ahash).toBeUndefined();
    expect(r.combined).toBeUndefined();
  });

  test('DHASH_ONLY returns only dhash', () => {
    const r = hashImageDataDetailed(gradient, DEFAULT_HASH_SIZE, HashMode.DHASH_ONLY);
    expect(r.dhash).toBe('f'.repeat(64));
    expect(r.phash).toBeUndefined();
  });

  test('AHASH_ONLY returns only ahash', () => {
    const r = hashImageDataDetailed(halfBlackWhite, DEFAULT_HASH_SIZE, HashMode.AHASH_ONLY);
    expect(r.ahash).toBe('00ff'.repeat(16));
    expect(r.dhash).toBeUndefined();
  });

  test('DUAL returns dhash + phash and their concatenation (128 chars)', () => {
    const r = hashImageDataDetailed(gradient, DEFAULT_HASH_SIZE, HashMode.DUAL);
    expect(r.combined).toBe(`${r.dhash}${r.phash}`);
    expect(r.combined).toHaveLength(128);
  });
});

describe('hashImageData', () => {
  test('matches the detailed variants per mode', () => {
    expect(hashImageData(gradient, DEFAULT_HASH_SIZE, HashMode.DHASH_ONLY))
      .toBe(hashImageDataDetailed(gradient, DEFAULT_HASH_SIZE, HashMode.DHASH_ONLY).dhash!);
    expect(hashImageData(gradient, DEFAULT_HASH_SIZE, HashMode.DUAL))
      .toBe(hashImageDataDetailed(gradient, DEFAULT_HASH_SIZE, HashMode.DUAL).combined!);
  });
});
