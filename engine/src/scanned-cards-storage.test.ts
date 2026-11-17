import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';

// --- localStorage / window stubs (must be installed before import side effects run) ---
const store = new Map<string, string>();
const localStorageStub = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
};
// @ts-expect-error minimal stub
globalThis.localStorage = localStorageStub;

let dispatchedEvents: string[] = [];
// @ts-expect-error minimal stub
globalThis.window = {
  dispatchEvent: (event: Event) => {
    dispatchedEvents.push(event.type);
    return true;
  },
};

import {
  SCANNED_CARDS_STORAGE_KEY,
  SCANNED_CARDS_STORAGE_KEY_V1,
  addSimilarCardToScanned,
  adjustCardVariantCount,
  clearAllScannedCards,
  createScannedCardFromCard,
  decrementVariantCount,
  getDefaultVariant,
  getScannedCards,
  getTotalScannedCardCount,
  moveScannedCardLanguage,
  removeScannedCard,
  saveScannedCard,
  scannedCardId,
  updateScannedCard,
  type ScannedCard,
} from './scanned-cards-storage';
import type { CardLanguage } from '@inkwell/card-data/languages';

const makeCard = (
  cardId: string,
  variants: Record<string, number>,
  ts = 1000,
  language: CardLanguage = 'en',
): ScannedCard => ({
  id: scannedCardId(cardId, language),
  cardId,
  language,
  name: `Card ${cardId}`,
  variants,
  scanTimestamp: ts,
  lastModified: ts,
});

const persisted = () => JSON.parse(store.get(SCANNED_CARDS_STORAGE_KEY)!) as ScannedCard[];

beforeEach(() => {
  store.clear();
  dispatchedEvents = [];
});

afterEach(() => {
  store.clear();
});

describe('keys', () => {
  test('the current key is versioned and the old one is still named', () => {
    expect(SCANNED_CARDS_STORAGE_KEY).toBe('inkwell_scanned_cards_v2');
    expect(SCANNED_CARDS_STORAGE_KEY_V1).toBe('inkwell_scanned_cards');
  });

  test('the id is `${cardId}:${language}`', () => {
    expect(scannedCardId('10-P3-18', 'fr')).toBe('10-P3-18:fr');
  });
});

describe('v1 -> v2 migration', () => {
  test('the pre-variants normalCount/foilCount format migrates, under en', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([
        {
          id: 'a_1',
          cardId: 'a',
          name: 'A',
          normalCount: 2,
          foilCount: 1,
          scanTimestamp: 1,
          lastModified: 1,
        },
      ]),
    );

    const cards = getScannedCards();
    expect(cards).toHaveLength(1);
    expect(cards[0].variants).toEqual({ regular: 2, silver: 1 });
    expect(cards[0].language).toBe('en');
    expect(cards[0].id).toBe('a:en');

    // Written back under the NEW key, in the new format.
    expect(persisted()[0].variants).toEqual({ regular: 2, silver: 1 });
    expect((persisted()[0] as unknown as { normalCount?: number }).normalCount).toBeUndefined();
  });

  test('the variants format migrates too', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([
        { id: 'b_1', cardId: 'b', name: 'B', variants: { satin: 3 }, scanTimestamp: 5, lastModified: 9 },
      ]),
    );
    const cards = getScannedCards();
    expect(cards).toEqual([
      { id: 'b:en', cardId: 'b', language: 'en', name: 'B', variants: { satin: 3 }, scanTimestamp: 5, lastModified: 9 },
    ]);
  });

  test('records colliding on (cardId, en) COALESCE: counts summed, earliest timestamp', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([
        { id: 'a_1', cardId: 'a', name: 'A', variants: { regular: 2 }, scanTimestamp: 500, lastModified: 500 },
        { id: 'a_2', cardId: 'a', name: '', normalCount: 1, foilCount: 3, scanTimestamp: 100, lastModified: 900 },
      ]),
    );

    const cards = getScannedCards();
    expect(cards).toHaveLength(1);
    expect(cards[0].variants).toEqual({ regular: 3, silver: 3 });
    expect(cards[0].scanTimestamp).toBe(100);
    expect(cards[0].lastModified).toBe(900);
    expect(cards[0].name).toBe('A');
  });

  test('the old key is LEFT IN PLACE (recoverable, and an older writer still writes it)', () => {
    const raw = JSON.stringify([
      { id: 'a_1', cardId: 'a', name: 'A', variants: { regular: 1 }, scanTimestamp: 1, lastModified: 1 },
    ]);
    store.set(SCANNED_CARDS_STORAGE_KEY_V1, raw);
    getScannedCards();
    expect(store.get(SCANNED_CARDS_STORAGE_KEY_V1)).toBe(raw);
  });

  test('v2 wins: once it exists, a stale v1 is never merged back in', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([{ id: 'z_1', cardId: 'z', variants: { regular: 9 } }]),
    );
    store.set(SCANNED_CARDS_STORAGE_KEY, JSON.stringify([makeCard('a', { regular: 1 })]));
    expect(getScannedCards().map((c) => c.cardId)).toEqual(['a']);

    // And a later write still only touches v2.
    saveScannedCard(makeCard('b', { regular: 1 }));
    expect(getScannedCards().map((c) => c.cardId).sort()).toEqual(['a', 'b']);
  });

  test('an emptied session stays EMPTY — clearing does not resurrect v1', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([
        {
          id: 'a_1',
          cardId: 'a',
          name: 'A',
          variants: { regular: 2 },
          scanTimestamp: 1,
          lastModified: 1,
        },
      ]),
    );
    expect(getScannedCards()).toHaveLength(1); // the migration ran

    clearAllScannedCards();
    expect(getScannedCards()).toEqual([]);
    // The old key is left in place — intact, but never consulted again.
    expect(store.has(SCANNED_CARDS_STORAGE_KEY_V1)).toBe(true);
    expect(store.get(SCANNED_CARDS_STORAGE_KEY)).toBe('[]');
  });

  test('a save that leaves v2 EMPTY is just as authoritative as a clear', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([{ id: 'a_1', cardId: 'a', variants: { regular: 1 } }]),
    );
    saveScannedCard(makeCard('b', { regular: 1 })); // migrates 'a', then adds 'b'
    removeScannedCard('a', 'en');
    removeScannedCard('b', 'en');
    expect(store.get(SCANNED_CARDS_STORAGE_KEY)).toBe('[]');
    expect(getScannedCards()).toEqual([]);
  });

  test('the migration runs at most once — a v1 rewrite is ignored', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([{ id: 'a_1', cardId: 'a', variants: { regular: 1 } }]),
    );
    expect(getScannedCards().map((c) => c.cardId)).toEqual(['a']);

    // A second old-format write lands on the old key: reads still serve v2 only.
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([{ id: 'c_1', cardId: 'c', variants: { regular: 5 } }]),
    );
    expect(getScannedCards().map((c) => c.cardId)).toEqual(['a']);
  });

  test('an unreadable v2 is still authoritative — no v1 resurrection', () => {
    store.set(
      SCANNED_CARDS_STORAGE_KEY_V1,
      JSON.stringify([{ id: 'a_1', cardId: 'a', variants: { regular: 1 } }]),
    );
    store.set(SCANNED_CARDS_STORAGE_KEY, 'not-json');
    expect(getScannedCards()).toEqual([]);
    // Self-healed to a real empty array.
    expect(store.get(SCANNED_CARDS_STORAGE_KEY)).toBe('[]');
  });

  test('invalid JSON returns an empty list', () => {
    store.set(SCANNED_CARDS_STORAGE_KEY, 'not-json');
    expect(getScannedCards()).toEqual([]);
  });
});

describe('saveScannedCard', () => {
  test('merges counts by (cardId, language) and keeps the earliest scanTimestamp', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 2000));
    saveScannedCard(makeCard('1TFC-1', { regular: 2, silver: 1 }, 1000));

    const cards = getScannedCards();
    expect(cards).toHaveLength(1);
    expect(cards[0].variants).toEqual({ regular: 3, silver: 1 });
    expect(cards[0].scanTimestamp).toBe(1000);
  });

  test('the same card in another language is a SEPARATE record', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 1000, 'en'));
    saveScannedCard(makeCard('1TFC-1', { regular: 2 }, 1000, 'fr'));

    const cards = getScannedCards();
    expect(cards).toHaveLength(2);
    expect(cards.map((c) => c.id).sort()).toEqual(['1TFC-1:en', '1TFC-1:fr']);
    expect(getTotalScannedCardCount()).toBe(3);
  });

  test('dispatches scannedCardsChanged', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    expect(dispatchedEvents).toContain('scannedCardsChanged');
  });
});

describe('updateScannedCard keepZeroCount semantics', () => {
  test('total 0 without keepZeroCount removes the record', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    updateScannedCard('1TFC-1', 'en', { variants: { regular: 0 } });
    expect(getScannedCards()).toHaveLength(0);
  });

  test('total 0 with keepZeroCount keeps the row', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    updateScannedCard('1TFC-1', 'en', { variants: { regular: 0 } }, { keepZeroCount: true });
    expect(getScannedCards()).toHaveLength(1);
    expect(getScannedCards()[0].variants).toEqual({ regular: 0 });
  });

  test('updating one language leaves the other alone', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 1000, 'en'));
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 1000, 'fr'));
    updateScannedCard('1TFC-1', 'fr', { variants: { regular: 5 } });

    const byId = new Map(getScannedCards().map((c) => [c.id, c]));
    expect(byId.get('1TFC-1:fr')?.variants).toEqual({ regular: 5 });
    expect(byId.get('1TFC-1:en')?.variants).toEqual({ regular: 1 });
  });
});

describe('removeScannedCard', () => {
  test('removes the record but does NOT dispatch (legacy quirk)', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    dispatchedEvents = [];
    removeScannedCard('1TFC-1', 'en');
    expect(getScannedCards()).toHaveLength(0);
    expect(dispatchedEvents).not.toContain('scannedCardsChanged');
  });

  test('only the named language is removed', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 1000, 'en'));
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 1000, 'de'));
    removeScannedCard('1TFC-1', 'en');
    expect(getScannedCards().map((c) => c.id)).toEqual(['1TFC-1:de']);
  });
});

describe('decrementVariantCount', () => {
  test('decrements, cleans zero variants and removes empty records', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 2, silver: 1 }));
    expect(decrementVariantCount('1TFC-1', 'en', 'silver')).toBe(true);
    expect(getScannedCards()[0].variants).toEqual({ regular: 2 });

    expect(decrementVariantCount('1TFC-1', 'en', 'regular')).toBe(true);
    expect(decrementVariantCount('1TFC-1', 'en', 'regular')).toBe(true);
    expect(getScannedCards()).toHaveLength(0);
  });

  test('returns false for a missing record, wrong language or empty variant', () => {
    expect(decrementVariantCount('nope', 'en', 'regular')).toBe(false);
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    expect(decrementVariantCount('1TFC-1', 'en', 'silver')).toBe(false);
    expect(decrementVariantCount('1TFC-1', 'ja', 'regular')).toBe(false);
  });
});

describe('adjustCardVariantCount', () => {
  test('moves one count between variants and cleans zeros', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    expect(adjustCardVariantCount('1TFC-1', 'en', 'regular', 'silver')).toBe(true);
    expect(getScannedCards()[0].variants).toEqual({ silver: 1 });
  });

  test('same variant is a no-op success; empty source fails', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    expect(adjustCardVariantCount('1TFC-1', 'en', 'regular', 'regular')).toBe(true);
    expect(adjustCardVariantCount('1TFC-1', 'en', 'silver', 'regular')).toBe(false);
  });
});

describe('moveScannedCardLanguage', () => {
  test('moves exactly ONE copy and preserves the session total', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 2 }, 1000, 'en'));
    expect(moveScannedCardLanguage('1TFC-1', 'en', 'fr', 'regular')).toBe(true);

    const byId = new Map(getScannedCards().map((c) => [c.id, c]));
    expect(byId.get('1TFC-1:en')?.variants).toEqual({ regular: 1 });
    expect(byId.get('1TFC-1:fr')?.variants).toEqual({ regular: 1 });
    expect(getTotalScannedCardCount()).toBe(2);
  });

  test('an emptied source record disappears', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 1000, 'en'));
    moveScannedCardLanguage('1TFC-1', 'en', 'ja', 'regular');
    expect(getScannedCards().map((c) => c.id)).toEqual(['1TFC-1:ja']);
  });

  test('refuses (and changes nothing) when the source bucket is empty', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }, 1000, 'en'));
    expect(moveScannedCardLanguage('1TFC-1', 'fr', 'de', 'regular')).toBe(false);
    expect(moveScannedCardLanguage('1TFC-1', 'en', 'de', 'silver')).toBe(false);
    expect(getTotalScannedCardCount()).toBe(1);
  });

  test('moving to the same language is a no-op success', () => {
    saveScannedCard(makeCard('1TFC-1', { regular: 1 }));
    expect(moveScannedCardLanguage('1TFC-1', 'en', 'en', 'regular')).toBe(true);
    expect(getTotalScannedCardCount()).toBe(1);
  });
});

describe('addSimilarCardToScanned', () => {
  test('adds to the matching (card, language) record or creates one', () => {
    addSimilarCardToScanned('1TFC-2', 'it', 'regular', 'Anna');
    expect(getScannedCards()[0]).toMatchObject({
      id: '1TFC-2:it',
      language: 'it',
      name: 'Anna',
      variants: { regular: 1 },
    });

    addSimilarCardToScanned('1TFC-2', 'it', 'regular');
    expect(getScannedCards()[0].variants).toEqual({ regular: 2 });
  });
});

describe('totals and helpers', () => {
  test('getTotalScannedCardCount sums all variant counts across languages', () => {
    saveScannedCard(makeCard('a', { regular: 2, silver: 1 }, 1000, 'en'));
    saveScannedCard(makeCard('a', { regular: 1 }, 1000, 'fr'));
    saveScannedCard(makeCard('b', { regular: 4 }));
    expect(getTotalScannedCardCount()).toBe(8);
  });

  test('clearAllScannedCards empties storage and dispatches', () => {
    saveScannedCard(makeCard('a', { regular: 2 }));
    dispatchedEvents = [];
    clearAllScannedCards();
    expect(getScannedCards()).toEqual([]);
    expect(dispatchedEvents).toContain('scannedCardsChanged');
  });

  test('getDefaultVariant prefers regular, falls back to first variant', () => {
    expect(getDefaultVariant({ variants: ['silver', 'regular'] })).toBe('regular');
    expect(getDefaultVariant({ variants: ['silver', 'gold'] })).toBe('silver');
    expect(getDefaultVariant({ variants: [] })).toBe('regular');
    expect(getDefaultVariant(null)).toBe('regular');
  });

  test('createScannedCardFromCard uses the english name and requested variant/count/language', () => {
    const card = {
      id: '1TFC-42',
      translations: { en: { name: 'Elsa' } },
    } as unknown as Parameters<typeof createScannedCardFromCard>[0];

    const scanned = createScannedCardFromCard(card, 'silver', 3);
    expect(scanned.cardId).toBe('1TFC-42');
    expect(scanned.name).toBe('Elsa');
    expect(scanned.variants).toEqual({ silver: 3 });
    expect(scanned.language).toBe('en');
    expect(scanned.id).toBe('1TFC-42:en');

    expect(createScannedCardFromCard(card, 'regular', 1, 'zh').id).toBe('1TFC-42:zh');
  });
});

// The shims are global and bun runs every test file in one process: leave
// them in place and a later file sees a browser that is not there (OpenCV.js
// then reaches for `document` at import).
afterAll(() => {
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).localStorage;
});
