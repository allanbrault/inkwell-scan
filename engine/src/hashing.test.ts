import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_HASH_SIZE,
  HashMode,
  bytesToHex,
  calculatePHash,
  createOptimizedHashDatabase,
  findTopMatches,
  findTopMatchesOptimized,
  hammingDistance,
  hammingDistanceBytes,
  hammingDistanceHexCapped,
  hashImageData,
  hexToBytes,
  normalizeImageForHashing,
} from './hashing';
import type { HashList } from './detection-types';

/** 64 hex chars = 256-bit hash (16x16 pHash), matching the production DB. */
const ZERO_HASH = '0'.repeat(64);

/** Build a 64-char hex hash exactly `bits` Hamming bits away from ZERO_HASH. */
function hashAtDistance(bits: number): string {
  if (bits > 256) throw new Error('max 256 bits');
  const chars = ZERO_HASH.split('');
  let remaining = bits;
  let i = 0;
  while (remaining > 0) {
    const take = Math.min(4, remaining);
    // nibbles with 1..4 bits set
    chars[i] = ['1', '3', '7', 'f'][take - 1];
    remaining -= take;
    i++;
  }
  return chars.join('');
}

/** Plain-object ImageData stand-in (works with the pure-JS resize path in Bun). */
function makeImageData(width: number, height: number, fill: (x: number, y: number) => [number, number, number]): ImageData {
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
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

describe('hex/byte conversion', () => {
  test('hexToBytes and bytesToHex round-trip', () => {
    const hex = 'deadbeef0123456789abcdef';
    expect(bytesToHex(hexToBytes(hex))).toBe(hex);
  });

  test('hexToBytes rejects odd-length input', () => {
    expect(() => hexToBytes('abc')).toThrow();
  });
});

describe('hamming distance', () => {
  test('identical hashes have distance 0', () => {
    expect(hammingDistance(ZERO_HASH, ZERO_HASH)).toBe(0);
  });

  test('hashAtDistance helper produces exact distances', () => {
    for (const d of [1, 4, 69, 70, 71, 75, 100, 256]) {
      expect(hammingDistance(ZERO_HASH, hashAtDistance(d))).toBe(d);
    }
  });

  test('string, capped-string, and byte implementations agree within cap', () => {
    const a = hashAtDistance(42);
    expect(hammingDistanceHexCapped(ZERO_HASH, a, 70)).toBe(42);
    expect(hammingDistanceBytes(hexToBytes(ZERO_HASH), hexToBytes(a), 70)).toBe(42);
  });

  test('capped variants early-exit above the cap', () => {
    const far = hashAtDistance(200);
    expect(hammingDistanceHexCapped(ZERO_HASH, far, 70)).toBeGreaterThan(70);
    expect(hammingDistanceBytes(hexToBytes(ZERO_HASH), hexToBytes(far), 70)).toBeGreaterThan(70);
  });

  test('mismatched lengths throw', () => {
    expect(() => hammingDistance('00', '0000')).toThrow();
  });
});

describe('tier threshold semantics (FULL_HASH_DISTANCE_THRESHOLD = 70)', () => {
  const db: HashList = {
    [hashAtDistance(70)]: ['card-at-70'],
    [hashAtDistance(71)]: ['card-at-71'],
  };

  test('distance 70 accepted, 71 rejected — string search', () => {
    const matches = findTopMatches([ZERO_HASH], db, 70);
    expect(matches.map((m) => m.cardId)).toEqual(['card-at-70']);
    expect(matches[0].distance).toBe(70);
  });

  test('distance 70 accepted, 71 rejected — optimized byte search', () => {
    const matches = findTopMatchesOptimized([ZERO_HASH], createOptimizedHashDatabase(db), 70, 'hash');
    expect(matches.map((m) => m.cardId)).toEqual(['card-at-70']);
    expect(matches[0].distance).toBe(70);
  });
});

describe('match selection semantics', () => {
  const db: HashList = {
    [hashAtDistance(5)]: ['card-a'],
    [hashAtDistance(10)]: ['card-b', 'card-shared'],
    [hashAtDistance(20)]: ['card-c'],
    [hashAtDistance(30)]: ['card-d'],
    [hashAtDistance(40)]: ['card-shared'],
  };

  test('results sorted by distance, capped at top 3', () => {
    const matches = findTopMatches([ZERO_HASH], db, 70);
    expect(matches.length).toBe(3);
    expect(matches.map((m) => m.cardId)).toEqual(['card-a', 'card-b', 'card-shared']);
  });

  test('per-card dedupe keeps the best distance', () => {
    const matches = findTopMatches([ZERO_HASH], db, 70);
    const shared = matches.find((m) => m.cardId === 'card-shared');
    expect(shared?.distance).toBe(10);
  });

  test('optimized DB returns identical cardIds and distances as string search', () => {
    const stringMatches = findTopMatches([ZERO_HASH], db, 70);
    const byteMatches = findTopMatchesOptimized([ZERO_HASH], createOptimizedHashDatabase(db), 70, 'hash');
    expect(byteMatches.map((m) => [m.cardId, m.distance])).toEqual(
      stringMatches.map((m) => [m.cardId, m.distance])
    );
  });

  test('match results carry matched/query hash metadata', () => {
    const matches = findTopMatchesOptimized([ZERO_HASH], createOptimizedHashDatabase(db), 70, 'hash');
    expect(matches[0].queryHash).toBe(ZERO_HASH);
    expect(matches[0].matchedHashType).toBe('hash');
    expect(matches[0].matchedHashValue).toBe(hashAtDistance(5));
  });
});

describe('pHash generation (pure-JS path)', () => {
  test('produces a 64-char hex hash at DEFAULT_HASH_SIZE=16', () => {
    const img = makeImageData(64, 64, (x, y) => [x * 4, y * 4, (x + y) * 2]);
    const hash = hashImageData(img, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('is deterministic', () => {
    const img = makeImageData(48, 67, (x, y) => [(x * 13) % 256, (y * 7) % 256, (x ^ y) % 256]);
    const h1 = hashImageData(img, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    const h2 = hashImageData(img, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    expect(h1).toBe(h2);
  });

  test('distinct images produce distant hashes; same content at other resolution stays close', () => {
    const a = makeImageData(64, 64, (x, y) => [x * 4, y * 4, 0]);
    const b = makeImageData(64, 64, (x, y) => [255 - x * 4, (x * y) % 256, 200]);
    // Same gradient rendered at a different resolution (normalization should absorb it)
    const a2 = makeImageData(128, 128, (x, y) => [x * 2, y * 2, 0]);
    const ha = hashImageData(a, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    const hb = hashImageData(b, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    const ha2 = hashImageData(a2, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    expect(hammingDistance(ha, hb)).toBeGreaterThan(70);
    expect(hammingDistance(ha, ha2)).toBeLessThanOrEqual(70);
  });

  test('normalizeImageForHashing outputs 256x256', () => {
    const img = makeImageData(31, 97, () => [1, 2, 3]);
    const normalized = normalizeImageForHashing(img);
    expect(normalized.width).toBe(256);
    expect(normalized.height).toBe(256);
  });

  test('calculatePHash matches hashImageData(PHASH_ONLY) modulo normalization', () => {
    const img = makeImageData(64, 64, (x, y) => [x * 4, y * 4, 128]);
    const viaMode = hashImageData(img, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY);
    const direct = calculatePHash(normalizeImageForHashing(img), DEFAULT_HASH_SIZE);
    expect(viaMode).toBe(direct);
  });
});
