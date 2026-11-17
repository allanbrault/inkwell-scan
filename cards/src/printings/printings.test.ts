import { describe, expect, test } from 'bun:test'
import type { FabCard, FabSet } from '../sources/fab'
import type { OverlayCard } from '../types'
import { buildFabPrintings } from './fab'
import { artworkOfPrintId, resolveArtIds } from './join'
import { buildMtgPrintings, mtgArtKey, mtgPrintingSkip, type ScryfallPrintingRow } from './mtg'
import type { YgoCard, YgoSet } from '../sources/yugioh'
import { buildYugiohPrintings, yugiohRarityKey } from './yugioh'

// ---------------------------------------------------------------------------
// MTG fixtures: Blood Moon, trimmed to the shapes that matter
// ---------------------------------------------------------------------------

const BLOOD_MOON_ORACLE = 'oracle-blood-moon'
const CLASSIC_ART = 'ill-classic'

function row(partial: Partial<ScryfallPrintingRow> & Pick<ScryfallPrintingRow, 'id' | 'set'>): ScryfallPrintingRow {
  return {
    oracle_id: BLOOD_MOON_ORACLE,
    name: 'Blood Moon',
    lang: 'en',
    games: ['paper'],
    finishes: ['nonfoil'],
    illustration_id: CLASSIC_ART,
    collector_number: '1',
    ...partial,
  }
}

const mtgCatalog = {
  cards: [
    { id: 'card-blood-moon', name: 'Blood Moon', setCode: '2xm', number: '118', extra: { oracleId: BLOOD_MOON_ORACLE } },
    { id: 'card-delver', name: 'Delver of Secrets', setCode: 'isd', number: '51', extra: { oracleId: 'oracle-delver' } },
  ] as unknown as OverlayCard[],
}

const mtgRows: ScryfallPrintingRow[] = [
  row({ id: 'p-2xm', set: '2xm', set_name: 'Double Masters', collector_number: '118', released_at: '2020-08-07', finishes: ['nonfoil', 'foil'], tcgplayer_id: 218848, cardmarket_id: 485929 }),
  row({ id: 'p-8ed', set: '8ed', set_name: 'Eighth Edition', collector_number: '178', released_at: '2003-07-28', tcgplayer_id: 11138, cardmarket_id: 814 }),
  row({ id: 'p-8ed-foil', set: '8ed', set_name: 'Eighth Edition', collector_number: '178★', released_at: '2003-07-28', finishes: ['foil'], tcgplayer_id: 11138 }),
  row({ id: 'p-drk', set: 'drk', set_name: 'The Dark', collector_number: '58', released_at: '1994-08-01', illustration_id: 'ill-dark' }),
  row({ id: 'p-sld-etched', set: 'sld', set_name: 'Secret Lair Drop', collector_number: '366', released_at: '2021-11-20', finishes: ['etched'], full_art: true, illustration_id: 'ill-sld', tcgplayer_etched_id: 256424 }),
  row({ id: 'p-wc', set: 'wc03', set_name: 'World Championship Decks 2003', set_type: 'memorabilia', border_color: 'gold', released_at: '2003-08-01' }),
  row({ id: 'p-mtgo', set: 'prm', games: ['mtgo'], illustration_id: 'ill-promo' }),
  row({ id: 'p-arena', set: 'ymid', digital: true, games: ['arena'] }),
  row({ id: 'p-oversized', set: 'ocm1', oversized: true }),
  row({ id: 'p-token', set: 'tdrk', layout: 'token', oracle_id: 'oracle-token' }),
  row({ id: 'p-unknown', set: 'xyz', oracle_id: 'oracle-not-in-catalog' }),
  // A transforming card: the art key is both faces.
  {
    id: 'p-delver',
    oracle_id: 'oracle-delver',
    name: 'Delver of Secrets // Insectile Aberration',
    set: 'isd',
    set_name: 'Innistrad',
    collector_number: '51',
    released_at: '2011-09-30',
    games: ['paper'],
    finishes: ['nonfoil', 'foil'],
    layout: 'transform',
    card_faces: [{ illustration_id: 'ill-delver-front' }, { illustration_id: 'ill-delver-back' }],
  },
]

describe('mtg printings', () => {
  test('the art key is every face illustration, else the root one', () => {
    expect(mtgArtKey(mtgRows[0]!)).toBe(CLASSIC_ART)
    expect(mtgArtKey(mtgRows.at(-1)!)).toBe('ill-delver-front+ill-delver-back')
    expect(mtgArtKey(row({ id: 'x', set: 'x', illustration_id: undefined }))).toBeUndefined()
  })

  test('only paper printings a player can own', () => {
    const skips = Object.fromEntries(mtgRows.map((r) => [r.id, mtgPrintingSkip(r)]))
    expect(skips['p-mtgo']).toBe('digital')
    expect(skips['p-arena']).toBe('digital')
    expect(skips['p-oversized']).toBe('oversized')
    expect(skips['p-token']).toBe('layout')
    expect(skips['p-wc']).toBeNull() // gold-bordered memorabilia is kept
    expect(skips['p-8ed']).toBeNull()
  })

  test('every paper printing joins its catalog card by oracle id, oldest first', () => {
    const { file, skipped } = buildMtgPrintings(mtgRows, mtgCatalog, [{ code: '8ed', name: 'Eighth Edition', released_at: '2003-07-28' }])
    const ids = file.printings.map((p) => p.id)
    expect(ids).toEqual(['p-drk', 'p-8ed', 'p-8ed-foil', 'p-wc', 'p-2xm', 'p-sld-etched', 'p-delver'])
    expect(skipped).toEqual({ digital: 2, layout: 1, set_type: 0, oversized: 1, unmatched: 1 })

    const byId = new Map(file.printings.map((p) => [p.id, p]))
    expect(byId.get('p-8ed')).toEqual({
      id: 'p-8ed',
      cardId: 'card-blood-moon',
      set: '8ed',
      number: '178',
      art: CLASSIC_ART,
      finishes: ['nonfoil'],
    })
    // Marketplace ids come only from a `marketplaceIds` hook (none here).
    expect(file.printings.some((p) => p.tcgplayerId !== undefined || p.cardmarketId !== undefined)).toBe(false)
    expect(byId.get('p-sld-etched')?.treatments).toEqual(['full art'])
    expect(byId.get('p-wc')?.treatments).toEqual(['gold border'])
    expect(byId.get('p-delver')).toMatchObject({ cardId: 'card-delver', fullName: 'Delver of Secrets // Insectile Aberration' })
    // The set table names every set; a row repeats no date its set has.
    expect(file.sets['8ed']).toEqual({ name: 'Eighth Edition', releasedAt: '2003-07-28' })
    expect(file.sets.drk).toEqual({ name: 'The Dark', releasedAt: '1994-08-01' })
    expect(file.printings.every((p) => p.releasedAt === undefined)).toBe(true)
  })

  test('a marketplaceIds hook appends its ids last', () => {
    const { file } = buildMtgPrintings(mtgRows, mtgCatalog, [], 'x', (r) => (r.tcgplayer_id ? { tcgplayerId: r.tcgplayer_id } : {}))
    const printing = file.printings.find((p) => p.id === 'p-8ed')!
    expect(printing.tcgplayerId).toBe(11138)
    expect(Object.keys(printing).at(-1)).toBe('tcgplayerId')
  })

  test('a reversible card joins through its face oracle id', () => {
    const reversible = row({ id: 'p-rev', set: 'sld', oracle_id: undefined, layout: 'reversible_card', card_faces: [{ oracle_id: BLOOD_MOON_ORACLE, illustration_id: 'a' }, { oracle_id: BLOOD_MOON_ORACLE, illustration_id: 'b' }] })
    const { file } = buildMtgPrintings([reversible], mtgCatalog)
    expect(file.printings[0]).toMatchObject({ id: 'p-rev', cardId: 'card-blood-moon', art: 'a+b' })
  })
})

// ---------------------------------------------------------------------------
// The artwork join
// ---------------------------------------------------------------------------

describe('resolveArtIds', () => {
  const printings = [
    { id: 'p-2xm', cardId: 'bm', art: 'classic' },
    { id: 'p-mm3', cardId: 'bm', art: 'classic' },
    { id: 'p-8ed', cardId: 'bm', art: 'classic' },
    { id: 'p-drk', cardId: 'bm', art: 'dark' },
    { id: 'p-chr', cardId: 'bm', art: 'dark' },
    { id: 'p-promo', cardId: 'bm', art: 'promo' },
    { id: 'p-noart', cardId: 'bm' },
    { id: 'p-delver', cardId: 'delver', art: 'front+back' },
    { id: 'p-delver-promo', cardId: 'delver', art: 'front+back' },
    // Same art key on another card is never the same artwork.
    { id: 'p-other', cardId: 'other', art: 'classic' },
  ]
  // Bank order: mm3 is the recognized print of the classic art, drk of the dark one.
  const bank = ['p-mm3', 'p-drk', 'p-delver:1']

  test('a reprint takes the recognized print with the same card and art', () => {
    const art = resolveArtIds(printings, bank)
    expect(art.get('p-8ed')).toBe('p-mm3')
    expect(art.get('p-2xm')).toBe('p-mm3')
    expect(art.get('p-chr')).toBe('p-drk')
  })

  test('a recognized print is its own artwork; a face-qualified id names its front', () => {
    const art = resolveArtIds(printings, bank)
    expect(art.get('p-mm3')).toBe('p-mm3')
    expect(art.get('p-delver')).toBe('p-delver')
    expect(art.get('p-delver-promo')).toBe('p-delver')
    expect(artworkOfPrintId('p-delver:1')).toBe('p-delver')
  })

  test('an artwork the recognizer lacks, or no art key, resolves to nothing', () => {
    const art = resolveArtIds(printings, bank)
    expect(art.has('p-promo')).toBe(false)
    expect(art.has('p-noart')).toBe(false)
    expect(art.has('p-other')).toBe(false)
  })

  test('two recognized prints of one art: the first in bank order wins', () => {
    const art = resolveArtIds(printings, ['p-2xm', 'p-mm3'])
    expect(art.get('p-8ed')).toBe('p-2xm')
    expect(art.get('p-mm3')).toBe('p-mm3')
  })
})

// ---------------------------------------------------------------------------
// Flesh and Blood
// ---------------------------------------------------------------------------

describe('fab printings', () => {
  const sets: FabSet[] = [
    {
      unique_id: 's1',
      id: 'WTR',
      name: 'Welcome to Rathe',
      printings: [
        { edition: 'A', initial_release_date: '2019-10-11T00:00:00.000Z' },
        { edition: 'U', initial_release_date: '2020-11-06T00:00:00.000Z' },
      ],
    },
  ]
  const printing = (unique_id: string, edition: string, foiling: string, art_variations: string[] = [], id = 'WTR159') => ({
    unique_id,
    id,
    set_id: 'WTR',
    edition,
    foiling,
    art_variations,
    image_url: `https://example.test/${unique_id}.webp`,
  })
  const cards: FabCard[] = [
    {
      unique_id: 'card-strike',
      name: 'Enlightened Strike',
      printings: [
        printing('u-rainbow', 'U', 'R'),
        printing('a-standard', 'A', 'S'),
        printing('u-standard', 'U', 'S'),
        printing('a-ea', 'A', 'C', ['EA']),
      ],
    },
    { unique_id: 'card-gone', name: 'Not In Catalog', printings: [printing('gone', 'U', 'S', [], 'WTR001')] },
  ]
  const catalog = { cards: [{ id: 'card-strike' }] as unknown as OverlayCard[] }

  test('one row per printing, editions and foilings apart, sharing the artwork key', () => {
    const { file, unmatched } = buildFabPrintings(cards, sets, catalog)
    expect(unmatched).toBe(1)
    expect(file.printings.map((p) => p.id)).toEqual(['a-standard', 'a-ea', 'u-standard', 'u-rainbow'])
    const byId = new Map(file.printings.map((p) => [p.id, p]))
    expect(byId.get('u-rainbow')).toEqual({
      id: 'u-rainbow',
      cardId: 'card-strike',
      set: 'WTR',
      number: '159',
      art: 'WTR/WTR159/',
      releasedAt: '2020-11-06',
      finishes: ['rainbow'],
      printCode: 'WTR159',
      edition: 'Unlimited',
      // Its own scan: a foiling has its own file name, which nothing else derives.
      image: 'https://example.test/u-rainbow.webp',
    })
    // Alpha is the set's own date, so it is not repeated on the row.
    expect(byId.get('a-standard')?.releasedAt).toBeUndefined()
    expect(byId.get('a-ea')).toMatchObject({ art: 'WTR/WTR159/EA', treatments: ['extended art'], finishes: ['cold'] })
    expect(file.sets.WTR).toEqual({ name: 'Welcome to Rathe', releasedAt: '2019-10-11' })
  })

  test('the plain artwork joins every edition and foiling to the recognized printing', () => {
    const { file } = buildFabPrintings(cards, sets, catalog)
    const art = resolveArtIds(file.printings, ['a-standard', 'a-ea'])
    expect(art.get('u-rainbow')).toBe('a-standard')
    expect(art.get('u-standard')).toBe('a-standard')
    expect(art.get('a-ea')).toBe('a-ea')
  })
})

// ---------------------------------------------------------------------------
// Yu-Gi-Oh!: printings are (code, rarity); the art key is the recognizer print id
// ---------------------------------------------------------------------------

describe('Yu-Gi-Oh! printings', () => {
  const sets: YgoSet[] = [
    { set_name: 'Legend of Blue Eyes White Dragon', set_code: 'LOB', num_of_cards: 126, tcg_date: '2002-03-08' },
    { set_name: 'Speed Duel: Battle City Box', set_code: 'SBCB', num_of_cards: 300, tcg_date: '2020-10-30' },
    { set_name: 'Absolute Powerforce', set_code: 'ABPF', num_of_cards: 100, tcg_date: '2010-02-16' },
    { set_name: 'Absolute Powerforce: Special Edition', set_code: 'ABPF', num_of_cards: 3, tcg_date: '2010-05-04' },
  ]
  const cards: YgoCard[] = [
    {
      id: 46986420,
      name: 'Dark Magician',
      type: 'Normal Monster',
      frameType: 'normal',
      card_sets: [
        { set_name: 'Speed Duel: Battle City Box', set_code: 'SBCB-EN001', set_rarity: 'Secret Rare', set_rarity_code: '(ScR)' },
        { set_name: 'Speed Duel: Battle City Box', set_code: 'SBCB-EN001', set_rarity: 'Common', set_rarity_code: '(C)' },
        { set_name: 'Legend of Blue Eyes White Dragon', set_code: 'LOB-EN005', set_rarity: 'Ultra Rare', set_rarity_code: '(UR)' },
        { set_name: 'KC Grand Tournament 2021 prize card', set_code: '2021-EN001', set_rarity: 'Extra Secret Rare', set_rarity_code: '' },
      ],
      card_images: [{ id: 46986420 }, { id: 46986414 }],
    },
    {
      id: 84013237,
      name: 'Number 39: Utopia',
      type: 'XYZ Monster',
      frameType: 'xyz',
      card_sets: [{ set_name: 'Absolute Powerforce: Special Edition', set_code: 'ABPF-ENSE1', set_rarity: 'Super Rare' }],
      card_images: [{ id: 84013237 }],
    },
    { id: 300101001, name: 'Destiny Draw', type: 'Skill Card', frameType: 'skill', card_sets: [{ set_name: 'x', set_code: 'SBCB-ENS01' }] },
  ]
  const catalog = { cards: [{ id: '46986420' }, { id: '84013237' }] as unknown as OverlayCard[] }

  test('rarity keys: the short code, else the name', () => {
    expect(yugiohRarityKey({ set_rarity: 'Ultra Rare', set_rarity_code: '(UR)' })).toBe('UR')
    expect(yugiohRarityKey({ set_rarity: 'Extra Secret Rare', set_rarity_code: '' })).toBe('Extra Secret Rare')
    expect(yugiohRarityKey({})).toBe('-')
  })

  test('one row per code and rarity, oldest first, every one naming the main art', () => {
    const { file, unmatched } = buildYugiohPrintings(cards, sets, catalog)
    expect(unmatched).toBe(1)
    expect(file.gameId).toBe('yugioh')
    expect(file.printings.map((p) => p.id)).toEqual([
      '46986420:LOB-EN005:UR',
      '46986420:SBCB-EN001:C',
      '46986420:SBCB-EN001:ScR',
      // Undated product (not in cardsets): last.
      '46986420:2021-EN001:Extra Secret Rare',
      '84013237:ABPF-ENSE1:Super Rare',
    ])
    expect(file.printings[0]).toEqual({
      id: '46986420:LOB-EN005:UR',
      cardId: '46986420',
      set: 'LOB',
      number: 'EN005',
      art: '46986420',
      printCode: 'LOB-EN005',
      rarity: 'Ultra Rare',
    })
    // A product sharing its set code with a bigger one keeps its own name and date.
    expect(file.printings[4]).toMatchObject({
      set: 'ABPF',
      setName: 'Absolute Powerforce: Special Edition',
      releasedAt: '2010-05-04',
    })
    expect(file.sets.ABPF).toEqual({ name: 'Absolute Powerforce', releasedAt: '2010-02-16' })
    expect(file.sets['2021']).toEqual({ name: 'KC Grand Tournament 2021 prize card' })
  })

  test('the art key is the recognizer print id, taken as is', () => {
    const { file } = buildYugiohPrintings(cards, sets, catalog)
    const art = resolveArtIds(file.printings, ['46986420', '46986414', '84013237'])
    expect(art.get('46986420:LOB-EN005:UR')).toBe('46986420')
    expect(art.get('84013237:ABPF-ENSE1:Super Rare')).toBe('84013237')
    // An art the recognizer lacks joins nothing.
    expect(resolveArtIds(file.printings, ['46986414']).get('46986420:LOB-EN005:UR')).toBeUndefined()
  })
})

describe('printingLanguageKey', () => {
  test('is set/number, and null without a number', async () => {
    const { printingLanguageKey } = await import('./types')
    expect(printingLanguageKey({ set: 'm10', number: '146' })).toBe('m10/146')
    expect(printingLanguageKey({ set: 'm10' })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Pokémon: TCGdex cards-database variants, as the literal reader returns them
// ---------------------------------------------------------------------------

describe('Pokémon printings', () => {
  const catalog = {
    sets: [{ code: 'sv08.5', name: 'Prismatic Evolutions', releaseDate: '2025-01-17', cardCount: 2 }, { code: 'base1', name: 'Base Set', releaseDate: '1999-01-09', cardCount: 1 }],
    cards: [
      { id: 'sv08.5-001', name: 'Exeggcute', setCode: 'sv08.5', number: '001' },
      { id: 'base1-4', name: 'Charizard', setCode: 'base1', number: '4' },
      { id: 'sv08.5-999', name: 'Not in the database', setCode: 'sv08.5', number: '999' },
    ] as unknown as OverlayCard[],
  }
  const database = new Map<string, { [key: string]: import('../sources/tcgdex-database').Literal }>([
    [
      'sv08.5-001',
      {
        variants: [
          { type: 'normal', thirdParty: { cardmarket: 805390 } },
          { type: 'reverse' },
          { type: 'reverse', foil: 'pokeball' },
          { type: 'reverse', foil: 'masterball' },
          // Listed twice upstream: kept once.
          { type: 'reverse', foil: 'masterball' },
          { type: 'normal', stamp: ['set-logo'] },
        ],
      },
    ],
    [
      'base1-4',
      {
        variants: [
          // The 1st edition is listed first; the plain printing is still the unlimited one.
          { type: 'holo', subtype: 'shadowless', stamp: ['1st-edition'] },
          { type: 'holo', subtype: 'unlimited' },
          { type: 'holo', subtype: 'shadowless' },
          { type: 'holo', size: 'jumbo', stamp: ['jason-klaczynski'] },
        ],
      },
    ],
  ])

  test('the plain variant keeps the card id; the others are <card>~<variant>', async () => {
    const { buildPokemonPrintings } = await import('./pokemon')
    const { file, described } = buildPokemonPrintings(database, catalog, 'T')
    expect(described).toBe(2)
    const ids = file.printings.map((p) => p.id)
    expect(ids).toEqual([
      'sv08.5-001',
      'sv08.5-001~reverse',
      'sv08.5-001~reverse-pokeball',
      'sv08.5-001~reverse-masterball',
      'sv08.5-001~normal-set-logo',
      'base1-4',
      'base1-4~holo-shadowless-1st-edition',
      'base1-4~holo-shadowless',
      'base1-4~holo-jumbo-jason-klaczynski',
      'sv08.5-999',
    ])
    const byId = new Map(file.printings.map((p) => [p.id, p]))
    expect(byId.get('sv08.5-001')).toEqual({ id: 'sv08.5-001', cardId: 'sv08.5-001', set: 'sv08.5', number: '001', art: 'sv08.5-001', finishes: ['normal'] })
    expect(byId.get('sv08.5-001~reverse-pokeball')).toMatchObject({ finishes: ['reverse holo'], treatments: ['Poké Ball pattern'] })
    expect(byId.get('sv08.5-001~normal-set-logo')?.treatments).toEqual(['Set logo stamp'])
    expect(byId.get('base1-4')).toMatchObject({ finishes: ['holo'], edition: 'Unlimited' })
    expect(byId.get('base1-4~holo-shadowless-1st-edition')).toMatchObject({ edition: 'First', treatments: ['Shadowless'] })
    expect(byId.get('base1-4~holo-jumbo-jason-klaczynski')?.treatments).toEqual(['Jason Klaczynski stamp', 'Jumbo'])
    // A card the database does not describe is still its own printing.
    expect(byId.get('sv08.5-999')).toEqual({ id: 'sv08.5-999', cardId: 'sv08.5-999', set: 'sv08.5', number: '999', art: 'sv08.5-999' })
    expect(file.sets['sv08.5']).toEqual({ name: 'Prismatic Evolutions', releasedAt: '2025-01-17' })
    // Every variant shows the card's artwork, the recognizer's print id.
    expect(resolveArtIds(file.printings, ['sv08.5-001']).get('sv08.5-001~reverse-masterball')).toBe('sv08.5-001')
  })

  test('labels', async () => {
    const { pokemonPatternLabel, pokemonStampLabel } = await import('./pokemon')
    expect(pokemonPatternLabel('masterball')).toBe('Master Ball pattern')
    expect(pokemonPatternLabel('cosmos')).toBe('Cosmos holo')
    expect(pokemonPatternLabel('rainbow')).toBe('Rainbow foil')
    expect(pokemonStampLabel('staff')).toBe('Staff stamp')
    expect(pokemonStampLabel('poke-ball-league')).toBe('Poké Ball League stamp')
    expect(pokemonStampLabel('top-sixteen')).toBe('Top sixteen stamp')
    expect(pokemonStampLabel('worlds-2010')).toBe('Worlds 2010 stamp')
  })
})
