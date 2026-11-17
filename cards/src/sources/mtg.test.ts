import { describe, expect, test } from 'bun:test'
import {
  chooseMtgPrinting,
  MTG_LANGUAGES,
  mtgCatalogBuilder,
  mtgPrimaryType,
  mtgSubtypes,
  normalizeMtg,
  normalizeMtgCard,
  normalizeMtgTranslation,
  mtgTranslationIndex,
  type MtgPrintingRef,
  type ScryfallCard,
  type ScryfallSet,
} from './mtg'

const bolt: ScryfallCard = {
  id: '7673784e-db4b-43a1-8d55-1bb9fc1e284f',
  oracle_id: '4457ed35-7c10-48c8-9776-456485fdf070',
  name: 'Lightning Bolt',
  layout: 'normal',
  type_line: 'Instant',
  oracle_text: 'Lightning Bolt deals 3 damage to any target.',
  mana_cost: '{R}',
  cmc: 1,
  colors: ['R'],
  color_identity: ['R'],
  rarity: 'uncommon',
  artist: 'Christopher Moeller',
  set: 'm10',
  set_name: 'Magic 2010',
  set_type: 'core',
  collector_number: '146',
  image_uris: {
    small: 'https://cards.scryfall.io/small/front/7/6/bolt.jpg',
    normal: 'https://cards.scryfall.io/normal/front/7/6/bolt.jpg',
    thumb: 'https://cards.scryfall.io/thumb/front/7/6/bolt.webp',
    display: 'https://cards.scryfall.io/display/front/7/6/bolt.webp',
  },
}

const mountain: ScryfallCard = {
  id: 'mountain-id',
  name: 'Mountain',
  layout: 'normal',
  type_line: 'Basic Land — Mountain',
  cmc: 0,
  colors: [],
  color_identity: ['R'],
  set: 'm10',
  set_name: 'Magic 2010',
  collector_number: '242',
  image_uris: { normal: 'https://cards.scryfall.io/normal/front/m/o/mountain.jpg' },
}

/** A modal double-faced card: no root images, no root oracle text. */
const dfc: ScryfallCard = {
  id: 'dfc-id',
  name: 'Agadeem’s Awakening // Agadeem, the Undercrypt',
  layout: 'modal_dfc',
  cmc: 6,
  color_identity: ['B'],
  set: 'znr',
  set_name: 'Zendikar Rising',
  collector_number: '90',
  card_faces: [
    {
      name: "Agadeem's Awakening",
      type_line: 'Sorcery',
      oracle_text: 'Return creature cards from your graveyard.',
      mana_cost: '{X}{B}{B}{B}',
      colors: ['B'],
      image_uris: { normal: 'https://cards.scryfall.io/normal/front/a/g/agadeem.jpg' },
    },
    {
      name: 'Agadeem, the Undercrypt',
      type_line: 'Land',
      oracle_text: 'As this land enters, you may pay 3 life.',
      colors: [],
      image_uris: { normal: 'https://cards.scryfall.io/normal/back/a/g/agadeem.jpg' },
    },
  ],
}

const token: ScryfallCard = {
  id: 'token-id',
  name: 'Goblin',
  layout: 'token',
  type_line: 'Token Creature — Goblin',
  set: 'tm10',
  set_name: 'Magic 2010 Tokens',
  set_type: 'token',
  collector_number: '5',
  image_uris: { normal: 'https://cards.scryfall.io/normal/front/g/o/goblin.jpg' },
}

const noImage: ScryfallCard = {
  id: 'no-image-id',
  name: 'Placeholder',
  layout: 'normal',
  type_line: 'Creature — Human',
  set: 'unk',
  set_name: 'Unknown',
  collector_number: '1',
}

const sets: ScryfallSet[] = [
  { code: 'm10', name: 'Magic 2010', released_at: '2009-07-17', card_count: 249, icon_svg_uri: 'https://svgs.scryfall.io/sets/m10.svg' },
  { code: 'znr', name: 'Zendikar Rising', released_at: '2020-09-25', card_count: 280, icon_svg_uri: 'https://svgs.scryfall.io/sets/znr.svg' },
  { code: 'xxx', name: 'Never Used', released_at: '2024-01-01' },
]

describe('mtgPrimaryType', () => {
  test('takes the last word of the supertype half', () => {
    expect(mtgPrimaryType('Legendary Creature — Human Wizard')).toBe('Creature')
    expect(mtgPrimaryType('Basic Land — Mountain')).toBe('Land')
    expect(mtgPrimaryType('Legendary Artifact Creature — Equipment')).toBe('Creature')
    expect(mtgPrimaryType('Instant')).toBe('Instant')
    expect(mtgPrimaryType('Battle — Siege')).toBe('Battle')
    expect(mtgPrimaryType('Kindred Instant — Elf')).toBe('Instant')
    // Un-set casing is normalized so the type facet has one 'Instant'.
    expect(mtgPrimaryType('instant')).toBe('Instant')
    expect(mtgPrimaryType('')).toBe('')
  })

  test('subtypes come from the half after the dash', () => {
    expect(mtgSubtypes('Legendary Creature — Human Wizard')).toEqual(['Human', 'Wizard'])
    expect(mtgSubtypes('Instant')).toEqual([])
  })
})

describe('normalizeMtgCard', () => {
  test('prefers the webp renditions and rounds the mana value', () => {
    const card = normalizeMtgCard(bolt)
    if (typeof card === 'string') throw new Error(`unexpected skip: ${card}`)
    expect(card.id).toBe(bolt.id)
    expect(card.type).toBe('Instant')
    expect(card.colors).toEqual(['R'])
    expect(card.cost).toBe(1)
    expect(card.number).toBe('146')
    expect(card.imageSmall).toBe('https://cards.scryfall.io/thumb/front/7/6/bolt.webp')
    expect(card.imageLarge).toBe('https://cards.scryfall.io/display/front/7/6/bolt.webp')
    expect(card.extra).toMatchObject({ manaCost: '{R}', layout: 'normal', colorIdentity: ['R'] })
    expect(card.extra?.identityIgnored).toBeUndefined()
    expect(card.subtitle).toBeUndefined()
  })

  test('marks lands identityIgnored so they never define a deck identity', () => {
    const card = normalizeMtgCard(mountain)
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.type).toBe('Land')
    expect(card.subtypes).toEqual(['Mountain'])
    expect(card.colors).toEqual([])
    expect(card.extra?.identityIgnored).toBe(true)
  })

  test('reads a double-faced card off its faces', () => {
    const card = normalizeMtgCard(dfc)
    if (typeof card === 'string') throw new Error('unexpected skip')
    expect(card.type).toBe('Sorcery')
    // The front face names the card; the back becomes the subtitle.
    expect(card.name).toBe("Agadeem's Awakening")
    expect(card.subtitle).toBe('Agadeem, the Undercrypt')
    expect(card.colors).toEqual(['B'])
    expect(card.imageLarge).toBe('https://cards.scryfall.io/normal/front/a/g/agadeem.jpg')
    expect(card.text).toContain(' // ')
    expect(card.extra?.manaCost).toBe('{X}{B}{B}{B}')
  })

  test('skips tokens and imageless printings', () => {
    expect(normalizeMtgCard(token)).toBe('layout')
    expect(normalizeMtgCard({ ...token, layout: 'normal' })).toBe('set_type')
    expect(normalizeMtgCard(noImage)).toBe('no_image')
  })
})

describe('normalizeMtg', () => {
  test('builds a v1 file with only the sets that hold cards, newest first', () => {
    const { file, skipped } = normalizeMtg([bolt, mountain, dfc, token, noImage], sets, '2026-09-06T00:00:00.000Z')
    expect(file.gameId).toBe('mtg')
    expect(file.version).toBe(1)
    expect(file.fetchedAt).toBe('2026-09-06T00:00:00.000Z')
    expect(file.source.name).toBe('Scryfall')
    expect(file.cards).toHaveLength(3)
    expect(skipped).toEqual({ layout: 1, set_type: 0, no_image: 1, no_type: 0 })
    expect(file.sets.map((set) => set.code)).toEqual(['znr', 'm10'])
    expect(file.sets[0]).toMatchObject({ releaseDate: '2020-09-25', cardCount: 1 })
    expect(file.sets[1]).toMatchObject({ cardCount: 2, iconUrl: 'https://svgs.scryfall.io/sets/m10.svg' })
  })

  test('never emits undefined-valued keys', () => {
    const { file } = normalizeMtg([mountain], sets)
    expect(JSON.stringify(file.cards[0])).not.toContain('undefined')
    expect(Object.keys(file.cards[0]!)).not.toContain('subtitle')
  })
})

// ---------------------------------------------------------------------------
// Language sidecars
// ---------------------------------------------------------------------------

/** The French Lightning Bolt, in the same set as the base printing. */
const boltFr: ScryfallCard = {
  id: 'fr-bolt-m10',
  oracle_id: bolt.oracle_id,
  lang: 'fr',
  name: 'Lightning Bolt',
  printed_name: 'Foudre',
  layout: 'normal',
  set: 'm10',
  set_name: 'Magic 2010',
  set_type: 'core',
  released_at: '2009-07-17',
  collector_number: '146',
  image_uris: {
    small: 'https://cards.scryfall.io/small/front/f/r/fr-bolt-m10.jpg',
    normal: 'https://cards.scryfall.io/normal/front/f/r/fr-bolt-m10.jpg',
    thumb: 'https://cards.scryfall.io/thumb/front/f/r/fr-bolt-m10.webp',
    display: 'https://cards.scryfall.io/display/front/f/r/fr-bolt-m10.webp',
  },
}

/** The same card in a newer set, so the two have to be ranked. */
const boltFrNewer: ScryfallCard = {
  ...boltFr,
  id: 'fr-bolt-msc',
  set: 'msc',
  set_name: 'Marvel Super Heroes Commander',
  set_type: 'commander',
  released_at: '2026-06-26',
  collector_number: '203',
  image_uris: { display: 'https://cards.scryfall.io/display/front/f/r/fr-bolt-msc.webp' },
}

/** A localized modal DFC: no root printed_name, one per face instead. */
const dfcFr: ScryfallCard = {
  id: 'fr-dfc',
  oracle_id: 'dfc-oracle-id',
  lang: 'fr',
  name: "Agadeem's Awakening // Agadeem, the Undercrypt",
  layout: 'modal_dfc',
  set: 'znr',
  set_name: 'Zendikar Rising',
  set_type: 'expansion',
  released_at: '2020-09-25',
  collector_number: '90',
  card_faces: [
    {
      name: "Agadeem's Awakening",
      printed_name: "Éveil d'Agadeem",
      type_line: 'Sorcery',
      image_uris: {
        thumb: 'https://cards.scryfall.io/thumb/front/f/r/fr-dfc.webp',
        display: 'https://cards.scryfall.io/display/front/f/r/fr-dfc.webp',
      },
    },
    {
      name: 'Agadeem, the Undercrypt',
      printed_name: 'Agadeem, la crypte inférieure',
      type_line: 'Land',
      image_uris: { display: 'https://cards.scryfall.io/display/back/f/r/fr-dfc.webp' },
    },
  ],
}

/** Sets a localized name but no art of its own — art still comes from the row. */
const boltJa: ScryfallCard = {
  ...boltFr,
  id: 'ja-bolt',
  lang: 'ja',
  printed_name: '稲妻',
  image_uris: { display: 'https://cards.scryfall.io/display/front/j/a/ja-bolt.webp' },
}

/** The base catalog the sidecars overlay: bolt in m10, the DFC in znr. */
function baseCatalog() {
  const { file } = normalizeMtg([{ ...dfc, oracle_id: 'dfc-oracle-id' }, bolt], sets, '2026-09-06T00:00:00.000Z')
  return file
}

describe('mtgCatalogBuilder: a card keeps the printing the catalog holds', () => {
  const BOLT_ORACLE = bolt.oracle_id!
  /** Scryfall's new pick for the same card: another printing, another id, another set. */
  const boltJ25: ScryfallCard = {
    ...bolt,
    id: 'f679da19-5dac-4be6-983d-fee7e80cdb9c',
    set: 'j25',
    set_name: 'Foundations Jumpstart',
    collector_number: '541',
    artist: 'Someone Else',
    image_uris: { normal: 'https://cards.scryfall.io/normal/front/f/6/bolt-j25.jpg' },
  }
  const shock: ScryfallCard = { ...bolt, id: 'shock-id', oracle_id: 'shock-oracle', name: 'Shock', collector_number: '155' }
  const previous = [{ id: bolt.id, extra: { oracleId: BOLT_ORACLE } }]

  const build = (previousCards: typeof previous, representatives: ScryfallCard[], printings: ScryfallCard[] = []) => {
    const builder = mtgCatalogBuilder(previousCards)
    for (const raw of representatives) builder.add(raw)
    const wanted = [...builder.wanted]
    for (const raw of printings) builder.addPrinting(raw)
    return { wanted, ...builder.finish() }
  }

  test('without a previous catalog every card is its representative, as on a first fetch', () => {
    const result = build([], [boltJ25, shock])
    expect(result.cards.map((card) => card.id)).toEqual([boltJ25.id, 'shock-id'])
    expect(result.wanted).toEqual([])
    expect(result).toMatchObject({ kept: 0, added: 2, orphaned: [], reissued: [] })
  })

  test('an unmoved representative needs nothing from default_cards', () => {
    const result = build(previous, [bolt, shock])
    expect(result.wanted).toEqual([])
    expect(result.cards.map((card) => card.id)).toEqual([bolt.id, 'shock-id'])
    expect(result).toMatchObject({ kept: 0, added: 1 })
  })

  test('a moved representative re-ids nothing: the card stays the printing it was, whole', () => {
    // default_cards holds every printing; the builder picks out the one it asked for.
    const result = build(previous, [boltJ25, shock], [shock, boltJ25, bolt])
    expect(result.wanted).toEqual([bolt.id])
    expect(result.cards.map((card) => card.id)).toEqual([bolt.id, 'shock-id'])
    // Not the old id over the new printing's fields: the row IS the old printing.
    expect(result.cards[0]).toEqual(normalizeMtgCard(bolt) as never)
    expect(result.cards[0]).toMatchObject({ setCode: 'm10', number: '146', artist: 'Christopher Moeller' })
    expect(result).toMatchObject({ kept: 1, added: 1, orphaned: [], reissued: [] })
  })

  test('the kept printing is read fresh, not copied from the previous catalog', () => {
    const rescanned = { ...bolt, oracle_text: 'Errata.', image_uris: { normal: 'https://cards.scryfall.io/normal/front/7/6/bolt.jpg?2' } }
    const [card] = build(previous, [boltJ25], [rescanned]).cards
    expect(card).toMatchObject({ id: bolt.id, text: 'Errata.', imageLarge: 'https://cards.scryfall.io/normal/front/7/6/bolt.jpg?2' })
  })

  test('the catalog keeps the order of oracle_cards, whichever printing each card is', () => {
    const result = build(previous, [shock, boltJ25, mountain], [bolt])
    expect(result.cards.map((card) => card.name)).toEqual(['Shock', 'Lightning Bolt', 'Mountain'])
  })

  test('a printing Scryfall no longer serves leaves its id on the card, over the representative', () => {
    const result = build(previous, [boltJ25], [])
    expect(result.cards).toHaveLength(1)
    expect(result.cards[0]).toMatchObject({ id: bolt.id, setCode: 'j25', number: '541' })
    expect(result).toMatchObject({ kept: 0, orphaned: [bolt.id], reissued: [] })
  })

  test('so does a printing that lost its image', () => {
    const result = build(previous, [boltJ25], [{ ...bolt, image_uris: undefined }])
    expect(result.cards[0]).toMatchObject({ id: bolt.id, setCode: 'j25' })
    expect(result.orphaned).toEqual([bolt.id])
  })

  test('a printing moved to another oracle id is that card now: the one it left takes a new id', () => {
    // Scryfall re-filed the M10 printing under another card, whose representative it became.
    const refiled = { ...bolt, oracle_id: 'other-oracle', name: 'Lightning Bolt (misfiled)' }
    const result = build(previous, [boltJ25, refiled], [refiled, boltJ25])
    expect(result.cards.map((card) => [card.id, card.extra?.oracleId])).toEqual([
      [boltJ25.id, BOLT_ORACLE],
      [bolt.id, 'other-oracle'],
    ])
    expect(result.reissued).toEqual([`${bolt.id} -> ${boltJ25.id}`])
    expect(result.orphaned).toEqual([])
  })

  test('an id another card took is never handed out twice', () => {
    // The two bulk files disagree: default_cards lacks the printing, oracle_cards names it for another card.
    const taker = { ...shock, id: bolt.id }
    const result = build(previous, [boltJ25, taker], [])
    expect(new Set(result.cards.map((card) => card.id)).size).toBe(2)
    expect(result.reissued).toEqual([`${bolt.id} -> ${boltJ25.id}`])
  })

  test('a card whose oracle id is gone is not carried over: removing a card is not this function’s call', () => {
    const result = build([...previous, { id: 'gone-id', extra: { oracleId: 'gone-oracle' } }], [bolt])
    expect(result.cards.map((card) => card.id)).toEqual([bolt.id])
  })

  test('a kept card whose rows are both unusable is skipped, and counted', () => {
    const token = { ...boltJ25, layout: 'token' }
    const result = build(previous, [token], [])
    expect(result.cards).toEqual([])
    expect(result.skipped.layout).toBe(1)
  })

  test('normalizeMtg carries the ids over, and the sets follow the printings kept', () => {
    const sets: ScryfallSet[] = [
      { code: 'm10', name: 'Magic 2010', released_at: '2009-07-17' },
      { code: 'j25', name: 'Foundations Jumpstart', released_at: '2024-11-15' },
    ]
    const { file } = normalizeMtg([boltJ25], sets, '2026-01-01T00:00:00.000Z', previous, [bolt, boltJ25])
    expect(file.cards.map((card) => card.id)).toEqual([bolt.id])
    expect(file.sets.map((set) => set.code)).toEqual(['m10'])
    // Fetching again from that catalog changes nothing.
    const again = normalizeMtg([boltJ25], sets, '2026-01-01T00:00:00.000Z', file.cards, [bolt, boltJ25])
    expect(again.file.cards).toEqual(file.cards)
  })
})

describe('MTG_LANGUAGES', () => {
  test('is the ten printed languages and never English', () => {
    expect(MTG_LANGUAGES).toEqual(['es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'ru', 'zhs', 'zht'])
    expect(MTG_LANGUAGES).not.toContain('en')
    // The joke/fragment languages Scryfall also carries stay out.
    for (const excluded of ['he', 'la', 'grc', 'ar', 'sa', 'ph']) {
      expect(MTG_LANGUAGES).not.toContain(excluded)
    }
  })
})

describe('normalizeMtgTranslation', () => {
  test('printed_name becomes the name, with the webp renditions preferred', () => {
    expect(normalizeMtgTranslation(boltFr)).toEqual({
      name: 'Foudre',
      imageSmall: 'https://cards.scryfall.io/thumb/front/f/r/fr-bolt-m10.webp',
      imageLarge: 'https://cards.scryfall.io/display/front/f/r/fr-bolt-m10.webp',
    })
  })

  test('a multi-face printing localizes the front as name and the back as subtitle', () => {
    expect(normalizeMtgTranslation(dfcFr)).toEqual({
      name: "Éveil d'Agadeem",
      subtitle: 'Agadeem, la crypte inférieure',
      imageSmall: 'https://cards.scryfall.io/thumb/front/f/r/fr-dfc.webp',
      imageLarge: 'https://cards.scryfall.io/display/front/f/r/fr-dfc.webp',
    })
  })

  test('a printing with no printed_name keeps the English name and overrides the art only', () => {
    const translation = normalizeMtgTranslation({ ...boltFr, printed_name: undefined })
    expect(translation).not.toBeNull()
    expect(translation?.name).toBeUndefined()
    expect(translation?.imageLarge).toBe('https://cards.scryfall.io/display/front/f/r/fr-bolt-m10.webp')
  })

  test('drops a printing with neither art nor a localized name, and token layouts', () => {
    expect(normalizeMtgTranslation({ ...boltFr, printed_name: undefined, image_uris: undefined })).toBeNull()
    expect(normalizeMtgTranslation({ ...boltFr, layout: 'token' })).toBeNull()
    expect(normalizeMtgTranslation({ ...boltFr, set_type: 'memorabilia' })).toBeNull()
    // A localized name with no art is still worth storing.
    expect(normalizeMtgTranslation({ ...boltFr, image_uris: undefined })).toEqual({ name: 'Foudre' })
  })

  test('never emits undefined-valued keys', () => {
    expect(JSON.stringify(normalizeMtgTranslation(boltFrNewer))).not.toContain('undefined')
    expect(Object.keys(normalizeMtgTranslation(boltFrNewer)!)).not.toContain('subtitle')
  })
})

describe('chooseMtgPrinting', () => {
  const m10: MtgPrintingRef = { id: 'aaa', setCode: 'm10', releaseDate: '2009-07-17' }
  const msc: MtgPrintingRef = { id: 'bbb', setCode: 'msc', releaseDate: '2026-06-26' }
  const sos: MtgPrintingRef = { id: 'ccc', setCode: 'sos', releaseDate: '2026-04-24' }

  test('prefers the base card’s own set whatever the dates say', () => {
    expect(chooseMtgPrinting(m10, msc, 'm10')).toBe(m10)
    expect(chooseMtgPrinting(msc, m10, 'm10')).toBe(m10)
  })

  test('falls back to the newest set when neither matches the base card', () => {
    expect(chooseMtgPrinting(m10, msc, 'znr')).toBe(msc)
    expect(chooseMtgPrinting(sos, msc, 'znr')).toBe(msc)
    expect(chooseMtgPrinting(msc, sos, 'znr')).toBe(msc)
  })

  test('a printing with no known release date loses to one that has one', () => {
    const undated: MtgPrintingRef = { id: 'zzz', setCode: 'unk' }
    expect(chooseMtgPrinting(undated, m10, 'znr')).toBe(m10)
    expect(chooseMtgPrinting(m10, undated, 'znr')).toBe(m10)
  })

  test('ties break on set code then id, so the file is stable across fetches', () => {
    const a: MtgPrintingRef = { id: 'a', setCode: 'aaa', releaseDate: '2020-01-01' }
    const b: MtgPrintingRef = { id: 'b', setCode: 'bbb', releaseDate: '2020-01-01' }
    expect(chooseMtgPrinting(a, b, 'znr')).toBe(a)
    expect(chooseMtgPrinting(b, a, 'znr')).toBe(a)
    const sameSet: MtgPrintingRef = { ...a, id: 'z' }
    expect(chooseMtgPrinting(sameSet, a, 'znr')).toBe(a)
    expect(chooseMtgPrinting(a, sameSet, 'znr')).toBe(a)
  })
})

describe('mtgTranslationIndex', () => {
  test('matches a localized printing back to the base card by oracle id', () => {
    const base = baseCatalog()
    const index = mtgTranslationIndex(base, ['fr'])
    expect(index.add(boltFr)).toBe('kept')
    expect(index.size('fr')).toBe(1)
    expect(index.cards('fr')).toEqual({ [bolt.id]: normalizeMtgTranslation(boltFr)! })
  })

  test('ignores a language that was not requested, English included', () => {
    const index = mtgTranslationIndex(baseCatalog(), ['fr'])
    expect(index.add(boltJa)).toBe('language')
    expect(index.add({ ...boltFr, lang: 'en' })).toBe('language')
    expect(index.add({ ...boltFr, lang: undefined })).toBe('language')
    expect(index.size('fr')).toBe(0)
  })

  test("drops 'en' from the requested languages, since a sidecar is an override", () => {
    const index = mtgTranslationIndex(baseCatalog(), ['en', 'fr'])
    expect(index.languages).toEqual(['fr'])
  })

  test('skips a printing whose oracle id is not in the base catalog', () => {
    const index = mtgTranslationIndex(baseCatalog(), ['fr'])
    expect(index.add({ ...boltFr, oracle_id: 'not-in-the-catalog' })).toBe('unmatched')
    expect(index.add({ ...boltFr, oracle_id: undefined })).toBe('unmatched')
    expect(index.size('fr')).toBe(0)
  })

  test('a placeholder image is not a localized scan: name kept, picture dropped', () => {
    expect(normalizeMtgTranslation({ ...boltFr, image_status: 'placeholder' })).toEqual({ name: 'Foudre' })
    expect(normalizeMtgTranslation({ ...boltFr, image_status: 'lowres' })?.imageLarge).toContain('fr-bolt-m10')
  })

  test('prefers a scanned printing over an unscanned one from the base set', () => {
    const index = mtgTranslationIndex(baseCatalog(), ['fr'])
    expect(index.add({ ...boltFr, image_status: 'placeholder' })).toBe('kept')
    expect(index.add(boltFrNewer)).toBe('replaced')
    expect(index.cards('fr')[bolt.id]?.imageLarge).toContain('fr-bolt-msc')
  })

  test('maps every scanned localized paper printing by set and number', () => {
    const index = mtgTranslationIndex(baseCatalog(), ['fr'])
    index.add(boltFr)
    index.add(boltFrNewer)
    index.add({ ...boltFr, id: 'fr-bolt-unscanned', set: 'a25', collector_number: '141', image_status: 'placeholder' })
    index.add({ ...boltFr, id: 'fr-bolt-arena', set: 'ha1', collector_number: '1', digital: true })
    expect(index.printIds('fr')).toEqual({ 'm10/146': 'fr-bolt-m10', 'msc/203': 'fr-bolt-msc' })
  })

  test('keeps the printing from the base card’s set, whichever order they arrive in', () => {
    const base = baseCatalog()
    const forward = mtgTranslationIndex(base, ['fr'])
    expect(forward.add(boltFrNewer)).toBe('kept')
    expect(forward.add(boltFr)).toBe('replaced')
    expect(forward.cards('fr')[bolt.id]?.imageLarge).toContain('fr-bolt-m10')

    const backward = mtgTranslationIndex(base, ['fr'])
    expect(backward.add(boltFr)).toBe('kept')
    expect(backward.add(boltFrNewer)).toBe('worse')
    expect(backward.cards('fr')[bolt.id]?.imageLarge).toContain('fr-bolt-m10')
  })

  test('falls back to the newest set when the base card’s set was never localized', () => {
    // The DFC's base printing is znr; neither French printing below is.
    const base = baseCatalog()
    const index = mtgTranslationIndex(base, ['fr'])
    const old = { ...dfcFr, id: 'fr-dfc-old', set: 'old', released_at: '2015-01-01' }
    const recent = { ...dfcFr, id: 'fr-dfc-new', set: 'new', released_at: '2025-01-01' }
    expect(index.add(old)).toBe('kept')
    expect(index.add(recent)).toBe('replaced')
    expect(index.add(old)).toBe('worse')
    expect(index.cards('fr')[dfc.id]).toMatchObject({ name: "Éveil d'Agadeem", subtitle: 'Agadeem, la crypte inférieure' })
  })

  test('holds each requested language separately and releases one at a time', () => {
    const index = mtgTranslationIndex(baseCatalog(), ['fr', 'ja'])
    expect(index.add(boltFr)).toBe('kept')
    expect(index.add(boltJa)).toBe('kept')
    expect(index.cards('fr')[bolt.id]?.name).toBe('Foudre')
    expect(index.cards('ja')[bolt.id]?.name).toBe('稲妻')
    index.release('fr')
    expect(index.size('fr')).toBe(0)
    expect(index.size('ja')).toBe(1)
  })
})
