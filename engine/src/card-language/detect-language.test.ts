import { describe, expect, test } from 'bun:test';
import { buildCardTemplates, type ReferenceScan } from './build-templates';
import {
  DEFAULT_THRESHOLDS,
  TEMPLATE_ENGINE_ID,
  decide,
  decideRegions,
  detectCardLanguage,
  fuseTables,
  scoreRegions,
  type ScoreTable,
} from './detect-language';
import { CardLanguageDatabase, encodeLanguageDatabase, type CardLanguageTemplates } from './profile-db';
import { CARD_BORDER, INSET_CANDIDATES, LANGUAGE_PANEL } from './regions';
import type { OcrImage, OcrInput } from './types';
import { resizeImage, rotateImage } from './warp';

const WIDTH = 220;
const HEIGHT = 307;

/**
 * The same synthetic reference as build-templates.test.ts: grey art above,
 * text-like stripes in the language panel whose lengths depend on the seed.
 */
function scan(seed: number, layout: 'portrait' | 'location' = 'portrait'): OcrImage {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  const panel = LANGUAGE_PANEL[layout];
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const u = x / WIDTH;
      const v = y / HEIGHT;
      let value = 120 + 60 * Math.sin(u * 9) * Math.cos(v * 7) + 40 * Math.sin(u * 25) * Math.cos(v * 20);
      const inPanel = u >= panel.x && u <= panel.x + panel.width && v >= panel.y && v <= panel.y + panel.height;
      if (inPanel) {
        const along = layout === 'portrait' ? (u - panel.x) / panel.width : 1 - (v - panel.y) / panel.height;
        const across = layout === 'portrait' ? (v - panel.y) / panel.height : (u - panel.x) / panel.width;
        // Every "language" prints on the same rows — as real translations do —
        // with its own line lengths and glyph rhythm, so two seeds share the
        // panel's furniture but not its words.
        const row = Math.floor(across * 12);
        const col = along * 40;
        const lineLength = 12 + ((row * 7 + seed * 5) % 29);
        const ink = row % 2 === 0 && col < lineLength && Math.floor(col + seed * 1.7) % 3 !== 0;
        value = ink ? 20 : 235;
      }
      const i = (y * WIDTH + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = value;
      data[i + 3] = 255;
    }
  }
  return { data, width: WIDTH, height: HEIGHT };
}

/** A reference scan as the camera would deliver it: bordered, smaller, lit unevenly, maybe upside down. */
function capture(reference: OcrImage, options: { flip?: boolean; width?: number; gradient?: number } = {}): OcrInput {
  const bx = Math.round((reference.width * CARD_BORDER.x) / (1 - 2 * CARD_BORDER.x));
  const by = Math.round((reference.height * CARD_BORDER.y) / (1 - 2 * CARD_BORDER.y));
  const width = reference.width + 2 * bx;
  const height = reference.height + 2 * by;
  const bordered = new Uint8ClampedArray(width * height * 4);
  for (let i = 3; i < bordered.length; i += 4) bordered[i] = 255;
  for (let y = 0; y < reference.height; y++) {
    bordered.set(
      reference.data.subarray(y * reference.width * 4, (y + 1) * reference.width * 4),
      ((y + by) * width + bx) * 4,
    );
  }
  let frame: OcrImage = { data: bordered, width, height };
  const targetWidth = options.width ?? 160;
  frame = resizeImage(frame, targetWidth, Math.round((height * targetWidth) / width))!;
  const gradient = options.gradient ?? 0.3;
  for (let y = 0; y < frame.height; y++) {
    const gain = 1 - gradient / 2 + (gradient * y) / frame.height;
    for (let x = 0; x < frame.width; x++) {
      const i = (y * frame.width + x) * 4;
      frame.data[i] *= gain;
      frame.data[i + 1] *= gain;
      frame.data[i + 2] *= gain;
    }
  }
  if (options.flip) frame = rotateImage(frame, 180);
  const w = frame.width - 1;
  const h = frame.height - 1;
  return {
    kind: 'quad',
    imageData: frame,
    quad: [
      { x: 1, y: 0.5 },
      { x: w - 0.5, y: 1 },
      { x: w, y: h - 1 },
      { x: 0.5, y: h },
    ],
  };
}

function templatesFor(cardId: string, references: ReferenceScan[], layout: 'portrait' | 'location' = 'portrait') {
  const built = buildCardTemplates(cardId, layout, references)!;
  const database = CardLanguageDatabase.decode(encodeLanguageDatabase({ cards: [built.card] }));
  return database.get(cardId)!;
}

const references: ReferenceScan[] = [
  { language: 'en', image: scan(1) },
  { language: 'fr', image: scan(2) },
  { language: 'de', image: scan(3) },
  { language: 'ja', image: scan(4) },
];

describe('detectCardLanguage', () => {
  const templates = templatesFor('1-1', references);

  test('names the language of a bordered, shrunken, unevenly lit capture', () => {
    for (const language of ['en', 'fr', 'de', 'ja']) {
      const source = references.find((r) => r.language === language)!.image;
      const detection = detectCardLanguage(capture(source), { templates, now: () => 0 });
      expect(detection.language).toBe(language);
      expect(detection.confidence).not.toBe('low');
      expect(detection.engine).toBe(TEMPLATE_ENGINE_ID);
      expect(detection.evidence.orientation).toBe(0);
      expect(detection.evidence.scores[language]).toBeGreaterThan(0.6);
      expect(detection.evidence.margin).toBeGreaterThanOrEqual(DEFAULT_THRESHOLDS.marginMedium);
      // Both regions were read, and the decision names the one it came from.
      expect(detection.evidence.decidedBy).toBeDefined();
      const regions = detection.evidence.regions!;
      expect(Object.keys(regions.panel.scores).sort()).toEqual(['de', 'en', 'fr', 'ja']);
      expect(Object.keys(regions.band.scores).sort()).toEqual(['de', 'en', 'fr', 'ja']);
      expect(regions.panel.scores[language]).toBeGreaterThan(0.6);
    }
  });

  test('reads a card held upside down and reports the orientation', () => {
    const detection = detectCardLanguage(capture(scan(2), { flip: true }), { templates });
    expect(detection.language).toBe('fr');
    expect(detection.evidence.orientation).toBe(180);
  });

  test('reads translated text when the detected outline is shifted and stretched', () => {
    for (const language of ['en', 'fr', 'de', 'ja']) {
      const input = capture(references.find((r) => r.language === language)!.image);
      if (input.kind !== 'quad') throw new Error('expected quad');
      const { width, height } = input.imageData;
      input.quad = input.quad.map(({ x, y }) => ({
        x: width / 2 + (x - width / 2) * 1.04 + 4,
        y: height / 2 + (y - height / 2) * 0.96 + 4,
      })) as typeof input.quad;
      const detection = detectCardLanguage(input, { templates });
      expect(detection.language).toBe(language);
      expect(detection.confidence).not.toBe('low');
    }
  });

  test('a border inset is chosen for a quad-warped card', () => {
    const detection = detectCardLanguage(capture(scan(3)), { templates });
    expect(detection.language).toBe('de');
    expect(detection.evidence.inset).toBeGreaterThan(0);
    expect(detection.evidence.inset).toBeLessThanOrEqual(CARD_BORDER.x * Math.max(...INSET_CANDIDATES));
  });

  test('a fixed-box crop of the borderless scan is read too', () => {
    const input: OcrInput = { kind: 'fixed', imageData: resizeImage(scan(4), 150, 209)! };
    const detection = detectCardLanguage(input, { templates });
    expect(detection.language).toBe('ja');
  });

  test('a location card is matched in the same sideways frame its reference is stored in', () => {
    const locationReferences: ReferenceScan[] = [
      { language: 'en', image: scan(5, 'location') },
      { language: 'fr', image: scan(6, 'location') },
    ];
    const location = templatesFor('3-32', locationReferences, 'location');
    expect(location.layout).toBe('location');
    const detection = detectCardLanguage(capture(scan(6, 'location')), { templates: location });
    expect(detection.language).toBe('fr');
  });

  test('a panel that matches no reference is unknown, not the nearest one', () => {
    // The art of a different card where the panel should be: nothing in it
    // is a line of text, so no template is clearly ahead of the others.
    const unrelated = scan(1);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const i = (y * WIDTH + x) * 4;
        const value = 120 + 100 * Math.sin(x / 7) * Math.cos(y / 11);
        unrelated.data[i] = unrelated.data[i + 1] = unrelated.data[i + 2] = value;
      }
    }
    const detection = detectCardLanguage(capture(unrelated), { templates });
    expect(detection.language).toBeNull();
    expect(detection.confidence).toBe('low');
  });

  test('a card with no templates is unknown and reports nothing', () => {
    const detection = detectCardLanguage(capture(scan(1)), { templates: null, now: () => 5 });
    expect(detection).toEqual({
      language: null,
      confidence: 'low',
      evidence: { scores: {}, orientation: 0, inset: 0, margin: 0, reason: 'no_templates' },
      durationMs: 0,
      engine: TEMPLATE_ENGINE_ID,
    });
  });

  test('an unusable quad settles as unknown rather than throwing', () => {
    const input: OcrInput = {
      kind: 'quad',
      imageData: scan(1),
      quad: [
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 },
      ],
    };
    const detection = detectCardLanguage(input, { templates });
    expect(detection.language).toBeNull();
    expect(detection.evidence.reason).toBe('no_alignment');
  });

  test('a single-template card answers only above the solo bar', () => {
    const solo = templatesFor('1-2', [{ language: 'en', image: scan(1) }]);
    expect(detectCardLanguage(capture(scan(1)), { templates: solo }).language).toBe('en');
    // Something that is not this card's panel at all must not become English
    // just because English is the only candidate.
    const unrelated = scan(1);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const i = (y * WIDTH + x) * 4;
        const value = 120 + 100 * Math.sin(x / 7) * Math.cos(y / 11);
        unrelated.data[i] = unrelated.data[i + 1] = unrelated.data[i + 2] = value;
      }
    }
    expect(detectCardLanguage(capture(unrelated), { templates: solo }).language).toBeNull();
  });

  test('the duration comes from the injected clock', () => {
    let t = 100;
    const detection = detectCardLanguage(capture(scan(1)), { templates, now: () => (t += 7) });
    expect(detection.durationMs).toBe(7);
  });
});

describe('decide', () => {
  const table = (scores: Record<string, number>): ScoreTable => ({
    scores,
    bestLanguage: Object.entries(scores).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    orientation: 0,
    inset: 0,
  });

  test('a clear leader is high, a narrower one medium, a tie unknown with the tied set', () => {
    expect(decide(table({ en: 0.9, fr: 0.6 }), DEFAULT_THRESHOLDS)).toMatchObject({
      language: 'en',
      confidence: 'high',
    });
    expect(decide(table({ en: 0.9, fr: 0.78 }), DEFAULT_THRESHOLDS)).toMatchObject({
      language: 'en',
      confidence: 'medium',
    });
    const tie = decide(table({ en: 0.9, it: 0.85, fr: 0.5 }), DEFAULT_THRESHOLDS);
    expect(tie.language).toBeNull();
    expect(tie.ambiguous).toEqual(['en', 'it']);
  });

  test('a leader under the score floor is unknown however clear', () => {
    expect(decide(table({ en: 0.3, fr: 0.0 }), DEFAULT_THRESHOLDS).language).toBeNull();
  });

  test('an empty table is unknown', () => {
    expect(decide(table({}), DEFAULT_THRESHOLDS)).toEqual({ language: null, confidence: 'low', margin: 0 });
  });
});

describe('decideRegions', () => {
  const table = (scores: Record<string, number>): ScoreTable => ({
    scores,
    bestLanguage: Object.entries(scores).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    orientation: 0,
    inset: 0,
  });

  test('a sure band decides by itself, before the panel is consulted', () => {
    const verdict = decideRegions(
      { band: table({ fr: 0.9, en: 0.5 }), panel: table({ fr: 0.7, en: 0.65 }) },
      DEFAULT_THRESHOLDS,
    );
    expect(verdict).toMatchObject({ language: 'fr', confidence: 'high', decidedBy: 'band' });
  });

  test('an unsure band hands over to a sure panel', () => {
    const verdict = decideRegions(
      { band: table({ fr: 0.7, en: 0.65 }), panel: table({ fr: 0.9, en: 0.5 }) },
      DEFAULT_THRESHOLDS,
    );
    expect(verdict).toMatchObject({ language: 'fr', confidence: 'high', decidedBy: 'panel' });
  });

  test('a medium panel decides as it is, whatever the band leans', () => {
    const verdict = decideRegions(
      { band: table({ en: 0.8, fr: 0.72 }), panel: table({ fr: 0.82, en: 0.7 }) },
      DEFAULT_THRESHOLDS,
    );
    expect(verdict).toMatchObject({ language: 'fr', confidence: 'medium', decidedBy: 'panel' });
  });

  test('a medium band never decides alone', () => {
    const verdict = decideRegions(
      { band: table({ fr: 0.85, en: 0.7 }), panel: table({ fr: 0.75, en: 0.7 }) },
      DEFAULT_THRESHOLDS,
    );
    // Panel margin 0.05 is a tie; the fused mean (fr 0.80, en 0.70) leans.
    expect(verdict).toMatchObject({ language: 'fr', confidence: 'medium', decidedBy: 'fused' });
    expect(verdict.table.scores.fr).toBeCloseTo(0.8, 6);
  });

  test('two regions the panel cannot call and the band leans against are a tie', () => {
    const verdict = decideRegions(
      { band: table({ fr: 0.8, en: 0.68 }), panel: table({ en: 0.75, fr: 0.7 }) },
      DEFAULT_THRESHOLDS,
    );
    expect(verdict.language).toBeNull();
    expect(verdict.decidedBy).toBe('fused');
  });

  test('two sure regions that disagree are a tie, not a win for the band', () => {
    const verdict = decideRegions(
      { band: table({ fr: 0.9, en: 0.5 }), panel: table({ en: 0.9, fr: 0.5 }) },
      DEFAULT_THRESHOLDS,
    );
    expect(verdict.language).toBeNull();
    expect(verdict.ambiguous).toEqual(['fr', 'en']);
  });

  test('a card whose band scored nothing is decided on the panel alone', () => {
    const verdict = decideRegions({ band: table({}), panel: table({ fr: 0.8, en: 0.68 }) }, DEFAULT_THRESHOLDS);
    expect(verdict).toMatchObject({ language: 'fr', confidence: 'medium', decidedBy: 'panel' });
  });

  test('fuseTables is the mean per language and keeps a language the other table lacks', () => {
    const fused = fuseTables(table({ en: 0.8, fr: 0.4, de: 0.5 }), table({ en: 0.6, fr: 0.6 }));
    expect(fused.scores).toEqual({ en: 0.7, fr: 0.5, de: 0.5 });
    expect(fused.bestLanguage).toBe('en');
  });
});

describe('scoreRegions', () => {
  test('scores every language in both regions and returns null for an empty template set', () => {
    const templates = templatesFor('1-1', references);
    const tables = scoreRegions(capture(scan(1)), templates)!;
    expect(Object.keys(tables.panel.scores).sort()).toEqual(['de', 'en', 'fr', 'ja']);
    expect(Object.keys(tables.band.scores).sort()).toEqual(['de', 'en', 'fr', 'ja']);
    expect(tables.panel.bestLanguage).toBe('en');
    expect(tables.band.bestLanguage).toBe('en');

    const empty: CardLanguageTemplates = { ...templates, languages: [], profiles: [], bands: [] };
    expect(scoreRegions(capture(scan(1)), empty)).toBeNull();
  });
});
