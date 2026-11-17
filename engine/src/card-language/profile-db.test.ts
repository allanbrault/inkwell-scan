import { describe, expect, test } from 'bun:test';
import {
  CardLanguageDatabase,
  LANGUAGE_DB_FORMAT_VERSION,
  LANGUAGE_DB_MAGIC,
  encodeLanguageDatabase,
  type EncodableCardTemplates,
} from './profile-db';
import { TEMPLATE_BITS, correlate, dequantizeProfile, quantizeProfile, templateBytes } from './profile';
import { BAND_PROFILE_SIZE, PROFILE_SIZE } from './regions';

function template(seed: number, cells: number): Uint8Array {
  const values = new Float32Array(cells);
  for (let i = 0; i < cells; i++) values[i] = Math.sin(seed + i * 0.37) * 3 + Math.cos(i * seed);
  return quantizeProfile(values);
}

const portraitCells = PROFILE_SIZE.portrait.width * PROFILE_SIZE.portrait.height;
const locationCells = PROFILE_SIZE.location.width * PROFILE_SIZE.location.height;
const portraitBandCells = BAND_PROFILE_SIZE.portrait.width * BAND_PROFILE_SIZE.portrait.height;
const locationBandCells = BAND_PROFILE_SIZE.location.width * BAND_PROFILE_SIZE.location.height;

/** A card whose band templates are the panel's seeds offset by 100. */
function card(
  cardId: string,
  layout: 'portrait' | 'location',
  seeds: Record<string, number>,
  cells = layout === 'portrait' ? portraitCells : locationCells,
  bandCells = layout === 'portrait' ? portraitBandCells : locationBandCells,
): EncodableCardTemplates {
  const templates: Record<string, Uint8Array> = {};
  const bands: Record<string, Uint8Array> = {};
  for (const [language, seed] of Object.entries(seeds)) {
    templates[language] = template(seed, cells);
    bands[language] = template(seed + 100, bandCells);
  }
  return { cardId, layout, templates, bands };
}

const cards: EncodableCardTemplates[] = [
  card('1-1', 'portrait', { en: 1, fr: 2, ja: 3 }),
  card('3-32', 'location', { en: 4, de: 5 }),
  card('1-P1-20', 'portrait', { en: 6 }),
];

describe('card language database', () => {
  test('round-trips every card, layout, language and template', () => {
    const bytes = encodeLanguageDatabase({ cards });
    const view = new DataView(bytes.buffer);
    expect(view.getUint32(0, true)).toBe(LANGUAGE_DB_MAGIC);
    expect(view.getUint16(4, true)).toBe(LANGUAGE_DB_FORMAT_VERSION);
    expect(view.getUint16(6, true)).toBe(TEMPLATE_BITS);

    const database = CardLanguageDatabase.decode(bytes);
    expect(database.cardCount).toBe(3);
    expect(database.cardIds()).toEqual(['1-1', '3-32', '1-P1-20']);
    expect(database.sizes).toEqual(PROFILE_SIZE);
    expect(database.bandSizes).toEqual(BAND_PROFILE_SIZE);

    const ariel = database.get('1-1')!;
    expect(ariel.layout).toBe('portrait');
    expect(ariel.languages).toEqual(['en', 'fr', 'ja']);
    expect(ariel.size).toEqual(PROFILE_SIZE.portrait);
    expect(ariel.bandSize).toEqual(BAND_PROFILE_SIZE.portrait);
    expect(ariel.profiles).toHaveLength(3);
    expect(ariel.bands).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const restored = dequantizeProfile(cards[0].templates[ariel.languages[i]]);
      expect(correlate(ariel.profiles[i], restored)).toBeCloseTo(1, 6);
      const restoredBand = dequantizeProfile(cards[0].bands[ariel.languages[i]]);
      expect(correlate(ariel.bands[i], restoredBand)).toBeCloseTo(1, 6);
      // The band is its own template, not a slice of the panel's.
      expect(ariel.bands[i].length).toBe(portraitBandCells);
    }

    const location = database.get('3-32')!;
    expect(location.layout).toBe('location');
    expect(location.size).toEqual(PROFILE_SIZE.location);
    expect(location.profiles[0].length).toBe(locationCells);
    expect(location.bands[0].length).toBe(locationBandCells);

    expect(database.get('1-P1-20')!.languages).toEqual(['en']);
    expect(database.has('9-9')).toBe(false);
    expect(database.get('9-9')).toBeNull();
  });

  test('the file is a quarter byte per template cell', () => {
    const bytes = encodeLanguageDatabase({ cards });
    const payload =
      4 * (templateBytes(portraitCells) + templateBytes(portraitBandCells)) +
      2 * (templateBytes(locationCells) + templateBytes(locationBandCells));
    expect(bytes.byteLength).toBeGreaterThan(payload);
    expect(bytes.byteLength).toBeLessThan(payload + 100);
  });

  test('templates are dequantized on demand, not at decode', () => {
    const bytes = encodeLanguageDatabase({ cards });
    const database = CardLanguageDatabase.decode(bytes);
    // Two lookups yield equal but distinct arrays: nothing is cached and
    // nothing aliases the file buffer.
    const a = database.get('1-1')!;
    const b = database.get('1-1')!;
    expect(a.profiles[0]).not.toBe(b.profiles[0]);
    expect([...a.profiles[0]]).toEqual([...b.profiles[0]]);
  });

  test('accepts a Uint8Array view with a byte offset', () => {
    const bytes = encodeLanguageDatabase({ cards });
    const padded = new Uint8Array(bytes.length + 7);
    padded.set(bytes, 7);
    const database = CardLanguageDatabase.decode(padded.subarray(7));
    expect(database.get('1-1')!.languages).toEqual(['en', 'fr', 'ja']);
  });

  test('refuses the wrong magic, version, quantization and a truncated file', () => {
    const bytes = encodeLanguageDatabase({ cards });
    const bad = (mutate: (view: DataView, copy: Uint8Array) => Uint8Array | void) => {
      const copy = new Uint8Array(bytes);
      const view = new DataView(copy.buffer);
      return mutate(view, copy) ?? copy;
    };
    expect(() => CardLanguageDatabase.decode(bad((v) => v.setUint32(0, 0, true)))).toThrow(/magic/);
    expect(() => CardLanguageDatabase.decode(bad((v) => v.setUint16(4, 99, true)))).toThrow(/version/);
    expect(() => CardLanguageDatabase.decode(bad((v) => v.setUint16(6, TEMPLATE_BITS + 1, true)))).toThrow(
      /bits per cell/,
    );
    expect(() => CardLanguageDatabase.decode(bytes.subarray(0, bytes.length - 10))).toThrow(/truncated/);
    expect(() => CardLanguageDatabase.decode(bad((_v, copy) => new Uint8Array([...copy, 0])))).toThrow(/trailing/);
  });

  test('the encoder refuses a template of the wrong size, a missing band and a non-ASCII id', () => {
    expect(() => encodeLanguageDatabase({ cards: [card('1-1', 'portrait', { en: 1 }, 10)] })).toThrow(/cells/);
    expect(() => encodeLanguageDatabase({ cards: [card('1-1', 'portrait', { en: 1 }, undefined, 10)] })).toThrow(
      /band template has/,
    );
    expect(() =>
      encodeLanguageDatabase({
        cards: [{ ...card('1-1', 'portrait', { en: 1 }), bands: {} }],
      }),
    ).toThrow(/no band template/);
    expect(() => encodeLanguageDatabase({ cards: [card('é-1', 'portrait', { en: 1 })] })).toThrow(/ASCII/);
    expect(() => encodeLanguageDatabase({ cards: [card('1-1', 'portrait', { eng: 1 })] })).toThrow(/two letters/);
  });

  test('custom template sizes are recorded in the header and honoured on read', () => {
    const sizes = { portrait: { width: 8, height: 5 }, location: { width: 4, height: 10 } };
    const bandSizes = { portrait: { width: 6, height: 2 }, location: { width: 2, height: 6 } };
    const bytes = encodeLanguageDatabase({
      cards: [card('1-1', 'portrait', { en: 1, fr: 2 }, 40, 12)],
      sizes,
      bandSizes,
    });
    const database = CardLanguageDatabase.decode(bytes);
    expect(database.sizes).toEqual(sizes);
    expect(database.bandSizes).toEqual(bandSizes);
    expect(database.get('1-1')!.profiles[1].length).toBe(40);
    expect(database.get('1-1')!.bands[1].length).toBe(12);
  });
});
