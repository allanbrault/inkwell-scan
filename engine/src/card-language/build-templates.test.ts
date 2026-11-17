import { describe, expect, test } from 'bun:test';
import { DEFAULT_DUPLICATE_SCORE, buildCardTemplates, type ReferenceScan } from './build-templates';
import { correlate, dequantizeProfile } from './profile';
import { BAND_PROFILE_SIZE, LANGUAGE_PANEL, PROFILE_SIZE } from './regions';
import type { OcrImage } from './types';

const WIDTH = 220;
const HEIGHT = 307;

/**
 * A synthetic borderless reference: grey art on top, and in the language
 * panel a pattern of text-like stripes whose phase is the "language". Two
 * scans with different seeds differ where the words would; the same seed
 * with `margin` is the same scan as another source trimmed it — the same
 * pixels shifted inside a white margin. Rendered with a little blur, as a
 * real scan is.
 */
function scan(seed: number, options: { margin?: number } = {}): OcrImage {
  const margin = options.margin ?? 0;
  const sharp = new Float32Array(WIDTH * HEIGHT);
  const panel = LANGUAGE_PANEL.portrait;
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const u = (x - margin) / WIDTH;
      const v = (y - margin) / HEIGHT;
      let value = 235;
      if (u < 0 || u > 1 || v < 0 || v > 1) value = 255;
      else if (v < panel.y) value = 120 + 60 * Math.sin(u * 9) * Math.cos(v * 7) + 40 * Math.sin(u * 25) * Math.cos(v * 20);
      else if (u >= panel.x && u <= panel.x + panel.width && v <= panel.y + panel.height) {
        const row = Math.floor(((v - panel.y) / panel.height) * 12);
        const col = ((u - panel.x) / panel.width) * 40;
        const lineLength = 12 + ((row * 7 + seed * 5) % 29);
        const ink = row % 2 === 0 && col < lineLength && Math.floor(col + seed * 1.7) % 3 !== 0;
        value = ink ? 20 : 235;
      }
      sharp[y * WIDTH + x] = value;
    }
  }
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const sx = Math.min(WIDTH - 1, Math.max(0, x + dx));
          const sy = Math.min(HEIGHT - 1, Math.max(0, y + dy));
          sum += sharp[sy * WIDTH + sx];
        }
      }
      const i = (y * WIDTH + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = sum / 9;
      data[i + 3] = 255;
    }
  }
  return { data, width: WIDTH, height: HEIGHT };
}

describe('buildCardTemplates', () => {
  test('keeps one template per distinct language, English first', () => {
    const references: ReferenceScan[] = [
      { language: 'fr', image: scan(2) },
      { language: 'en', image: scan(1) },
      { language: 'de', image: scan(3) },
    ];
    const built = buildCardTemplates('1-1', 'portrait', references)!;
    expect(built.dropped).toEqual([]);
    expect(Object.keys(built.card.templates)).toEqual(['en', 'fr', 'de']);
    expect(built.similarity.en).toBe(1);
    expect(built.similarity.fr).toBeLessThan(DEFAULT_DUPLICATE_SCORE);
    expect(built.similarity.de).toBeLessThan(DEFAULT_DUPLICATE_SCORE);
    expect(built.card.layout).toBe('portrait');
    const cells = PROFILE_SIZE.portrait.width * PROFILE_SIZE.portrait.height;
    for (const template of Object.values(built.card.templates)) expect(template.length).toBe(cells);
    // A band template per kept language, at the band's own resolution.
    expect(Object.keys(built.card.bands)).toEqual(['en', 'fr', 'de']);
    const bandCells = BAND_PROFILE_SIZE.portrait.width * BAND_PROFILE_SIZE.portrait.height;
    for (const band of Object.values(built.card.bands)) expect(band.length).toBe(bandCells);

    // The languages are distinguishable: each template correlates far better
    // with itself than with the others.
    const en = dequantizeProfile(built.card.templates.en);
    const fr = dequantizeProfile(built.card.templates.fr);
    expect(correlate(en, fr)).toBeLessThan(DEFAULT_DUPLICATE_SCORE);
  });

  test('drops a reference that is a copy of one already kept, even padded and shifted', () => {
    const references: ReferenceScan[] = [
      { language: 'en', image: scan(1) },
      { language: 'fr', image: scan(2) },
      // The "Chinese" scan is the English one as another source trimmed it.
      { language: 'zh', image: scan(1, { margin: 6 }) },
      // The "Italian" row was never printed and reuses the English file.
      { language: 'it', image: scan(1) },
    ];
    const built = buildCardTemplates('1-1', 'portrait', references)!;
    expect(Object.keys(built.card.templates)).toEqual(['en', 'fr']);
    expect(built.dropped.map((d) => `${d.language}<${d.duplicateOf}`)).toEqual(['zh<en', 'it<en']);
    for (const drop of built.dropped) expect(drop.score).toBeGreaterThanOrEqual(DEFAULT_DUPLICATE_SCORE);
    expect(built.similarity.zh).toBeGreaterThanOrEqual(DEFAULT_DUPLICATE_SCORE);
  });

  test('returns null when no reference has any contrast', () => {
    const flat: OcrImage = { data: new Uint8ClampedArray(WIDTH * HEIGHT * 4).fill(200), width: WIDTH, height: HEIGHT };
    expect(buildCardTemplates('1-1', 'portrait', [{ language: 'en', image: flat }])).toBeNull();
  });

  test('a card with a single reference still gets its one template', () => {
    const built = buildCardTemplates('1-1', 'portrait', [{ language: 'en', image: scan(1) }])!;
    expect(Object.keys(built.card.templates)).toEqual(['en']);
  });
});
