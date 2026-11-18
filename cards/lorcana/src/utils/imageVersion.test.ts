import { describe, expect, test } from 'bun:test';
import {
  imageVersionTag,
  manifestKeysForImagePath,
  stampImageVersions,
  versionedImagePath,
} from './imageVersion';

const manifest = {
  'cards/en/full/14-59.jpg': '59_aaaa.jpg',
  'cards/en/foil-masks/14-59.jpg': '59_bbbb.jpg',
  'cards/en/full-silver/13-74.jpg': '74_cccc.jpg',
  'cards/en/coconut/full/coconut-001.jpg': '001_dddd.jpg',
  'cards/en/coconut/thumbnail/coconut-001.jpg': '001_eeee.jpg',
};

describe('imageVersionTag', () => {
  test('is 8 hex chars and changes with the source', () => {
    expect(imageVersionTag('59_aaaa.jpg')).toMatch(/^[0-9a-f]{8}$/);
    expect(imageVersionTag('59_aaaa.jpg')).not.toBe(imageVersionTag('59_aaab.jpg'));
    expect(imageVersionTag('59_aaaa.jpg')).toBe(imageVersionTag('59_aaaa.jpg'));
  });
});

describe('manifestKeysForImagePath', () => {
  test('maps a card image path to its manifest key', () => {
    expect(manifestKeysForImagePath('/lorcana/images/cards/en/full/14-59.webp')).toEqual(['cards/en/full/14-59.jpg']);
  });
  test('thumbnails fall back to the full image they derive from', () => {
    expect(manifestKeysForImagePath('/lorcana/images/cards/en/thumbnail/14-59.webp')).toEqual([
      'cards/en/thumbnail/14-59.jpg',
      'cards/en/full/14-59.jpg',
    ]);
    expect(manifestKeysForImagePath('/lorcana/images/cards/en/thumbnail-silver/13-74.webp')).toEqual([
      'cards/en/thumbnail-silver/13-74.jpg',
      'cards/en/full-silver/13-74.jpg',
    ]);
  });
  test('ignores non-card paths', () => {
    expect(manifestKeysForImagePath('/lorcana/images/card-back.webp')).toEqual([]);
    expect(manifestKeysForImagePath('https://cdn/x.webp')).toEqual([]);
    expect(manifestKeysForImagePath('')).toEqual([]);
  });
});

describe('versionedImagePath', () => {
  const tag = imageVersionTag('59_aaaa.jpg');

  test('appends ?v= for a known image', () => {
    expect(versionedImagePath('/lorcana/images/cards/en/full/14-59.webp', manifest)).toBe(
      `/lorcana/images/cards/en/full/14-59.webp?v=${tag}`,
    );
  });
  test('thumbnail shares the full image version, foil mask has its own', () => {
    expect(versionedImagePath('/lorcana/images/cards/en/thumbnail/14-59.webp', manifest)).toBe(
      `/lorcana/images/cards/en/thumbnail/14-59.webp?v=${tag}`,
    );
    expect(versionedImagePath('/lorcana/images/cards/en/foil-masks/14-59.webp', manifest)).toBe(
      `/lorcana/images/cards/en/foil-masks/14-59.webp?v=${imageVersionTag('59_bbbb.jpg')}`,
    );
  });
  test('coconut thumbnails use their own manifest entry', () => {
    expect(versionedImagePath('/lorcana/images/cards/en/coconut/thumbnail/coconut-001.webp', manifest)).toBe(
      `/lorcana/images/cards/en/coconut/thumbnail/coconut-001.webp?v=${imageVersionTag('001_eeee.jpg')}`,
    );
  });
  test('is idempotent (re-stamps a stale ?v=)', () => {
    expect(versionedImagePath('/lorcana/images/cards/en/full/14-59.webp?v=deadbeef', manifest)).toBe(
      `/lorcana/images/cards/en/full/14-59.webp?v=${tag}`,
    );
  });
  test('leaves unknown images, empty paths and a missing manifest alone', () => {
    expect(versionedImagePath('/lorcana/images/cards/en/full/99-1.webp', manifest)).toBe(
      '/lorcana/images/cards/en/full/99-1.webp',
    );
    expect(versionedImagePath('', manifest)).toBe('');
    expect(versionedImagePath('/lorcana/images/cards/en/full/14-59.webp', null)).toBe(
      '/lorcana/images/cards/en/full/14-59.webp',
    );
  });
});

describe('stampImageVersions', () => {
  test('stamps every image field of every translation, including variants', () => {
    const cards = [
      {
        translations: {
          en: {
            image_url: '/lorcana/images/cards/en/full/14-59.webp',
            image_small_url: '/lorcana/images/cards/en/thumbnail/14-59.webp',
            foil_mask_url: '/lorcana/images/cards/en/foil-masks/14-59.webp',
            foil_top_layer_mask_url: null,
            variant_images: {
              silver: {
                image_url: '/lorcana/images/cards/en/full-silver/13-74.webp',
                image_small_url: '/lorcana/images/cards/en/thumbnail-silver/13-74.webp',
              },
            },
          },
          fr: { image_url: '/lorcana/images/cards/fr/full/14-59.webp', image_small_url: '' },
          ja: undefined,
        },
      },
    ];
    expect(stampImageVersions(cards, manifest)).toBe(5);
    const en = cards[0].translations.en;
    expect(en.image_url).toContain('?v=');
    expect(en.image_small_url).toContain('?v=');
    expect(en.foil_mask_url).toContain('?v=');
    expect(en.foil_top_layer_mask_url).toBeNull();
    expect(en.variant_images.silver.image_url).toContain('?v=');
    expect(en.variant_images.silver.image_small_url).toContain('?v=');
    // fr has no manifest entry → untouched
    expect(cards[0].translations.fr.image_url).toBe('/lorcana/images/cards/fr/full/14-59.webp');
    expect(cards[0].translations.fr.image_small_url).toBe('');
  });
  test('no manifest → no-op', () => {
    const cards = [{ translations: { en: { image_url: '/lorcana/images/cards/en/full/14-59.webp' } } }];
    expect(stampImageVersions(cards, null)).toBe(0);
    expect(cards[0].translations.en.image_url).toBe('/lorcana/images/cards/en/full/14-59.webp');
  });
});
