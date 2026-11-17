import { describe, expect, test } from 'bun:test'
import type { GameCatalogFile } from '../types'
import {
  YUGIOH_OCG_SET_CODE,
  normalizeYugioh,
  normalizeYugiohCard,
  normalizeYugiohLanguage,
  pickYugiohPrinting,
  yugiohArtIds,
  yugiohCollectorNumber,
  yugiohColors,
  yugiohSetIndex,
  yugiohSetPrefix,
  yugiohSubtypes,
  ygoprodeckImageUrls,
  type YgoCard,
  type YgoSet,
} from './yugioh'

const BASE = 'https://cards.example.test/yugioh'
/** A re-hosted layout, as a build that mirrors the art would pass it. */
const urls = (artId: string) => ({ small: `${BASE}/en/thumbnail/${artId}.webp`, large: `${BASE}/en/full/${artId}.webp` })

const sets: YgoSet[] = [
  { set_name: 'Legend of Blue Eyes White Dragon', set_code: 'LOB', num_of_cards: 126, tcg_date: '2002-03-08' },
  { set_name: '2016 Mega-Tins', set_code: 'CT13', num_of_cards: 30, tcg_date: '2016-08-26' },
  { set_name: 'Absolute Powerforce', set_code: 'ABPF', num_of_cards: 100, tcg_date: '2010-02-16' },
  { set_name: 'Absolute Powerforce: Special Edition', set_code: 'ABPF', num_of_cards: 3, tcg_date: '2010-05-04' },
  { set_name: 'Absolute Powerforce Sneak Peek Participation Card', set_code: 'ABPF', num_of_cards: 1, tcg_date: '2010-02-06' },
  { set_name: 'Code of the Duelist', set_code: 'COTD', num_of_cards: 100, tcg_date: '2017-08-03' },
]

/** Dark Magician, trimmed: YGOPRODeck's main id is an alternate art, the 1999 passcode is in card_images. */
const darkMagician: YgoCard = {
  id: 46986420,
  name: 'Dark Magician',
  typeline: ['Spellcaster', 'Normal'],
  type: 'Normal Monster',
  frameType: 'normal',
  desc: "''The ultimate wizard in terms of attack and defense.''",
  race: 'Spellcaster',
  atk: 2500,
  def: 2100,
  level: 7,
  attribute: 'DARK',
  archetype: 'Dark Magician',
  card_sets: [
    { set_name: '2016 Mega-Tins', set_code: 'CT13-EN003', set_rarity: 'Ultra Rare', set_rarity_code: '(UR)' },
    { set_name: 'Legend of Blue Eyes White Dragon', set_code: 'LOB-005', set_rarity: 'Ultra Rare', set_rarity_code: '(UR)' },
    { set_name: 'Legend of Blue Eyes White Dragon', set_code: 'LOB-EN005', set_rarity: 'Ultra Rare', set_rarity_code: '(UR)' },
    { set_name: 'Legend of Blue Eyes White Dragon', set_code: 'LOB-E003', set_rarity: 'Ultra Rare', set_rarity_code: '(UR)' },
  ],
  card_images: [{ id: 46986420 }, { id: 46986414 }, { id: 36996508 }],
  misc_info: [{ konami_id: 4041, tcg_date: '2002-03-08', ocg_date: '1999-02-04', treated_as: 'Dark Magician' }],
}

const firewall: YgoCard = {
  id: 5043010,
  name: 'Firewall Dragon',
  typeline: ['Cyberse', 'Link', 'Effect'],
  type: 'Link Monster',
  frameType: 'link',
  desc: '2+ monsters\r\nOnce while face-up on the field (Quick Effect): ...',
  race: 'Cyberse',
  atk: 2500,
  def: null,
  level: null,
  linkval: 4,
  linkmarkers: ['Top', 'Left', 'Right', 'Bottom'],
  attribute: 'LIGHT',
  card_sets: [{ set_name: 'Code of the Duelist', set_code: 'COTD-EN043', set_rarity: 'Secret Rare', set_rarity_code: '(ScR)' }],
  card_images: [{ id: 5043010 }],
  banlist_info: { ban_tcg: 'Limited', ban_ocg: 'Banned' },
}

const xyz: YgoCard = {
  id: 84013237,
  name: 'Number 39: Utopia',
  typeline: ['Warrior', 'Xyz', 'Effect'],
  type: 'XYZ Monster',
  frameType: 'xyz',
  race: 'Warrior',
  atk: 2500,
  def: 2000,
  level: 4,
  attribute: 'LIGHT',
  card_sets: [{ set_name: 'Absolute Powerforce: Special Edition', set_code: 'ABPF-ENSE1', set_rarity: 'Super Rare' }],
  card_images: [{ id: 84013237 }],
}

const quickPlay: YgoCard = {
  id: 24224830,
  name: 'Called by the Grave',
  type: 'Spell Card',
  frameType: 'spell',
  race: 'Quick-Play',
  desc: 'Target 1 monster in your opponent\'s GY; banish it...',
  card_sets: [{ set_name: '2016 Mega-Tins', set_code: 'CT13-EN010', set_rarity: 'Ultra Rare', set_rarity_code: '(UR)' }],
  card_images: [{ id: 24224830 }],
}

const ocgOnly: YgoCard = {
  id: 101403005,
  name: 'Amazoness Chain Master - Brink of Death Chain Dance',
  typeline: ['Warrior', 'Effect'],
  type: 'Effect Monster',
  frameType: 'effect',
  race: 'Warrior',
  atk: 1500,
  def: 1300,
  level: 4,
  attribute: 'EARTH',
  card_images: [{ id: 101403005 }],
  misc_info: [{ ocg_date: '2026-10-31' }],
}

const skill: YgoCard = { id: 300101001, name: 'Destiny Draw', type: 'Skill Card', frameType: 'skill', card_images: [{ id: 300101001 }] }
const token: YgoCard = { id: 1799465, name: 'Sheep Token', type: 'Token', frameType: 'token', card_images: [{ id: 1799465 }] }

describe('set codes', () => {
  test('the printed code splits into the set and the collector number', () => {
    expect(yugiohSetPrefix('LOB-EN005')).toBe('LOB')
    expect(yugiohCollectorNumber('LOB-EN005')).toBe('EN005')
    expect(yugiohCollectorNumber('LDK2-ENY10')).toBe('ENY10')
    // A handful of old codes have no dash at all.
    expect(yugiohSetPrefix('DB49')).toBe('DB49')
    expect(yugiohCollectorNumber('DB49')).toBe('DB49')
  })

  test('a code shared by several products is named after the largest, dated by the earliest', () => {
    const index = yugiohSetIndex(sets)
    expect(index.byCode.get('ABPF')).toEqual({ name: 'Absolute Powerforce', releaseDate: '2010-02-06' })
    expect(index.dateByName.get('Absolute Powerforce: Special Edition')).toBe('2010-05-04')
  })
})

describe('pickYugiohPrinting', () => {
  const { dateByName } = yugiohSetIndex(sets)

  test('the earliest set, and its -EN code over the old unlocalized and European ones', () => {
    expect(pickYugiohPrinting(darkMagician.card_sets!, dateByName)?.set_code).toBe('LOB-EN005')
  })

  test('undated sets sort last; no printing at all is null', () => {
    const undated = { set_name: 'Mystery promo', set_code: 'ZZZ-EN001' }
    expect(pickYugiohPrinting([undated, ...darkMagician.card_sets!], dateByName)?.set_code).toBe('LOB-EN005')
    expect(pickYugiohPrinting([], dateByName)).toBeNull()
  })
})

describe('taxonomy and identity', () => {
  test('a monster: the printed type line, its attribute as identity', () => {
    expect(yugiohSubtypes(darkMagician)).toEqual(['Spellcaster', 'Normal'])
    expect(yugiohColors(darkMagician)).toEqual(['dark'])
  })

  test('a spell: its property, no identity', () => {
    expect(yugiohSubtypes(quickPlay)).toEqual(['Quick-Play'])
    expect(yugiohColors(quickPlay)).toEqual([])
  })
})

describe('normalizeYugiohCard', () => {
  const index = yugiohSetIndex(sets)

  test('Dark Magician: passcode id, representative printing, every other art in altArts', () => {
    const card = normalizeYugiohCard(darkMagician, index, urls)
    if (typeof card === 'string') throw new Error(card)
    expect(card).toMatchObject({
      id: '46986420',
      name: 'Dark Magician',
      setCode: 'LOB',
      setName: 'Legend of Blue Eyes White Dragon',
      number: 'EN005',
      rarity: 'Ultra Rare',
      type: 'Monster',
      subtypes: ['Spellcaster', 'Normal'],
      cost: null,
      colors: ['dark'],
      imageSmall: `${BASE}/en/thumbnail/46986420.webp`,
      imageLarge: `${BASE}/en/full/46986420.webp`,
    })
    expect(card.extra).toEqual({
      frameType: 'normal',
      attribute: 'DARK',
      race: 'Spellcaster',
      atk: 2500,
      def: 2100,
      level: 7,
      archetype: 'Dark Magician',
      konamiId: 4041,
      tcgDate: '2002-03-08',
      ocgDate: '1999-02-04',
      printings: 4,
      altArts: ['46986414', '36996508'],
    })
    // treated_as equal to the name is not repeated.
    expect(card.extra?.treatedAs).toBeUndefined()
    expect(yugiohArtIds(card)).toEqual(['46986420', '46986414', '36996508'])
  })

  test('a Link monster: link rating and markers, no DEF and no level; CRLF text normalized; banlist', () => {
    const card = normalizeYugiohCard(firewall, index, urls)
    if (typeof card === 'string') throw new Error(card)
    expect(card.extra).toMatchObject({ atk: 2500, link: 4, linkMarkers: ['Top', 'Left', 'Right', 'Bottom'], banTcg: 'Limited', banOcg: 'Banned' })
    expect(card.extra?.def).toBeUndefined()
    expect(card.extra?.level).toBeUndefined()
    expect(card.text).toBe('2+ monsters\nOnce while face-up on the field (Quick Effect): ...')
  })

  test('an Xyz monster: the level field is its rank', () => {
    const card = normalizeYugiohCard(xyz, index, urls)
    if (typeof card === 'string') throw new Error(card)
    expect(card.extra?.rank).toBe(4)
    expect(card.extra?.level).toBeUndefined()
    expect(card.setCode).toBe('ABPF')
    // The card's own product, not the set code's name.
    expect(card.setName).toBe('Absolute Powerforce: Special Edition')
  })

  test('a spell: no attribute, identityIgnored', () => {
    const card = normalizeYugiohCard(quickPlay, index, urls)
    if (typeof card === 'string') throw new Error(card)
    expect(card.type).toBe('Spell')
    expect(card.colors).toEqual([])
    expect(card.extra?.identityIgnored).toBe(true)
    expect(card.extra?.attribute).toBeUndefined()
  })

  test('an OCG-only card is kept under the OCG placeholder, numbered by its passcode', () => {
    const card = normalizeYugiohCard(ocgOnly, index, urls)
    if (typeof card === 'string') throw new Error(card)
    expect(card).toMatchObject({ setCode: YUGIOH_OCG_SET_CODE, number: '101403005' })
    expect(card.rarity).toBeUndefined()
    expect(card.extra).toMatchObject({ ocgOnly: true, ocgDate: '2026-10-31' })
  })

  test('skill cards and tokens are dropped', () => {
    expect(normalizeYugiohCard(skill, index, urls)).toBe('skill')
    expect(normalizeYugiohCard(token, index, urls)).toBe('token')
    expect(normalizeYugiohCard({ ...darkMagician, card_images: [] }, index, urls)).toBe('no_image')
  })
})

describe('normalizeYugioh', () => {
  test('counts skips and OCG-only cards; sets keyed by printed code, OCG included', () => {
    const { file, skipped, ocgOnly: ocg } = normalizeYugioh(
      [darkMagician, firewall, xyz, quickPlay, ocgOnly, skill, token],
      sets,
      '2026-10-28T00:00:00.000Z',
      urls,
    )
    expect(file.gameId).toBe('yugioh')
    expect(file.cards.map((card) => card.id)).toEqual(['46986420', '5043010', '84013237', '24224830', '101403005'])
    expect(skipped).toEqual({ skill: 1, token: 1, no_image: 0 })
    expect(ocg).toBe(1)
    expect(file.sets.map((set) => set.code)).toEqual(['COTD', 'CT13', 'ABPF', 'LOB', 'OCG'])
    expect(file.sets.find((set) => set.code === 'ABPF')?.name).toBe('Absolute Powerforce')
    expect(file.source.attribution).toContain('Konami')
  })
})

describe('image URLs', () => {
  test("default to YGOPRODeck's own files, one per artwork id", () => {
    expect(ygoprodeckImageUrls('46986414')).toEqual({
      small: 'https://images.ygoprodeck.com/images/cards_small/46986414.jpg',
      large: 'https://images.ygoprodeck.com/images/cards/46986414.jpg',
    })
    const card = normalizeYugiohCard(darkMagician, yugiohSetIndex(sets))
    expect(card).toMatchObject({
      imageSmall: 'https://images.ygoprodeck.com/images/cards_small/46986420.jpg',
      imageLarge: 'https://images.ygoprodeck.com/images/cards/46986420.jpg',
    })
  })
})

describe('normalizeYugiohLanguage', () => {
  const base = normalizeYugioh([darkMagician, firewall, quickPlay], sets, 'x', urls).file as GameCatalogFile

  test('joins on any art id, then on name_en; stores only a name that reads differently', () => {
    const { file, skipped } = normalizeYugiohLanguage(
      'fr',
      [
        // The French list keys Dark Magician by its 1999 passcode, an alternate art here.
        { id: 46986414, name: 'Magicien Sombre', name_en: 'Dark Magician' },
        { id: 99999999, name: 'Dragon Pare-Feu', name_en: 'Firewall Dragon' },
        { id: 24224830, name: 'Called by the Grave', name_en: 'Called by the Grave' },
        { id: 1, name: 'Inconnu', name_en: 'Not a card' },
      ],
      base,
    )
    expect(file.cards).toEqual({ '46986420': { name: 'Magicien Sombre' }, '5043010': { name: 'Dragon Pare-Feu' } })
    expect(skipped).toEqual({ not_in_catalog: 1, nothing_localized: 1 })
    expect(file.language).toBe('fr')
  })
})
