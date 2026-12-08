import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  manifestKey,
  manifestValue,
  oldVersionSuffix,
  archivePathFor,
  archiveOldVersions,
  restoreArchivedVersion,
  generateCardId,
  processAllCards,
  extractVariantFullImages,
  applyCoconutImageOverrides,
  extractCoconutImages,
  extractFoilMasks,
  getImageExtensions,
} from './download-images';

const RB_URL = 'https://cdn.example.com/cards/3-98_fa03889012345678901234567890123456789012.jpg';

describe('manifestKey', () => {
  test('is imageDir-relative, forward-slashed, .jpg-normalized', () => {
    expect(manifestKey('/img', '/img/cards/en/full/3-98.webp')).toBe('cards/en/full/3-98.jpg');
    expect(manifestKey('/img', '/img/cards/en/full/3-98.jpg')).toBe('cards/en/full/3-98.jpg');
  });

  test('leaves non-jpg/webp extensions alone', () => {
    expect(manifestKey('/img', '/img/sets/en/9.png')).toBe('sets/en/9.png');
  });
});

describe('manifestValue', () => {
  test('is the URL filename', () => {
    expect(manifestValue(RB_URL)).toBe('3-98_fa03889012345678901234567890123456789012.jpg');
  });

  test('falls back to the URL itself when there is no filename segment', () => {
    // '' after the last '/' is falsy -> returns full url
    expect(manifestValue('https://cdn.example.com/')).toBe('https://cdn.example.com/');
  });
});

describe('oldVersionSuffix', () => {
  test('uses the first 8 chars of the embedded RB content SHA-1', () => {
    expect(oldVersionSuffix(RB_URL)).toBe('fa038890');
  });

  test('hashes the URL when no 40-hex content hash is embedded', () => {
    const suffix = oldVersionSuffix('https://cdn.example.com/cards/3-98.jpg');
    expect(suffix).toMatch(/^[0-9a-f]{8}$/);
    expect(suffix).not.toBe('fa038890');
    // Deterministic
    expect(oldVersionSuffix('https://cdn.example.com/cards/3-98.jpg')).toBe(suffix);
  });
});

describe('archivePathFor', () => {
  test('inserts archive after the top-level dir and suffixes the basename', () => {
    expect(archivePathFor('/img', '/img/cards/en/full/3-98.webp', 'fa038890'))
      .toBe('/img/cards/archive/en/full/3-98.fa038890.webp');
  });

  test('works for variant full dirs and jpg files', () => {
    expect(archivePathFor('/img', '/img/cards/fr/full-cold_foil/12-223.jpg', 'deadbeef'))
      .toBe('/img/cards/archive/fr/full-cold_foil/12-223.deadbeef.jpg');
  });

  test('works for sets (different top-level dir)', () => {
    expect(archivePathFor('/img', '/img/sets/en/9.jpg', '12345678'))
      .toBe('/img/sets/archive/en/9.12345678.jpg');
  });
});

describe('archive round-trip', () => {
  function tree() {
    const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lorcana-archive-'));
    const full = path.join(imageDir, 'cards/zh/full/1-1.webp');
    const thumb = path.join(imageDir, 'cards/zh/thumbnail/1-1.webp');
    for (const f of [full, thumb]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `bytes of ${path.basename(path.dirname(f))}`);
    }
    return { imageDir, full, thumb };
  }

  test('a full image and its derived thumbnail come back byte-identical', async () => {
    const { imageDir, full, thumb } = tree();
    const before = [fs.readFileSync(full), fs.readFileSync(thumb)];

    await archiveOldVersions(imageDir, full, '1.png', true);
    expect(fs.existsSync(full)).toBe(false);
    expect(fs.existsSync(thumb)).toBe(false);

    fs.writeFileSync(full, 'the low-res replacement');
    fs.writeFileSync(thumb, 'the low-res replacement');
    await archiveOldVersions(imageDir, full, '1_small.png', true);

    expect(await restoreArchivedVersion(imageDir, full, '1.png', true)).toBe(true);
    expect(fs.readFileSync(full)).toEqual(before[0]!);
    expect(fs.readFileSync(thumb)).toEqual(before[1]!);
    fs.rmSync(imageDir, { recursive: true, force: true });
  });

  test('reports false when that version was never archived', async () => {
    const { imageDir, full } = tree();
    await archiveOldVersions(imageDir, full, '1.png', true);
    expect(await restoreArchivedVersion(imageDir, full, '99.png', true)).toBe(false);
    expect(fs.existsSync(full)).toBe(false);
    fs.rmSync(imageDir, { recursive: true, force: true });
  });

  test('never clobbers a file that is still on disk', async () => {
    const { imageDir, full } = tree();
    await archiveOldVersions(imageDir, full, '1.png', true);
    fs.writeFileSync(full, 'current version');
    expect(await restoreArchivedVersion(imageDir, full, '1.png', true)).toBe(false);
    expect(fs.readFileSync(full, 'utf-8')).toBe('current version');
    fs.rmSync(imageDir, { recursive: true, force: true });
  });

  test('leaves the derived thumbnail alone when the full image did not come back', async () => {
    const { imageDir, full, thumb } = tree();
    await archiveOldVersions(imageDir, full, '1.png', true);
    fs.writeFileSync(full, 'current version');
    await restoreArchivedVersion(imageDir, full, '1.png', true);
    expect(fs.existsSync(thumb)).toBe(false);
    fs.rmSync(imageDir, { recursive: true, force: true });
  });
});

describe('generateCardId', () => {
  test('regular set cards', () => {
    expect(generateCardId('98/204 EN 3')).toBe('3-98');
    expect(generateCardId('1/204 EN 1')).toBe('1-1');
  });

  test('letter-suffixed collector numbers', () => {
    expect(generateCardId('223a/204 EN 3')).toBe('3-223a');
  });

  test('special sets (promo / D23 / multi-letter / letters-only)', () => {
    expect(generateCardId('26/P2 EN 7')).toBe('7-P2-26');
    expect(generateCardId('1/D23 EN 5')).toBe('5-D23-1');
    expect(generateCardId('3/PD1 EN 6')).toBe('6-PD1-3');
    expect(generateCardId('2/DIS EN 8')).toBe('8-DIS-2');
  });

  test('TFC identifiers', () => {
    expect(generateCardId('1TFC EN 12/C1')).toBe('1TFC-C1-12');
  });

  test('quest identifiers', () => {
    expect(generateCardId('14/28 EN Q1')).toBe('Q1-14');
    expect(generateCardId('3a/28 EN Q2')).toBe('Q2-3a');
  });

  test('Vaiana special case only applies to exact identifier + name', () => {
    expect(generateCardId('26/P2 EN 7', 'Vaiana')).toBe('7-P2-26-V');
    expect(generateCardId('26/P2 EN 7', 'Moana')).toBe('7-P2-26');
    expect(generateCardId('27/P2 EN 7', 'Vaiana')).toBe('7-P2-27');
  });

  test('throws on invalid identifiers', () => {
    expect(() => generateCardId('')).toThrow('Invalid card identifier format');
    expect(() => generateCardId('garbage')).toThrow('Invalid card identifier format');
  });
});

describe('processAllCards', () => {
  test('flattens all card type arrays and maps image urls', () => {
    const data = {
      cards: {
        characters: [
          {
            card_identifier: '98/204 EN 3',
            name: 'Card A',
            thumbnail_url: 'https://cdn/thumb-a.jpg',
            variants: [{ detail_image_url: 'https://cdn/full-a.jpg' }],
          },
        ],
        actions: [
          {
            card_identifier: '99/204 EN 3',
            name: 'Card B',
            // no variants, no thumbnail
          },
        ],
        items: 'not-an-array',
      },
    };
    const cards = processAllCards(data);
    expect(cards).toEqual([
      { id: '3-98', image_url: 'https://cdn/full-a.jpg', image_small_url: 'https://cdn/thumb-a.jpg' },
      { id: '3-99', image_url: '', image_small_url: '' },
    ]);
  });

  test('skips cards with invalid identifiers instead of throwing', () => {
    const data = { cards: { characters: [{ card_identifier: 'garbage', name: 'Bad' }] } };
    expect(processAllCards(data)).toEqual([]);
  });
});

describe('extractVariantFullImages', () => {
  const makeCard = (variants: any[]) => ({
    cards: { characters: [{ card_identifier: '223/204 EN 12', name: 'Snow White', variants }] },
  });

  test('emits one entry per non-base foil variant with a differing detail url', () => {
    const out = extractVariantFullImages(makeCard([
      { detail_image_url: 'https://cdn/base.jpg', foil_type: 'None' },
      { detail_image_url: 'https://cdn/cold.jpg', foil_type: 'ColdFoil' },
      { detail_image_url: 'https://cdn/textured.jpg', foil_type: 'TexturedColdFoil' },
    ]));
    expect(out).toEqual([
      { cardId: '12-223', variant: 'cold_foil', url: 'https://cdn/cold.jpg' },
      { cardId: '12-223', variant: 'textured_cold_foil', url: 'https://cdn/textured.jpg' },
    ]);
  });

  test('skips variants with same url as base, foil_type None, or missing url', () => {
    const out = extractVariantFullImages(makeCard([
      { detail_image_url: 'https://cdn/base.jpg' },
      { detail_image_url: 'https://cdn/base.jpg', foil_type: 'ColdFoil' }, // same as base
      { detail_image_url: 'https://cdn/x.jpg', foil_type: 'None' },        // None
      { foil_type: 'ColdFoil' },                                           // no url
    ]));
    expect(out).toEqual([]);
  });

  test('skips cards with fewer than 2 variants or no base url', () => {
    expect(extractVariantFullImages(makeCard([{ detail_image_url: 'https://cdn/only.jpg' }]))).toEqual([]);
    expect(extractVariantFullImages(makeCard([
      { foil_type: 'None' },
      { detail_image_url: 'https://cdn/cold.jpg', foil_type: 'ColdFoil' },
    ]))).toEqual([]);
  });
});

describe('extractFoilMasks', () => {
  test('takes the first foil variant with a mask, once per card id', () => {
    const data = {
      cards: {
        characters: [
          {
            card_identifier: '98/204 EN 3',
            name: 'A',
            variants: [
              { foil_type: 'None' },
              { foil_type: 'ColdFoil', foil_mask_url: 'https://cdn/mask.jpg', foil_top_layer_mask_url: 'https://cdn/top.jpg' },
              { foil_type: 'ColdFoil', foil_mask_url: 'https://cdn/mask2.jpg' },
            ],
          },
          // Same identifier again (API duplicate) — must be deduped
          {
            card_identifier: '98/204 EN 3',
            name: 'A',
            variants: [{ foil_type: 'ColdFoil', foil_mask_url: 'https://cdn/mask-dup.jpg' }],
          },
        ],
      },
    };
    expect(extractFoilMasks(data)).toEqual([
      { cardId: '3-98', maskUrl: 'https://cdn/mask.jpg', topMaskUrl: 'https://cdn/top.jpg' },
    ]);
  });

  test('topMaskUrl is null when absent', () => {
    const data = {
      cards: {
        items: [{
          card_identifier: '1/204 EN 1',
          variants: [{ foil_type: 'ColdFoil', foil_mask_url: 'https://cdn/m.jpg' }],
        }],
      },
    };
    expect(extractFoilMasks(data)).toEqual([
      { cardId: '1-1', maskUrl: 'https://cdn/m.jpg', topMaskUrl: null },
    ]);
  });
});

describe('extractCoconutImages', () => {
  test('parses the three asset kinds and dedup hash from filenames', () => {
    const data = {
      coconut_cards: [{
        card_detail_url: 'https://cdn/coconut/001_aabbccdd.jpg',
        card_thumbnail_url: 'https://cdn/coconut/001_eeff0011.jpg',
        settings_thumbnail_url: 'https://cdn/coconut/001_22334455.jpg',
      }],
    };
    expect(extractCoconutImages(data)).toEqual([{
      id: 'coconut-001',
      assets: [
        { kind: 'full', url: 'https://cdn/coconut/001_aabbccdd.jpg', hash: 'aabbccdd' },
        { kind: 'thumbnail', url: 'https://cdn/coconut/001_eeff0011.jpg', hash: 'eeff0011' },
        { kind: 'settings', url: 'https://cdn/coconut/001_22334455.jpg', hash: '22334455' },
      ],
    }]);
  });

  test('skips non-http urls and unexpected filenames; drops entries with no assets', () => {
    const data = {
      coconut_cards: [
        { card_detail_url: 'not-a-url', card_thumbnail_url: 'https://cdn/whatever.jpg' },
        { card_detail_url: 'https://cdn/002_0123abcd.jpg' },
      ],
    };
    expect(extractCoconutImages(data)).toEqual([{
      id: 'coconut-002',
      assets: [{ kind: 'full', url: 'https://cdn/002_0123abcd.jpg', hash: '0123abcd' }],
    }]);
  });

  test('returns [] when coconut_cards is missing or not an array', () => {
    expect(extractCoconutImages({})).toEqual([]);
    expect(extractCoconutImages(null)).toEqual([]);
    expect(extractCoconutImages({ coconut_cards: 'nope' })).toEqual([]);
  });
});

describe('getImageExtensions', () => {
  test('maps format to extensions', () => {
    expect(getImageExtensions('jpg')).toEqual(['.jpg']);
    expect(getImageExtensions('webp')).toEqual(['.webp']);
    expect(getImageExtensions('both')).toEqual(['.jpg', '.webp']);
  });
});

describe('applyCoconutImageOverrides', () => {
  const catalog = () => [{
    id: 'coconut-017',
    assets: [
      { kind: 'full' as const, url: 'https://cdn/017_aaaa.jpg', hash: 'aaaa' },
      { kind: 'thumbnail' as const, url: 'https://cdn/017_bbbb.jpg', hash: 'bbbb' },
      { kind: 'settings' as const, url: 'https://cdn/017_cccc.jpg', hash: 'cccc' },
    ],
  }];
  const overrides = {
    '017': { replaces: '017_aaaa.jpg', files: { full: '017_1111.jpg', thumbnail: '017_2222.jpg' } },
  };

  test('swaps listed kinds for local files while the catalog serves the replaced image', () => {
    const entries = catalog();
    const result = applyCoconutImageOverrides(entries, overrides, '/src-img');
    expect(result).toEqual({ applied: ['017'], stale: [] });
    const [full, thumb, settings] = entries[0]!.assets;
    expect(full!.url).toBe('file:///src-img/coconut/en/full/017_1111.jpg');
    expect(thumb!.url).toBe('file:///src-img/coconut/en/thumbnail/017_2222.jpg');
    expect(settings!.url).toBe('https://cdn/017_cccc.jpg'); // no file → catalog image
    // dedup hash stays the catalog's so other locales still collapse onto EN
    expect(full!.hash).toBe('aaaa');
    // manifest value keeps the catalog naming → a new ?v= tag and a normal archive
    expect(manifestValue(full!.url)).toBe('017_1111.jpg');
  });

  test('stops applying (and reports stale) once the catalog serves a new image', () => {
    const entries = catalog();
    entries[0]!.assets[0]!.url = 'https://cdn/017_dddd.jpg';
    const result = applyCoconutImageOverrides(entries, overrides, '/src-img');
    expect(result).toEqual({ applied: [], stale: ['017'] });
    expect(entries[0]!.assets[0]!.url).toBe('https://cdn/017_dddd.jpg');
  });
})
