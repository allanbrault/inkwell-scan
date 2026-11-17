import { afterEach, describe, expect, test } from 'bun:test';
import {
  SCAN_SET_FILTER_STORAGE_KEY,
  loadStoredSetFilter,
  resolveAllowedCardIds,
  saveSetFilter,
} from './set-filter';

const cards = [
  { id: '1-1', expansions: ['set1'] },
  { id: '1-2', expansions: ['set1', 'promo'] },
  { id: '2-1', expansions: ['set2'] },
  { id: 'x-1', expansions: [] },
  { id: 'x-2' },
];

describe('resolveAllowedCardIds', () => {
  test('empty selection means no restriction (null)', () => {
    expect(resolveAllowedCardIds([], cards)).toBeNull();
  });

  test('missing card data means no restriction (null)', () => {
    expect(resolveAllowedCardIds(['set1'], null)).toBeNull();
    expect(resolveAllowedCardIds(['set1'], undefined)).toBeNull();
  });

  test('keeps cards whose expansions intersect the selection', () => {
    expect(resolveAllowedCardIds(['set1'], cards)).toEqual(['1-1', '1-2']);
    expect(resolveAllowedCardIds(['set2'], cards)).toEqual(['2-1']);
  });

  test('card in multiple sets stays scannable if ANY selected set matches', () => {
    expect(resolveAllowedCardIds(['promo'], cards)).toEqual(['1-2']);
  });

  test('selection matching zero cards is ignored (null), never disables scanning', () => {
    expect(resolveAllowedCardIds(['does-not-exist'], cards)).toBeNull();
  });

  test('cards without expansions are excluded when a filter is active', () => {
    const ids = resolveAllowedCardIds(['set1', 'set2'], cards);
    expect(ids).toEqual(['1-1', '1-2', '2-1']);
    expect(ids).not.toContain('x-1');
    expect(ids).not.toContain('x-2');
  });
});

describe('set filter persistence', () => {
  const store = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  // @ts-expect-error minimal stub
  globalThis.localStorage = localStorageStub;

  afterEach(() => store.clear());

  test('round-trips a selection', () => {
    saveSetFilter(['set1', 'set9']);
    expect(loadStoredSetFilter()).toEqual(['set1', 'set9']);
    expect(store.get(SCAN_SET_FILTER_STORAGE_KEY)).toBe('["set1","set9"]');
  });

  test('missing key yields empty selection', () => {
    expect(loadStoredSetFilter()).toEqual([]);
  });

  test('invalid JSON is removed and yields empty selection', () => {
    store.set(SCAN_SET_FILTER_STORAGE_KEY, '{not json');
    expect(loadStoredSetFilter()).toEqual([]);
    expect(store.has(SCAN_SET_FILTER_STORAGE_KEY)).toBe(false);
  });

  test('non-string-array JSON is removed', () => {
    store.set(SCAN_SET_FILTER_STORAGE_KEY, '{"a":1}');
    expect(loadStoredSetFilter()).toEqual([]);
    expect(store.has(SCAN_SET_FILTER_STORAGE_KEY)).toBe(false);
  });
});
