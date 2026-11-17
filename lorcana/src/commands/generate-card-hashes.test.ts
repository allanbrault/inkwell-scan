import { describe, expect, test } from 'bun:test';
import { buildReverseIndexes, type CardHash } from './generate-card-hashes';

function cardHash(overrides: Partial<CardHash> = {}): CardHash {
  return {
    hash: 'aaaa',
    hash_flipped: 'bbbb',
    hash_zoom2: 'cccc',
    hash_zoom2_flipped: 'dddd',
    hash_zoom4: 'eeee',
    hash_zoom4_flipped: 'ffff',
    top_hash: 't0t0',
    left_hash: 'l0l0',
    ...overrides,
  };
}

describe('buildReverseIndexes', () => {
  test('indexes all six full-hash variants plus top and left hashes', () => {
    const { full_hashes, top_hashes, left_hashes } = buildReverseIndexes({ '1-1': cardHash() });

    expect(Object.keys(full_hashes).sort()).toEqual(['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee', 'ffff']);
    for (const ids of Object.values(full_hashes)) {
      expect(ids).toEqual(['1-1']);
    }
    expect(top_hashes).toEqual({ t0t0: ['1-1'] });
    expect(left_hashes).toEqual({ l0l0: ['1-1'] });
  });

  test('collapses duplicate variant hashes within a card without duplicating the id', () => {
    const { full_hashes } = buildReverseIndexes({
      '1-1': cardHash({ hash: 'same', hash_flipped: 'same', hash_zoom2: 'same', hash_zoom2_flipped: 'same', hash_zoom4: 'same', hash_zoom4_flipped: 'same' }),
    });
    expect(full_hashes).toEqual({ same: ['1-1'] });
  });

  test('maps a shared hash to multiple card ids', () => {
    const { full_hashes, top_hashes } = buildReverseIndexes({
      '1-1': cardHash({ hash: 'shared', top_hash: 'top-shared' }),
      '1-2': cardHash({ hash: 'shared', hash_flipped: 'b2b2', hash_zoom2: 'c2c2', hash_zoom2_flipped: 'd2d2', hash_zoom4: 'e2e2', hash_zoom4_flipped: 'f2f2', top_hash: 'top-shared', left_hash: 'l2l2' }),
    });
    expect(full_hashes['shared']).toEqual(['1-1', '1-2']);
    expect(top_hashes['top-shared']).toEqual(['1-1', '1-2']);
  });

  test('empty input produces empty indexes', () => {
    expect(buildReverseIndexes({})).toEqual({ full_hashes: {}, top_hashes: {}, left_hashes: {} });
  });
});

describe('card id sorting (database determinism)', () => {
  test('numeric-aware locale sort matches the command implementation', () => {
    // Same comparator as generateHashDatabase
    const ids = ['10-2', '2-10', '2-9', '1TFC-C1-12', 'Q1-14', '2-9a'];
    const sorted = [...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    expect(sorted).toEqual(['1TFC-C1-12', '2-9', '2-9a', '2-10', '10-2', 'Q1-14']);
  });
});
