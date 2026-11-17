import { describe, expect, test } from 'bun:test'
import {
  FAB_PLACEHOLDER_TYPE,
  fabCollectorNumber,
  fabImageUrls,
  fabNumber,
  fabReleaseDates,
  fabPrintIndex,
  fabTaxonomy,
  fabVaultImages,
  fabVaultSlug,
  normalizeFab,
  normalizeFabLanguage,
  normalizeFabCard,
  normalizeFabSets,
  pickFabPrinting,
  type FabCard,
  type FabPrinting,
  type FabSet,
  type FabVaultCard,
} from './fab'

const CDN = 'https://legendstory-production-s3-public.s3.amazonaws.com/media/cards'

function printing(overrides: Partial<FabPrinting> = {}): FabPrinting {
  return {
    unique_id: 'p1',
    id: 'ARC159',
    set_id: 'ARC',
    edition: 'F',
    foiling: 'S',
    rarity: 'M',
    artists: ['Fajareka Setiawan'],
    art_variations: [],
    image_url: `${CDN}/large/ARC159.webp`,
    ...overrides,
  }
}

/** Command and Conquer, red — a real card, trimmed to the fields we read. */
const action: FabCard = {
  unique_id: 'kMRjHHLzPtgLw7j7PmQqf',
  name: 'Command and Conquer',
  color: 'Red',
  pitch: '1',
  cost: '2',
  power: '6',
  defense: '3',
  health: '',
  intelligence: '',
  arcane: '',
  types: ['Generic', 'Action', 'Attack'],
  type_text: 'Generic Action - Attack',
  functional_text_plain: "Defense reaction cards can't be played this chain link.",
  played_horizontally: false,
  printings: [printing()],
}

/** Dorinthea Ironsong — a hero, so `health` is her starting life. */
const hero: FabCard = {
  unique_id: 'Djhg6DMpCpFHD9rcPNFrN',
  name: 'Dorinthea Ironsong',
  color: '',
  pitch: '',
  cost: '',
  health: '40',
  intelligence: '4',
  types: ['Warrior', 'Hero'],
  type_text: 'Warrior Hero',
  printings: [printing({ id: 'CRU076', set_id: 'CRU', image_url: `${CDN}/large/U-CRU076.webp` })],
}

const sets: FabSet[] = [
  { unique_id: 's1', id: 'ARC', name: 'Arcane Rising', printings: [{ initial_release_date: '2020-03-27T00:00:00.000Z' }] },
  { unique_id: 's2', id: 'CRU', name: 'Crucible of War', printings: [{ initial_release_date: '2020-08-28T00:00:00.000Z' }] },
]

describe('fabNumber', () => {
  test('parses printed integers and rejects X, XX and blanks', () => {
    expect(fabNumber('2')).toBe(2)
    expect(fabNumber('0')).toBe(0)
    expect(fabNumber('')).toBeNull()
    expect(fabNumber('X')).toBeNull()
    expect(fabNumber('XX')).toBeNull()
    expect(fabNumber(undefined)).toBeNull()
  })
})

describe('fabCollectorNumber', () => {
  test('strips the set code, including the numeric-prefixed sets', () => {
    expect(fabCollectorNumber('MST131', 'MST')).toBe('131')
    expect(fabCollectorNumber('1HP360', '1HP')).toBe('360')
  })

  test('leaves an id that does not carry its set code alone', () => {
    expect(fabCollectorNumber('WEIRD1', 'MST')).toBe('WEIRD1')
  })
})

describe('fabImageUrls', () => {
  test('derives the small rendition from the large one', () => {
    expect(fabImageUrls(`${CDN}/large/ARC159.webp`)).toEqual({
      small: `${CDN}/small/ARC159.webp`,
      large: `${CDN}/large/ARC159.webp`,
    })
  })

  test('leaves the legacy Google Storage art alone rather than inventing a path', () => {
    const legacy = 'https://storage.googleapis.com/fabmaster/cardfaces/2022-1HP/WIN040.png'
    expect(fabImageUrls(legacy)).toEqual({ small: legacy, large: legacy })
  })
})

describe('fabTaxonomy', () => {
  test('splits the flat types bag into class, talent, type and subtype', () => {
    expect(fabTaxonomy(['Draconic', 'Illusionist', 'Action', 'Invocation'])).toEqual({
      classes: ['illusionist'],
      talents: ['Draconic'],
      type: 'Action',
      subtypes: ['Draconic', 'Invocation'],
    })
  })

  test('picks the most specific type when a card carries several', () => {
    expect(fabTaxonomy(['Assassin', 'Hero', 'Young']).type).toBe('Hero')
    expect(fabTaxonomy(['Generic', 'Action', 'Attack']).type).toBe('Action')
  })

  test('Ally is a type, not a subtype', () => {
    expect(fabTaxonomy(['Light', 'Angel', 'Ally']).type).toBe('Ally')
  })

  test('falls back to a plain label when nothing matches', () => {
    expect(fabTaxonomy([]).type).toBe('Card')
  })
})

describe('pickFabPrinting', () => {
  const releases = new Map([
    ['ARC', '2020-03-27'],
    ['MST', '2024-05-31'],
  ])

  test('prefers a plain standard-foil printing over an extended-art rainbow one', () => {
    const chosen = pickFabPrinting(
      [
        printing({ unique_id: 'fancy', foiling: 'R', art_variations: ['EA'] }),
        printing({ unique_id: 'plain' }),
      ],
      releases,
    )
    expect(chosen?.unique_id).toBe('plain')
  })

  test('takes the earliest released set, so a reprint never moves the art', () => {
    const chosen = pickFabPrinting(
      [
        printing({ unique_id: 'reprint', id: 'MST131', set_id: 'MST' }),
        printing({ unique_id: 'original', id: 'ARC159', set_id: 'ARC' }),
      ],
      releases,
    )
    expect(chosen?.unique_id).toBe('original')
  })

  test('sorts an undated set last rather than first', () => {
    const chosen = pickFabPrinting(
      [
        printing({ unique_id: 'promo', id: 'LGS001', set_id: 'LGS' }),
        printing({ unique_id: 'booster', id: 'ARC159', set_id: 'ARC' }),
      ],
      releases,
    )
    expect(chosen?.unique_id).toBe('booster')
  })

  test('still resolves a card printed only as a rainbow-foil extended art', () => {
    const only = printing({ unique_id: 'only', foiling: 'R', art_variations: ['EA'] })
    expect(pickFabPrinting([only], releases)?.unique_id).toBe('only')
  })

  test('is null when no printing has an image', () => {
    expect(pickFabPrinting([printing({ image_url: '' })], releases)).toBeNull()
  })
})

describe('normalizeFabCard', () => {
  const releases = fabReleaseDates(sets)
  const names = new Map(sets.map((set) => [set.id, set.name]))

  test('carries the pitch as the subtitle, because it is half the card identity', () => {
    const card = normalizeFabCard(action, releases, names)
    expect(typeof card).not.toBe('string')
    if (typeof card === 'string') return
    expect(card).toMatchObject({
      id: 'kMRjHHLzPtgLw7j7PmQqf',
      name: 'Command and Conquer',
      subtitle: 'Pitch 1',
      setCode: 'ARC',
      setName: 'Arcane Rising',
      number: '159',
      rarity: 'Majestic',
      type: 'Action',
      cost: 2,
      colors: ['generic'],
      artist: 'Fajareka Setiawan',
    })
    expect(card.extra).toMatchObject({ pitch: 1, pitchColor: 'Red', power: 6, defense: 3 })
  })

  test('flags Generic as identity-ignored, the way basic lands are', () => {
    const card = normalizeFabCard(action, releases, names)
    if (typeof card === 'string') throw new Error(card)
    expect(card.extra?.identityIgnored).toBe(true)
  })

  test('a hero carries its own starting life and its class as the identity', () => {
    const card = normalizeFabCard(hero, releases, names)
    if (typeof card === 'string') throw new Error(card)
    expect(card.colors).toEqual(['warrior'])
    expect(card.subtitle).toBeUndefined()
    expect(card.extra?.life).toBe(40)
    expect(card.extra?.intellect).toBe(4)
    expect(card.extra?.identityIgnored).toBeUndefined()
  })

  // The split and landmark cards. LSS prints them sideways but ships a portrait
  // file with the art turned inside it, so they are `orientation: 'landscape'`
  // WITHOUT `landscapeImage` — the overlays owe them a quarter turn, unlike a
  // Riftbound battlefield or a Star Wars leader.
  test('a sideways card is landscape, and its file is a turned portrait', () => {
    const card = normalizeFabCard({ ...action, played_horizontally: true })
    if (typeof card === 'string') throw new Error(card)
    expect(card.extra?.horizontal).toBe(true)
    expect(card.extra?.orientation).toBe('landscape')
    expect(card.extra?.landscapeImage).toBeUndefined()
  })

  test('an upright card carries no orientation at all', () => {
    const card = normalizeFabCard(action)
    if (typeof card === 'string') throw new Error(card)
    expect(card.extra?.horizontal).toBeUndefined()
    expect(card.extra?.orientation).toBeUndefined()
  })

  test('drops LSS placeholder entries', () => {
    expect(
      normalizeFabCard({ ...action, types: ['Invocation', FAB_PLACEHOLDER_TYPE] }, releases, names),
    ).toBe('placeholder')
  })

  test('reports a card with no usable printing', () => {
    expect(normalizeFabCard({ ...action, printings: [] }, releases, names)).toBe('no_printing')
    expect(normalizeFabCard({ ...action, printings: [printing({ image_url: null })] }, releases, names)).toBe('no_image')
  })
})

describe('normalizeFabSets', () => {
  test('counts the cards per set and sorts newest first', () => {
    const cards = [action, hero]
      .map((card) => normalizeFabCard(card, fabReleaseDates(sets), new Map(sets.map((s) => [s.id, s.name]))))
      .filter((card): card is Exclude<typeof card, string> => typeof card !== 'string')
    expect(normalizeFabSets(sets, cards)).toEqual([
      { code: 'CRU', name: 'Crucible of War', releaseDate: '2020-08-28', cardCount: 1 },
      { code: 'ARC', name: 'Arcane Rising', releaseDate: '2020-03-27', cardCount: 1 },
    ])
  })
})

describe('normalizeFab', () => {
  test('two printings of one name at different pitches stay two cards', () => {
    const blue: FabCard = { ...action, unique_id: 'blue-cc', pitch: '3', color: 'Blue' }
    const { file } = normalizeFab([action, blue], sets)
    expect(file.cards).toHaveLength(2)
    expect(file.cards.map((card) => card.subtitle)).toEqual(['Pitch 1', 'Pitch 3'])
    expect(new Set(file.cards.map((card) => card.id)).size).toBe(2)
  })

  test('reports types it does not recognise instead of hiding them', () => {
    const { file, unknownTypes } = normalizeFab([{ ...action, types: ['Generic', 'Doohickey'] }], sets)
    expect(unknownTypes).toEqual(['Doohickey', 'Generic'])
    expect(file.cards[0]?.type).toBe('Card')
  })

  test('recognised types produce no report', () => {
    expect(normalizeFab([action, hero], sets).unknownTypes).toEqual([])
  })
})

// Card Vault rows, trimmed from real `advanced-search?language=fr` answers.
function vaultRow(overrides: Partial<FabVaultCard> = {}): FabVaultCard {
  return {
    card_id: 'command-and-conquer-1',
    print_id: 'FR_ARC159',
    is_published: true,
    printed_name: 'Commander et conquérir',
    languages: { en: 'ARC159', fr: 'FR_ARC159' },
    faces: [{ layout_position: 10, image: { small: `${CDN}/small/FR_ARC159.webp`, large: `${CDN}/large/FR_ARC159.webp` } }],
    ...overrides,
  }
}

describe('fabVaultSlug', () => {
  test('rebuilds the vault id from a name and a pitch', () => {
    expect(fabVaultSlug('10,000 Year Reunion', 1)).toBe('10000-year-reunion-1')
    expect(fabVaultSlug("Captain's Call", 2)).toBe('captains-call-2')
    expect(fabVaultSlug('Dorinthea Ironsong')).toBe('dorinthea-ironsong')
  })

  test('a split name and the vault double dash agree', () => {
    expect(fabVaultSlug('Arcane Seeds // Life', 1)).toBe(fabVaultSlug('arcane-seeds--life-1'))
  })
})

describe('fabVaultImages', () => {
  test('takes the front face, large falling back to normal', () => {
    const row = vaultRow({
      faces: [
        { layout_position: 20, image: { large: `${CDN}/large/FR_DTD005-BACK.webp` } },
        { layout_position: 10, image: { normal: `${CDN}/normal/FR_DTD005.webp` } },
      ],
    })
    expect(fabVaultImages(row)).toEqual({ small: `${CDN}/normal/FR_DTD005.webp`, large: `${CDN}/normal/FR_DTD005.webp` })
  })
})

describe('normalizeFabLanguage', () => {
  const base = normalizeFab([action, hero], sets).file
  const index = fabPrintIndex([action, hero])

  test('joins on the English printing code and keeps only what changes', () => {
    const { file } = normalizeFabLanguage('fr', [vaultRow()], base, index)
    expect(file.cards).toEqual({
      kMRjHHLzPtgLw7j7PmQqf: {
        name: 'Commander et conquérir',
        imageSmall: `${CDN}/small/FR_ARC159.webp`,
        imageLarge: `${CDN}/large/FR_ARC159.webp`,
      },
    })
  })

  test('falls back to the slug when the code is not in the dump, and keeps a card that changes nothing', () => {
    const row = vaultRow({
      card_id: 'dorinthea-ironsong',
      printed_name: 'Dorinthea Ironsong',
      languages: { en: 'HER001' },
      faces: [{ layout_position: 10, image: { small: `${CDN}/small/U-CRU076.webp`, large: `${CDN}/large/U-CRU076.webp` } }],
    })
    expect(normalizeFabLanguage('fr', [row], base, index).file.cards).toEqual({ Djhg6DMpCpFHD9rcPNFrN: {} })
  })

  test('the front of a double-faced card takes the row its two faces share', () => {
    const back: FabCard = { ...hero, unique_id: 'back-face', name: 'Bellona, Archangel of War', printings: [printing()] }
    const both = normalizeFab([action, back], sets).file
    const row = vaultRow({ card_id: 'command-and-conquer-1--bellona-archangel-of-war' })
    const { file, skipped } = normalizeFabLanguage('fr', [row], both, fabPrintIndex([action, back]))
    expect(Object.keys(file.cards)).toEqual(['kMRjHHLzPtgLw7j7PmQqf'])
    expect(skipped.ambiguous).toBe(0)
  })

  test('writes a split card the way the dump names it', () => {
    const split: FabCard = { ...action, unique_id: 'split', name: 'Arcane Seeds // Life', printings: [printing({ id: 'SBA024' })] }
    const row = vaultRow({ card_id: 'arcane-seeds--life-1', printed_name: 'Graines d’arcane||Vie', languages: { en: 'SBA024' } })
    const { file } = normalizeFabLanguage('fr', [row], normalizeFab([split], sets).file, fabPrintIndex([split]))
    expect(file.cards.split?.name).toBe('Graines d’arcane // Vie')
  })

  test('skips cards the dump does not have yet and unpublished rows', () => {
    const rows = [
      vaultRow({ card_id: 'brand-new-card-1', languages: { en: 'OBK089' } }),
      vaultRow({ is_published: false }),
    ]
    const { file, skipped } = normalizeFabLanguage('fr', rows, base, index)
    expect(file.cards).toEqual({})
    expect(skipped).toMatchObject({ not_in_catalog: 1, unpublished: 1 })
  })
})
