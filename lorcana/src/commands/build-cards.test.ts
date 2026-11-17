import { describe, expect, test } from 'bun:test';
import {
  generateCardId,
  generateSortOrder,
  convertFoilTypeToSnakeCase,
  extractVariants,
  extractFoilInfo,
  hasFoilMask,
  hasFoilTopLayerMask,
  extractVariantImagesByLanguage,
  splitIyingdiRulesAndFlavor,
  normalizeIyingdiRulesText,
  containsGameMechanics,
  mergeZhSources,
  checkTranslationCoverage,
  coconutNameKey,
  coconutNumberFromUrl,
  processCardClones,
  applyCardOverrides,
  applyCardErrata,
  backfillMissingFoilVariants,
  normalizeFranchises,
  generateFranchisesData,
  generateArtistsData,
  generateDynamicConfigData,
  generateVariantTypesData,
  transformSetImageToLocalPath,
  mergeExternalTranslations,
  validateExternalTranslations,
  createBuildCommand,
  type ProcessedCard,
} from './build-cards';

function makeCard(overrides: Partial<ProcessedCard> = {}): ProcessedCard {
  return {
    id: '1-1',
    full_id: '1/204 EN 1',
    sort_number: 100000100,
    set_rotation_state: 'Legal',
    cost: 1,
    type: 'character',
    colors: ['amber'],
    ink: true,
    rarity: 'common',
    expansions: ['set1'],
    franchises: [],
    abilities: [],
    subtypes: [],
    variants: ['regular'],
    foil: null,
    cardmarket: {},
    tcgplayer: {},
    base64_thumbnail: null,
    translations: {
      en: {
        name: 'Ariel',
        title: 'On Human Legs',
        rules_text: '',
        flavor_text: '',
        image_url: '/lorcana/images/cards/en/full/1-1.webp',
        image_small_url: '/lorcana/images/cards/en/thumbnail/1-1.webp',
        foil_mask_url: null,
        foil_top_layer_mask_url: null,
      },
    },
    ...overrides,
  };
}

describe('generateCardId', () => {
  test('TFC format', () => {
    expect(generateCardId({ card_identifier: '1TFC EN 2/P1' })).toBe('1TFC-P1-2');
  });
  test('quest card', () => {
    expect(generateCardId({ card_identifier: '1/31 EN Q1' })).toBe('Q1-1');
  });
  test('regular card', () => {
    expect(generateCardId({ card_identifier: '1/204 EN 1' })).toBe('1-1');
  });
  test('card with letter variant', () => {
    expect(generateCardId({ card_identifier: '4a/204 EN 3' })).toBe('3-4a');
  });
  test('promo card', () => {
    expect(generateCardId({ card_identifier: '8/P1 EN 1' })).toBe('1-P1-8');
  });
  test('promo card with uppercase suffix', () => {
    expect(generateCardId({ card_identifier: '24A/P2 EN 7' })).toBe('7-P2-24A');
  });
  test('special set (D23)', () => {
    expect(generateCardId({ card_identifier: '1/D23 EN 1' })).toBe('1-D23-1');
  });
  test('letters-only special set (DIS)', () => {
    expect(generateCardId({ card_identifier: '1/DIS EN 4' })).toBe('4-DIS-1');
  });
  test('multi-letter special set with number (PD1)', () => {
    expect(generateCardId({ card_identifier: '2/PD1 EN 6' })).toBe('6-PD1-2');
  });
  test('Vaiana English promo variant gets -V suffix', () => {
    expect(generateCardId({ card_identifier: '26/P2 EN 7', name: 'Vaiana' })).toBe('7-P2-26-V');
  });
  test('same identifier without Vaiana name has no suffix', () => {
    expect(generateCardId({ card_identifier: '26/P2 EN 7', name: 'Moana' })).toBe('7-P2-26');
  });
  test('falls back to culture_invariant_id when unparseable', () => {
    expect(generateCardId({ card_identifier: 'garbage', culture_invariant_id: 42 })).toBe('42');
  });
  test('falls back to "unknown" when nothing to go on', () => {
    expect(generateCardId({ card_identifier: '' })).toBe('unknown');
  });
});

describe('generateSortOrder', () => {
  test('regular card: set * 1e8 + cardNum * 100', () => {
    expect(generateSortOrder('3-4')).toBe(300_000_400);
  });
  test('letter variant adds suffix code', () => {
    expect(generateSortOrder('3-4a')).toBe(300_000_401);
  });
  test('standalone special set (quest)', () => {
    // 99e8 + Q(17)*1e7 + 1*1e5 + 1*100
    expect(generateSortOrder('Q1-1')).toBe(10_070_100_100);
  });
  test('promo inside set with card suffix', () => {
    // 7e8 + P(16)*1e6 + 2*1e5 + 24*100 + A(1)
    expect(generateSortOrder('7-P2-24A')).toBe(716_202_401);
  });
  test('4-part variant sorts after its 3-part sibling', () => {
    // base 716_202_600 + 0 + V(22) + 50
    expect(generateSortOrder('7-P2-26-V')).toBe(716_202_672);
    expect(generateSortOrder('7-P2-26-V')).toBeGreaterThan(generateSortOrder('7-P2-26'));
  });
  test('fallback is deterministic and lands in the high band', () => {
    const a = generateSortOrder('weird!!id');
    expect(a).toBe(generateSortOrder('weird!!id'));
    expect(a).toBeGreaterThanOrEqual(99_999_999_000);
  });
});

describe('convertFoilTypeToSnakeCase', () => {
  test('PascalCase to snake_case', () => {
    expect(convertFoilTypeToSnakeCase('RainbowPillars')).toBe('rainbow_pillars');
  });
  test('single word', () => {
    expect(convertFoilTypeToSnakeCase('Silver')).toBe('silver');
  });
});

describe('extractVariants', () => {
  test('regular variant without foil', () => {
    expect(extractVariants([{ variant_id: 'Regular', foil_type: 'None' }])).toEqual(['regular']);
  });
  test('regular variant WITH foil type becomes foil-only', () => {
    expect(extractVariants([{ variant_id: 'Regular', foil_type: 'Silver' }])).toEqual(['silver']);
  });
  test('Foiled variant implies regular exists too', () => {
    expect(extractVariants([
      { variant_id: 'Regular', foil_type: 'None' },
      { variant_id: 'Foiled', foil_type: 'Silver' },
    ])).toEqual(['regular', 'silver']);
  });
  test('enchanted rarity never includes regular', () => {
    expect(extractVariants([
      { variant_id: 'Regular', foil_type: 'None' },
      { variant_id: 'Foiled', foil_type: 'Magma' },
    ], 'enchanted')).toEqual(['magma']);
  });
  test('enchanted with no foils falls back to regular', () => {
    expect(extractVariants([{ variant_id: 'Regular', foil_type: 'None' }], 'enchanted')).toEqual(['regular']);
  });
  test('empty input falls back to regular', () => {
    expect(extractVariants([])).toEqual(['regular']);
  });
  test('deduplicates foil variants', () => {
    expect(extractVariants([
      { variant_id: 'Foiled', foil_type: 'Silver' },
      { variant_id: 'StarterFoil', foil_type: 'Silver' },
    ])).toEqual(['regular', 'silver']);
  });
});

describe('extractFoilInfo', () => {
  test('requires a foil_mask_url', () => {
    expect(extractFoilInfo([{ foil_type: 'Silver' }])).toBeNull();
    expect(extractFoilInfo([{ foil_type: 'Silver', foil_mask_url: 'x' }])).toEqual({ type: 'Silver' });
  });
  test('ignores None foil types', () => {
    expect(extractFoilInfo([{ foil_type: 'None', foil_mask_url: 'x' }])).toBeNull();
  });
});

describe('foil mask predicates', () => {
  test('hasFoilMask', () => {
    expect(hasFoilMask([{ foil_type: 'Silver', foil_mask_url: 'u' }])).toBe(true);
    expect(hasFoilMask([{ foil_type: 'None', foil_mask_url: 'u' }])).toBe(false);
    expect(hasFoilMask([])).toBe(false);
  });
  test('hasFoilTopLayerMask', () => {
    expect(hasFoilTopLayerMask([{ foil_type: 'Silver', foil_top_layer_mask_url: 'u' }])).toBe(true);
    expect(hasFoilTopLayerMask([{ foil_type: 'Silver' }])).toBe(false);
  });
});

describe('extractVariantImagesByLanguage', () => {
  test('returns null when fewer than 2 variants', () => {
    expect(extractVariantImagesByLanguage([{ detail_image_url: 'a' }], 'en', '1-1')).toBeNull();
  });
  test('returns null when all variants share the base image', () => {
    expect(extractVariantImagesByLanguage([
      { detail_image_url: 'a' },
      { foil_type: 'Silver', detail_image_url: 'a' },
    ], 'en', '1-1')).toBeNull();
  });
  test('maps distinct foil images to local variant paths', () => {
    expect(extractVariantImagesByLanguage([
      { detail_image_url: 'a' },
      { foil_type: 'Silver', detail_image_url: 'b' },
    ], 'de', '12-3')).toEqual({
      silver: {
        image_url: '/lorcana/images/cards/de/full-silver/12-3.webp',
        image_small_url: '/lorcana/images/cards/de/thumbnail-silver/12-3.webp',
      },
    });
  });
});

describe('splitIyingdiRulesAndFlavor', () => {
  test('splits rules and trailing quoted flavor', () => {
    const r = splitIyingdiRulesAndFlavor('每当此角色探险时，抽一张牌。\n\n“为了大海！”');
    expect(r.rules).toContain('每当此角色探险时');
    expect(r.flavor).toBe('“为了大海！”');
  });
  test('handles reversed order (flavor first)', () => {
    const r = splitIyingdiRulesAndFlavor('“为了大海！”\n\n每当此角色探险时，抽一张牌。');
    expect(r.rules).toContain('每当此角色探险时');
    expect(r.flavor).toBe('“为了大海！”');
  });
  test('lone quoted text becomes flavor only', () => {
    const r = splitIyingdiRulesAndFlavor('“为了大海！”');
    expect(r.rules).toBe('');
    expect(r.flavor).toBe('“为了大海！”');
  });
  test('plain text stays rules', () => {
    const r = splitIyingdiRulesAndFlavor('每当此角色探险时，抽一张牌。');
    expect(r.rules).toContain('每当此角色探险时');
    expect(r.flavor).toBe('');
  });
  test('empty input', () => {
    expect(splitIyingdiRulesAndFlavor('')).toEqual({ rules: '', flavor: '' });
  });
});

describe('normalizeIyingdiRulesText', () => {
  test('wraps keyword followed by parenthetical', () => {
    expect(normalizeIyingdiRulesText('辅助（每当此角色探险时……）')).toBe('<辅助>（每当此角色探险时……）');
  });
  test('converts stat words to tokens', () => {
    expect(normalizeIyingdiRulesText('+1 力量')).toBe('+1 {S}');
  });
  test('converts N费 to ink token but not 费用', () => {
    expect(normalizeIyingdiRulesText('支付 2费')).toBe('支付 2 {I}');
    expect(normalizeIyingdiRulesText('降低费用')).toBe('降低费用');
  });
  test('does not double-wrap already-wrapped keywords', () => {
    expect(normalizeIyingdiRulesText('<辅助>（说明）')).toBe('<辅助>（说明）');
  });
});

describe('containsGameMechanics', () => {
  test('detects ability markers, tokens and keyword parentheticals', () => {
    expect(containsGameMechanics('\\Grasping Trunk\\ Gain lore.')).toBe(true);
    expect(containsGameMechanics('Pay {I} to draw.')).toBe(true);
    expect(containsGameMechanics('<Rush> (They can challenge right away.)')).toBe(true);
    expect(containsGameMechanics('Just some flavor text.')).toBe(false);
    expect(containsGameMechanics('')).toBe(false);
  });
});

describe('mergeZhSources', () => {
  const yanto = [{
    card_id: '1-1', name: 'Y名', title: 'Y题', rules_text: '<辅助>（说明）',
    flavor_text: 'Y味', image_url: 'y.jpg', image_small_url: 'ys.jpg',
  }];
  const iyingdi = [{
    card_id: '1-1', name: 'I名', title: 'I题', rules_text: '辅助（说明）\n\n“引言”',
    flavor_text: '', image_url: 'i.jpg', image_small_url: 'is.jpg',
  }];

  test('prefers iyingdi images/names but Yantootech rules', () => {
    const merged = mergeZhSources(yanto as any, iyingdi as any);
    expect(merged).toHaveLength(1);
    const c = merged[0];
    expect(c.name).toBe('I名');
    expect(c.image_url).toBe('i.jpg');
    expect(c.rules_text).toBe('<辅助>（说明）');
    expect(c.flavor_text).toBe('Y味');
    expect(c.fallback_rules_text).toBe('<辅助>（说明）'); // normalized iyingdi rules
    expect(c.fallback_flavor_text).toBe('“引言”');
  });
  test('yantootech-only passes through', () => {
    const merged = mergeZhSources(yanto as any, null);
    expect(merged[0].name).toBe('Y名');
  });
  test('iyingdi-only fills rules from split', () => {
    const merged = mergeZhSources(null, iyingdi as any);
    expect(merged[0].rules_text).toBe('<辅助>（说明）');
    expect(merged[0].flavor_text).toBe('“引言”');
  });
});

describe('coconut helpers', () => {
  test('coconutNameKey strips soft hyphens, quotes and case', () => {
    expect(coconutNameKey('Poca­hontas', '“Free Spirit”')).toBe(coconutNameKey('Pocahontas', 'Free Spirit'));
  });
  test('coconutNumberFromUrl extracts the 3-digit prefix', () => {
    expect(coconutNumberFromUrl('https://cdn/x/002_abcdef.jpg')).toBe('002');
    expect(coconutNumberFromUrl('https://cdn/x/no-prefix.jpg')).toBeNull();
  });
});

describe('processCardClones', () => {
  test('clones a card with new id, variants, rarity and image paths', () => {
    const source = makeCard({
      id: '1-1',
      translations: {
        en: {
          name: 'Ariel', title: 'On Human Legs', rules_text: '', flavor_text: '',
          image_url: '/lorcana/images/cards/en/full/1-1.webp',
          image_small_url: '/lorcana/images/cards/en/thumbnail/1-1.webp',
          foil_mask_url: '/lorcana/images/cards/en/foil-masks/1-1.webp',
          foil_top_layer_mask_url: null,
        },
      },
    });
    const { clonedCards, collisionWarnings } = processCardClones([source], [{
      cloneFrom: '1-1',
      identifier: '5/P9 EN 2',
      variants: ['regular', 'silver'],
      rarity: 'special',
      images: {},
    }]);
    expect(collisionWarnings).toEqual([]);
    expect(clonedCards).toHaveLength(1);
    const clone = clonedCards[0];
    expect(clone.id).toBe('2-P9-5');
    expect(clone.full_id).toBe('5/P9 EN 2');
    expect(clone.variants).toEqual(['regular', 'silver']);
    expect(clone.rarity).toBe('special');
    expect(clone.sort_number).toBe(generateSortOrder('2-P9-5'));
    expect(clone.translations.en.image_url).toBe('/lorcana/images/cards/en/full/2-P9-5.webp');
    expect(clone.translations.en.foil_mask_url).toBe('/lorcana/images/cards/en/foil-masks/2-P9-5.webp');
  });

  test('supports @lang image fallback syntax', () => {
    const source = makeCard();
    source.translations.de = { ...source.translations.en, name: 'Arielle' };
    const { clonedCards } = processCardClones([source], [{
      cloneFrom: '1-1',
      identifier: '5/P9 EN 2',
      variants: ['regular'],
      rarity: 'common',
      images: { de: '@en' },
    }]);
    expect(clonedCards[0].translations.de.image_url).toBe('/lorcana/images/cards/en/full/2-P9-5.webp');
    expect(clonedCards[0].translations.en.image_url).toBe('/lorcana/images/cards/en/full/2-P9-5.webp');
  });

  test('skips clones whose generated id collides with an API card', () => {
    const source = makeCard({ id: '1-1' });
    const collider = makeCard({ id: '2-P9-5', full_id: '5/P9 EN 2' });
    const { clonedCards, collisionWarnings } = processCardClones([source, collider], [{
      cloneFrom: '1-1',
      identifier: '5/P9 EN 2',
      variants: ['regular'],
      rarity: 'common',
      images: {},
    }]);
    expect(clonedCards).toEqual([]);
    expect(collisionWarnings).toHaveLength(1);
    expect(collisionWarnings[0]).toContain('collides with existing API card "2-P9-5"');
  });

  test('skips clones whose source is missing', () => {
    const { clonedCards, collisionWarnings } = processCardClones([], [{
      cloneFrom: 'nope', identifier: '5/P9 EN 2', variants: [], rarity: 'common', images: {},
    }]);
    expect(clonedCards).toEqual([]);
    expect(collisionWarnings).toEqual([]);
  });
});

describe('applyCardOverrides', () => {
  test('merges override fields and counts affected cards', () => {
    const cards = [makeCard({ id: '1-1' }), makeCard({ id: '1-2', full_id: 'x' })];
    const count = applyCardOverrides(cards, { '1-1': { rarity: 'legendary' } });
    expect(count).toBe(1);
    expect(cards[0].rarity).toBe('legendary');
    expect(cards[1].rarity).toBe('common');
  });
});

describe('applyCardErrata', () => {
  const erratum = {
    cards: ['14-134'],
    source: 'SN14 14-134 errata',
    texts: { en: { printed: 'as a card in your discard', corrected: 'as another card in your discard' } },
  };
  const withRules = (rules: string) => {
    const card = makeCard({ id: '14-134' });
    card.translations = { en: { ...card.translations.en, rules_text: rules } };
    return card;
  };

  test('patches the printed wording', () => {
    const card = withRules('if it has the same name as a card in your discard, ready');
    const result = applyCardErrata([card], [erratum]);
    expect(card.translations.en.rules_text).toBe('if it has the same name as another card in your discard, ready');
    expect(result).toEqual({ applied: ['14-134/en'], upstream: [], missing: [] });
  });
  test('drops out once upstream carries the corrected text', () => {
    const card = withRules('if it has the same name as another card in your discard, ready');
    const result = applyCardErrata([card], [erratum]);
    expect(card.translations.en.rules_text).toBe('if it has the same name as another card in your discard, ready');
    expect(result).toEqual({ applied: [], upstream: ['14-134/en'], missing: [] });
  });
  test('reports a reworded text or an absent card/language instead of guessing', () => {
    const card = withRules('something else entirely');
    const result = applyCardErrata([card], [{ ...erratum, cards: ['14-134', '99-1'] }]);
    expect(card.translations.en.rules_text).toBe('something else entirely');
    expect(result.missing).toEqual(['14-134/en', '99-1/en']);
  });
});

describe('backfillMissingFoilVariants', () => {
  test('infers the dominant sibling foil type', () => {
    const sibling = makeCard({ id: '13-1', foil: { type: 'Silver' }, variants: ['regular', 'silver'], expansions: ['set13'] });
    const missing = makeCard({ id: '13-205', full_id: 'a', variants: ['regular'], expansions: ['set13'] });
    const count = backfillMissingFoilVariants([sibling, missing]);
    expect(count).toBe(1);
    expect(missing.variants).toEqual(['regular', 'silver']);
    expect(missing.foil).toEqual({ type: 'Silver' });
  });
  test('leaves special rarity and already-foiled cards alone', () => {
    const special = makeCard({ id: '13-2', full_id: 'b', rarity: 'special', variants: ['regular'], expansions: ['set13'] });
    const foiled = makeCard({ id: '13-3', full_id: 'c', variants: ['regular', 'silver'], foil: { type: 'Silver' }, expansions: ['set13'] });
    expect(backfillMissingFoilVariants([special, foiled])).toBe(0);
    expect(special.variants).toEqual(['regular']);
  });
  test('no sibling to infer from leaves card regular-only', () => {
    const missing = makeCard({ id: '13-205', variants: ['regular'], expansions: ['set13'] });
    expect(backfillMissingFoilVariants([missing])).toBe(0);
    expect(missing.variants).toEqual(['regular']);
  });
});

describe('normalizeFranchises', () => {
  test('maps Moana/Vaiana and Zootopia variants to merged names', () => {
    const card = makeCard({ franchises: ['Moana', 'Zootropolis', 'Aladdin'] });
    normalizeFranchises([card]);
    expect(card.franchises).toEqual(['Vaiana / Moana', 'Zootopia / Zootropolis', 'Aladdin']);
  });
});

describe('data generation', () => {
  test('generateFranchisesData dedupes by name', () => {
    const cards = [makeCard({ franchises: ['Aladdin', 'Mulan'] }), makeCard({ id: 'x', full_id: 'y', franchises: ['Aladdin'] })];
    expect(Object.keys(generateFranchisesData(cards)).sort()).toEqual(['Aladdin', 'Mulan']);
  });

  test('generateArtistsData splits multi-artist authors', () => {
    const cards = [makeCard({ author: 'Alice / Bob' } as any), makeCard({ id: 'x', full_id: 'y', author: 'Alice' } as any)];
    expect(Object.keys(generateArtistsData(cards)).sort()).toEqual(['Alice', 'Bob']);
  });

  test('generateDynamicConfigData capitalizes types and rarities', () => {
    const cards = [
      makeCard({ type: 'character', rarity: 'super_rare', abilities: ['Rush'], subtypes: ['Princess'], author: 'Alice / Bob' } as any),
      makeCard({ id: 'x', full_id: 'y', type: 'action', rarity: 'common' }),
    ];
    const config = generateDynamicConfigData(cards);
    expect(config.cardTypes).toEqual(['Action', 'Character']);
    expect(config.rarities).toEqual(['Common', 'Super Rare']);
    expect(config.abilities).toEqual(['Rush']);
    expect(config.subtypes).toEqual(['Princess']);
    expect(config.artists).toEqual(['Alice', 'Bob']);
    expect(config.totalCards).toBe(2);
  });

  test('generateVariantTypesData uses the known map and formats unknown variants', () => {
    const cards = [makeCard({ variants: ['regular', 'rainbow_pillars', 'mystery_foil'] })];
    const types = generateVariantTypesData(cards);
    expect(types.map(t => t.id)).toEqual(['mystery_foil', 'rainbow_pillars', 'regular']);
    expect(types.find(t => t.id === 'rainbow_pillars')!.name).toBe('Rainbow Pillars');
    expect(types.find(t => t.id === 'mystery_foil')).toEqual({
      id: 'mystery_foil',
      name: 'Mystery Foil',
      description: 'Special foil treatment: Mystery Foil',
    });
  });
});

describe('transformSetImageToLocalPath', () => {
  test('valid external URL becomes local set path', () => {
    expect(transformSetImageToLocalPath('https://cdn/x.jpg', 'set9', 'de')).toBe('/lorcana/images/sets/de/set9.jpg');
  });
  test('non-URL passes through unchanged', () => {
    expect(transformSetImageToLocalPath('', 'set9', 'de')).toBe('');
    expect(transformSetImageToLocalPath('not-a-url', 'set9', 'de')).toBe('not-a-url');
  });
});

describe('mergeExternalTranslations', () => {
  test('uses localized image paths when the source provides an image', () => {
    const card = makeCard();
    mergeExternalTranslations([card], [{
      card_id: '1-1', name: 'アリエル', title: '人間の足で', rules_text: 'r', flavor_text: 'f',
      image_url: 'https://ext/x.jpg', image_small_url: 'https://ext/s.jpg',
    }], 'ja');
    expect(card.translations.ja.name).toBe('アリエル');
    expect(card.translations.ja.image_url).toBe('/lorcana/images/cards/ja/full/1-1.webp');
    expect(card.translations.ja.image_small_url).toBe('/lorcana/images/cards/ja/thumbnail/1-1.webp');
  });
  test('falls back to EN image when the source has none', () => {
    const card = makeCard();
    mergeExternalTranslations([card], [{
      card_id: '1-1', name: 'n', title: 't', rules_text: '', flavor_text: '',
      image_url: '', image_small_url: '',
    }], 'ja');
    expect(card.translations.ja.image_url).toBe('/lorcana/images/cards/en/full/1-1.webp');
  });
  test('ignores cards without a matching card_id', () => {
    const card = makeCard();
    mergeExternalTranslations([card], [{
      card_id: '9-9', name: 'n', title: 't', rules_text: '', flavor_text: '',
      image_url: '', image_small_url: '',
    }], 'ja');
    expect(card.translations.ja).toBeUndefined();
  });
});

describe('validateExternalTranslations', () => {
  test('swaps rules and flavor when flavor carries mechanics', () => {
    const card = makeCard();
    card.translations.en.rules_text = '<Rush> (They can challenge right away.)';
    card.translations.en.flavor_text = 'A quote.';
    card.translations.zh = {
      name: 'n', title: 't',
      rules_text: '一句引言',
      flavor_text: '<速击>（可以立即挑战。）',
      image_url: '', image_small_url: '', foil_mask_url: null, foil_top_layer_mask_url: null,
    };
    const result = validateExternalTranslations([card], 'zh');
    expect(result.swapped).toBe(1);
    expect(card.translations.zh.rules_text).toBe('<速击>（可以立即挑战。）');
    expect(card.translations.zh.flavor_text).toBe('一句引言');
  });

  test('clears wrong-card zh rules when keywords do not appear in EN', () => {
    const card = makeCard();
    card.translations.en.rules_text = 'Draw a card.';
    card.translations.zh = {
      name: 'n', title: 't',
      rules_text: '<速击>（可以立即挑战。）',
      flavor_text: '',
      image_url: '', image_small_url: '', foil_mask_url: null, foil_top_layer_mask_url: null,
    };
    const result = validateExternalTranslations([card], 'zh');
    expect(result.fingerprintMismatches).toBe(1);
    expect(result.clearedRules).toBe(1);
    expect(card.translations.zh.rules_text).toBe('');
    expect(result.warnings).toHaveLength(1);
  });

  test('recovers zh rules from the iyingdi fallback when it passes the keyword check', () => {
    const card = makeCard();
    card.translations.en.rules_text = 'Rush (They can challenge the turn they are played.)';
    card.translations.zh = {
      name: 'n', title: 't',
      rules_text: '<辅助>（错误的卡牌。）', // Support — not in EN rules
      flavor_text: '',
      image_url: '', image_small_url: '', foil_mask_url: null, foil_top_layer_mask_url: null,
    };
    const result = validateExternalTranslations([card], 'zh', [{
      card_id: '1-1', name: 'n', title: 't', rules_text: '', flavor_text: '',
      image_url: '', image_small_url: '',
      fallback_rules_text: '<速击>（可以立即挑战。）',
      fallback_flavor_text: '',
    } as any]);
    expect(result.fingerprintMismatches).toBe(1);
    expect(result.recoveredFromFallback).toBe(1);
    expect(card.translations.zh.rules_text).toBe('<速击>（可以立即挑战。）');
  });
});

describe('createBuildCommand', () => {
  test('produces a commander command named build', () => {
    const cmd = createBuildCommand();
    expect(cmd.name()).toBe('build');
    expect(cmd.description()).toBe('[2] Build processed card data from raw API responses');
  });
});


describe('checkTranslationCoverage', () => {
  const card = (id: string, langs: string[]) => ({
    id,
    translations: Object.fromEntries(langs.map(l => [l, {}])),
  });

  test('passes when coverage is unchanged', () => {
    const cards = [card('1-1', ['en', 'zh']), card('1-2', ['en', 'zh'])];
    expect(checkTranslationCoverage(cards, cards)).toEqual([]);
  });

  test('passes when coverage grows', () => {
    const before = [card('1-1', ['en'])];
    const after = [card('1-1', ['en', 'zh'])];
    expect(checkTranslationCoverage(before, after)).toEqual([]);
  });

  test('tolerates a loss inside the 10% floor', () => {
    const before = Array.from({ length: 100 }, (_, i) => card(`1-${i}`, ['en', 'zh']));
    const after = before.map((c, i) => (i < 95 ? c : card(`1-${i}`, ['en'])));
    expect(checkTranslationCoverage(before, after)).toEqual([]);
  });

  test('flags a language that drops below the floor', () => {
    const before = Array.from({ length: 100 }, (_, i) => card(`1-${i}`, ['en', 'zh']));
    const after = before.map((c, i) => (i < 50 ? c : card(`1-${i}`, ['en'])));
    const losses = checkTranslationCoverage(before, after);
    expect(losses).toHaveLength(1);
    expect(losses[0]).toMatch(/^zh: 50 cards, down from 100/);
  });

  test('flags a language that disappears entirely', () => {
    const before = [card('1-1', ['en', 'zh'])];
    const after = [card('1-1', ['en'])];
    expect(checkTranslationCoverage(before, after)[0]).toMatch(/^zh: 0 cards, down from 1/);
  });

  test('reports every regressed language, sorted', () => {
    const before = [card('1-1', ['en', 'ja', 'zh'])];
    const after = [card('1-1', ['en'])];
    const losses = checkTranslationCoverage(before, after);
    expect(losses.map(l => l.split(':')[0])).toEqual(['ja', 'zh']);
  });

  test('ignores languages absent from the previous build', () => {
    const before = [card('1-1', ['en'])];
    const after = [card('1-1', ['en'])];
    expect(checkTranslationCoverage(before, after)).toEqual([]);
  });
});
