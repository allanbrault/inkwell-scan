import { describe, expect, test } from 'bun:test';
import {
  BAND_PROFILE_SIZE,
  CARD_BORDER,
  CARD_HEIGHT,
  CARD_WIDTH,
  INSET_CANDIDATES,
  LANGUAGE_PANEL,
  NAME_BAND,
  PROFILE_SIZE,
  cardLayoutForType,
  cropRegion,
  mapRegion,
  panelBox,
  type FractionBox,
} from './regions';
import { templateBytes } from './profile';
import type { OcrImage } from './types';

/** Plain-object ImageData stand-in, as `hashing.test.ts` builds them. */
function makeImage(width: number, height: number, fill: (x: number, y: number) => [number, number, number]): OcrImage {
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

describe('canonical card size', () => {
  test('keeps the 120/167 card aspect used by the recognition path', () => {
    // CARD_PROCESSING_CONSTANTS.CARD_ASPECT_RATIO, restated rather than
    // imported: opencv-card-processing.ts pulls opencv-js into the bundle.
    expect(CARD_WIDTH / CARD_HEIGHT).toBeCloseTo(120 / 167, 6);
    // 480 * 167 / 120 is a whole number, so the canonical size is exact.
    expect((CARD_WIDTH * 167) / 120).toBe(CARD_HEIGHT);
  });

  test('is a whole multiple of the hashing width', () => {
    expect(CARD_WIDTH % 240).toBe(0);
  });
});

describe('LANGUAGE_PANEL', () => {
  test('every panel stays inside the card', () => {
    for (const box of Object.values(LANGUAGE_PANEL)) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(1);
      expect(box.y + box.height).toBeLessThanOrEqual(1);
    }
  });

  test('the portrait panel starts at the name banner and stops above the artist line', () => {
    const { portrait } = LANGUAGE_PANEL;
    // Measured on the reference scans: banner top y 0.537, rules box bottom
    // y 0.928, artist credit from y 0.935.
    expect(portrait.y).toBeLessThan(0.537);
    expect(portrait.y + portrait.height).toBeGreaterThan(0.92);
    expect(portrait.y + portrait.height).toBeLessThan(0.935);
    // Inside the frame's inner edge (x 0.034 / 0.966).
    expect(portrait.x).toBeGreaterThan(0.034);
    expect(portrait.x + portrait.width).toBeLessThan(0.966);
  });

  test('the location panel is the right half of the sideways card, minus the lore badge and the credit', () => {
    const { location } = LANGUAGE_PANEL;
    // The stored location scan is turned the way the quad warp turns a
    // landscape card: text runs bottom to top, the banner and rules box are
    // on the right. The lore badge sits above y 0.13 and the vertical artist
    // line beyond x 0.955.
    expect(location.x).toBeGreaterThanOrEqual(0.49);
    expect(location.x + location.width).toBeLessThanOrEqual(0.9551);
    expect(location.y).toBeGreaterThanOrEqual(0.13);
    expect(location.y + location.height).toBeGreaterThan(0.95);
  });
});

describe('NAME_BAND', () => {
  test('sits inside the language panel of its layout', () => {
    for (const layout of ['portrait', 'location'] as const) {
      const band = NAME_BAND[layout];
      const panel = LANGUAGE_PANEL[layout];
      expect(band.x).toBeGreaterThanOrEqual(panel.x);
      expect(band.y).toBeGreaterThanOrEqual(panel.y);
      expect(band.x + band.width).toBeLessThanOrEqual(panel.x + panel.width);
      expect(band.y + band.height).toBeLessThanOrEqual(panel.y + panel.height);
    }
  });

  test('the portrait band covers the name banner and the type line and stops above the rules box', () => {
    const { portrait } = NAME_BAND;
    // Measured: banner top y 0.54, subtitle bottom 0.62, type line 0.63-0.665,
    // rules box from 0.68.
    expect(portrait.y).toBeLessThanOrEqual(0.54);
    expect(portrait.y + portrait.height).toBeGreaterThan(0.665);
    expect(portrait.y + portrait.height).toBeLessThan(0.68);
  });

  test('the location band is the banner strip, clear of the move-cost badge', () => {
    const { location } = NAME_BAND;
    expect(location.x).toBeCloseTo(LANGUAGE_PANEL.location.x, 6);
    expect(location.x + location.width).toBeLessThan(0.67);
    expect(location.y + location.height).toBeLessThanOrEqual(0.88);
  });
});

describe('BAND_PROFILE_SIZE', () => {
  test('gives the band about ten rows either way up', () => {
    expect(Math.min(BAND_PROFILE_SIZE.portrait.width, BAND_PROFILE_SIZE.portrait.height)).toBe(10);
    expect(Math.min(BAND_PROFILE_SIZE.location.width, BAND_PROFILE_SIZE.location.height)).toBe(10);
    // The location band is the portrait band turned on its side.
    expect(BAND_PROFILE_SIZE.location).toEqual({
      width: BAND_PROFILE_SIZE.portrait.height,
      height: BAND_PROFILE_SIZE.portrait.width,
    });
  });

  test('a band template costs well under half a panel template', () => {
    const band = BAND_PROFILE_SIZE.portrait.width * BAND_PROFILE_SIZE.portrait.height;
    const panel = PROFILE_SIZE.portrait.width * PROFILE_SIZE.portrait.height;
    expect(templateBytes(band) * 2).toBeLessThan(templateBytes(panel));
  });
});

describe('mapRegion', () => {
  test('recovers the other region from an unmoved placement', () => {
    const placed = panelBox(LANGUAGE_PANEL.portrait, 480, 668);
    const band = mapRegion(LANGUAGE_PANEL.portrait, placed, NAME_BAND.portrait);
    const expected = panelBox(NAME_BAND.portrait, 480, 668);
    expect(band.x).toBeCloseTo(expected.x, 6);
    expect(band.y).toBeCloseTo(expected.y, 6);
    expect(band.width).toBeCloseTo(expected.width, 6);
    expect(band.height).toBeCloseTo(expected.height, 6);
  });

  test('follows an inset, a shift and an independent stretch per axis', () => {
    const base = panelBox(LANGUAGE_PANEL.portrait, 480, 668, 0.035, 0.025);
    const placed = { x: base.x + 5, y: base.y - 3, width: base.width * 1.04, height: base.height * 0.96 };
    const band = mapRegion(LANGUAGE_PANEL.portrait, placed, NAME_BAND.portrait);
    // The same affine map applied to the band's own fractions.
    const scaleX = placed.width / LANGUAGE_PANEL.portrait.width;
    const scaleY = placed.height / LANGUAGE_PANEL.portrait.height;
    expect(band.width).toBeCloseTo(NAME_BAND.portrait.width * scaleX, 6);
    expect(band.height).toBeCloseTo(NAME_BAND.portrait.height * scaleY, 6);
    expect(band.x - placed.x).toBeCloseTo((NAME_BAND.portrait.x - LANGUAGE_PANEL.portrait.x) * scaleX, 6);
    expect(band.y - placed.y).toBeCloseTo((NAME_BAND.portrait.y - LANGUAGE_PANEL.portrait.y) * scaleY, 6);
    // Mapping a region onto itself is the identity.
    const self = mapRegion(LANGUAGE_PANEL.portrait, placed, LANGUAGE_PANEL.portrait);
    expect(self).toEqual(placed);
  });
});

describe('PROFILE_SIZE', () => {
  test('keeps each panel aspect within a cell of true', () => {
    const referenceWidth = 440;
    const referenceHeight = 614;
    for (const layout of ['portrait', 'location'] as const) {
      const panel = LANGUAGE_PANEL[layout];
      const panelAspect = (panel.width * referenceWidth) / (panel.height * referenceHeight);
      const size = PROFILE_SIZE[layout];
      expect(size.width / size.height).toBeCloseTo(panelAspect, 0);
    }
  });

  test('is small enough that every card in every language fits in one hash-database-sized file', () => {
    const cells = PROFILE_SIZE.portrait.width * PROFILE_SIZE.portrait.height;
    // 3,300 cards x 5 languages, at the packed size per template, under 4 MB.
    expect(templateBytes(cells) * 3300 * 5).toBeLessThan(4 * 1024 * 1024);
  });
});

describe('panelBox', () => {
  const box: FractionBox = { x: 0.1, y: 0.5, width: 0.8, height: 0.4 };

  test('maps fractions to pixels of the whole image', () => {
    expect(panelBox(box, 100, 200)).toEqual({ x: 10, y: 100, width: 80, height: 80 });
  });

  test('an inset maps the fractions into the inner rectangle', () => {
    // 10% trimmed off each side horizontally, 5% vertically: the inner
    // rectangle is 80 x 180 at (10, 10).
    const inner = panelBox(box, 100, 200, 0.1, 0.05);
    expect(inner.x).toBeCloseTo(10 + 8, 6);
    expect(inner.y).toBeCloseTo(10 + 90, 6);
    expect(inner.width).toBeCloseTo(64, 6);
    expect(inner.height).toBeCloseTo(72, 6);
  });

  test('the nominal border trims about two millimetres of a 63 x 88 mm card', () => {
    expect(CARD_BORDER.x * 63).toBeCloseTo(2.2, 0);
    expect(CARD_BORDER.y * 88).toBeCloseTo(2.2, 0);
    // The candidates bracket the nominal border and include "no border" for a
    // fixed-box crop.
    expect(INSET_CANDIDATES).toContain(0);
    expect(INSET_CANDIDATES).toContain(1);
    expect(Math.max(...INSET_CANDIDATES)).toBeGreaterThan(1);
  });
});

describe('cropRegion', () => {
  const card = makeImage(100, 200, (x, y) => [x, y % 256, 7]);

  test('rounds to whole pixels and copies the right window', () => {
    const box: FractionBox = { x: 0.1, y: 0.25, width: 0.2, height: 0.1 };
    const crop = cropRegion(card, box);
    expect(crop.width).toBe(20);
    expect(crop.height).toBe(20);
    expect(pixel(crop, 0, 0)).toEqual([10, 50, 7, 255]);
    expect(pixel(crop, 19, 19)).toEqual([29, 69, 7, 255]);
  });

  test('never reads outside the card', () => {
    const crop = cropRegion(card, { x: 0.9, y: 0.9, width: 0.5, height: 0.5 });
    expect(crop.width).toBe(10);
    expect(crop.height).toBe(20);
    expect(crop.data.length).toBe(10 * 20 * 4);
    expect(pixel(crop, 9, 19)).toEqual([99, 199, 7, 255]);
  });

  test('clamps a box that starts off the card and always yields at least one pixel', () => {
    const straddling = cropRegion(card, { x: -0.05, y: -0.05, width: 0.15, height: 0.15 });
    expect(straddling.width).toBe(10);
    expect(straddling.height).toBe(20);
    expect(pixel(straddling, 0, 0)).toEqual([0, 0, 7, 255]);

    // A box entirely off the card yields a 1x1 sliver, never an empty buffer.
    const offCard = cropRegion(card, { x: -0.5, y: -0.5, width: 0.1, height: 0.1 });
    expect(offCard.width).toBe(1);
    expect(offCard.height).toBe(1);

    const degenerate = cropRegion(card, { x: 0.5, y: 0.5, width: 0, height: 0 });
    expect(degenerate.width).toBe(1);
    expect(degenerate.height).toBe(1);
  });

  test('copies pixels instead of aliasing the card buffer', () => {
    const crop = cropRegion(card, { x: 0, y: 0, width: 0.1, height: 0.1 });
    card.data[0] = 123;
    expect(crop.data[0]).toBe(0);
  });

  test('the portrait panel crops a sane size out of the canonical card', () => {
    const canonical = makeImage(CARD_WIDTH, CARD_HEIGHT, () => [0, 0, 0]);
    const panel = cropRegion(canonical, LANGUAGE_PANEL.portrait);
    expect(panel.width).toBe(442);
    expect(panel.height).toBe(261);
  });
});

describe('cardLayoutForType', () => {
  test('the catalog spelling — lowercase — selects the location layout', () => {
    // Every Lorcana row stores its type lowercase, which is exactly why an
    // inline `card.type === 'Location'` never fired.
    expect(cardLayoutForType('location')).toBe('location');
    expect(LANGUAGE_PANEL[cardLayoutForType('location')]).toBe(LANGUAGE_PANEL.location);
  });

  test('accepts any casing and surrounding space', () => {
    expect(cardLayoutForType('Location')).toBe('location');
    expect(cardLayoutForType('LOCATION')).toBe('location');
    expect(cardLayoutForType('  Location  ')).toBe('location');
  });

  test('every other type is the one portrait layout', () => {
    for (const type of ['character', 'action', 'item', 'Character', 'song']) {
      expect(cardLayoutForType(type)).toBe('portrait');
    }
  });

  test('an absent type is portrait, not a crash and not a location', () => {
    expect(cardLayoutForType(undefined)).toBe('portrait');
    expect(cardLayoutForType(null)).toBe('portrait');
    expect(cardLayoutForType('')).toBe('portrait');
  });
});
