import { describe, expect, test } from 'bun:test'
import {
  normalizeSwu,
  normalizeSwuCard,
  normalizeSwuSets,
  swuCardId,
  swuIsLandscape,
  swuNumber,
  swuStrings,
  type SwuCard,
  type SwuMetaSet,
} from './swu'

const CDN = 'https://cdn.swu-db.com/images/cards'

const metaSets: SwuMetaSet[] = [
  { code: 'SOR', name: 'Spark of Rebellion', releaseDate: '2024-03-08' },
  { code: 'SHD', name: 'Shadows of the Galaxy', releaseDate: '2024-07-12' },
]

/** Real bulk rows: note the DynamoDB-wrapped Aspects and the string numbers. */
const unit: SwuCard = {
  Set: 'SOR',
  Number: '059',
  Name: '2-1B Surgical Droid',
  Type: 'Unit',
  Aspects: [{ S: 'Vigilance' }],
  Traits: [{ S: 'DROID' }],
  Arenas: ['Ground'],
  cid: '5449704164',
  Cost: '1',
  Power: '1',
  HP: '3',
  FrontText: 'On Attack: You may heal 2 damage from another unit.',
  DoubleSided: false,
  Rarity: 'Common',
  Unique: false,
  Artist: 'Hoan Nguyen',
  VariantType: 'Normal',
  FrontArt: `${CDN}/SOR/059.png`,
  tcgplayerId: '540180',
}

const leader: SwuCard = {
  Set: 'SOR',
  Number: '015',
  Name: 'Boba Fett',
  Subtitle: 'Collecting the Bounty',
  Type: 'Leader',
  Aspects: [{ S: 'Cunning' }, { S: 'Villainy' }],
  Traits: [{ S: 'UNDERWORLD' }, { S: 'BOUNTY HUNTER' }],
  Arenas: ['Ground'],
  cid: '4626028465',
  Cost: '5',
  Power: '4',
  HP: '7',
  FrontText: 'When an enemy unit leaves play: You may exhaust this leader.',
  EpicAction: 'Epic Action: If you control 5 or more resources, deploy this leader.',
  DoubleSided: true,
  BackArt: `${CDN}/SOR/015-b.png`,
  BackText: 'When this unit completes an attack: ready up to 2 resources.',
  Rarity: 'Common',
  Unique: true,
  VariantType: 'Normal',
  FrontArt: `${CDN}/SOR/015.png`,
}

/** Bases carry no Cost, no Power and no Traits — only the HP that is the life total. */
const base: SwuCard = {
  Set: 'SOR',
  Number: '029',
  Name: "Administrator's Tower",
  Subtitle: 'Cloud City',
  Type: 'Base',
  Aspects: [{ S: 'Cunning' }],
  cid: '8129465864',
  HP: '30',
  DoubleSided: false,
  Rarity: 'Common',
  Unique: false,
  VariantType: 'Normal',
  FrontArt: `${CDN}/SOR/029.png`,
}

describe('swuStrings', () => {
  test('reads the bulk endpoint DynamoDB shape and the single-card plain shape alike', () => {
    expect(swuStrings([{ S: 'Cunning' }, { S: 'Villainy' }])).toEqual(['Cunning', 'Villainy'])
    expect(swuStrings(['Cunning', 'Villainy'])).toEqual(['Cunning', 'Villainy'])
    expect(swuStrings(undefined)).toEqual([])
  })

  test('keeps repeats, because a doubled aspect is a real cost rule', () => {
    expect(swuStrings([{ S: 'Aggression' }, { S: 'Aggression' }])).toEqual(['Aggression', 'Aggression'])
  })

  test('drops blanks and entries with no value', () => {
    expect(swuStrings([{ S: '' }, {}, ' Cunning '])).toEqual(['Cunning'])
  })
})

describe('swuNumber', () => {
  test('parses the string stats and returns null for a stat the card does not print', () => {
    expect(swuNumber('5')).toBe(5)
    expect(swuNumber('0')).toBe(0)
    expect(swuNumber('')).toBeNull()
    expect(swuNumber(undefined)).toBeNull()
  })
})

describe('swuCardId', () => {
  test('is the SET_NNN id every SWU deck tool writes', () => {
    expect(swuCardId('SOR', '005')).toBe('SOR_005')
    expect(swuCardId('sor', '029')).toBe('SOR_029')
  })
})

describe('swuIsLandscape', () => {
  test('leaders and bases are printed sideways, everything else is not', () => {
    expect(swuIsLandscape('Leader')).toBe(true)
    expect(swuIsLandscape('Base')).toBe(true)
    expect(swuIsLandscape('Unit')).toBe(false)
    expect(swuIsLandscape('Event')).toBe(false)
  })
})

describe('normalizeSwuCard', () => {
  const names = new Map(metaSets.map((set) => [set.code, set.name]))

  test('normalizes a unit, unwrapping aspects and coercing the string stats', () => {
    const card = normalizeSwuCard(unit, names)
    if (typeof card === 'string') throw new Error(card)
    expect(card).toMatchObject({
      id: 'SOR_059',
      name: '2-1B Surgical Droid',
      setCode: 'SOR',
      setName: 'Spark of Rebellion',
      number: '059',
      type: 'Unit',
      cost: 1,
      colors: ['vigilance'],
      subtypes: ['DROID'],
    })
    expect(card.extra).toMatchObject({ cid: '5449704164', power: 1, hp: 3, arenas: ['Ground'] })
    expect(card.extra?.horizontal).toBeUndefined()
    expect(card.extra?.orientation).toBeUndefined()
    expect(card.extra?.landscapeImage).toBeUndefined()
  })

  test('a leader is landscape and keeps both faces', () => {
    const card = normalizeSwuCard(leader, names)
    if (typeof card === 'string') throw new Error(card)
    expect(card.id).toBe('SOR_015')
    expect(card.subtitle).toBe('Collecting the Bounty')
    expect(card.colors).toEqual(['cunning', 'villainy'])
    expect(card.extra).toMatchObject({
      horizontal: true,
      // SWU-DB serves leaders and bases as landscape files, already upright:
      // the overlays must not give them the quarter turn a Lorcana location or
      // a Flesh and Blood split card needs.
      orientation: 'landscape',
      landscapeImage: true,
      doubleSided: true,
      backArt: `${CDN}/SOR/015-b.png`,
      epicAction: 'Epic Action: If you control 5 or more resources, deploy this leader.',
    })
  })

  test("a base's HP is the player's whole life total, and is not a constant 30", () => {
    const card = normalizeSwuCard(base, names)
    if (typeof card === 'string') throw new Error(card)
    expect(card.extra?.baseHp).toBe(30)
    expect(card.cost).toBeNull()

    const colossus = normalizeSwuCard({ ...base, Number: '021', Set: 'JTL', HP: '35' }, names)
    if (typeof colossus === 'string') throw new Error(colossus)
    expect(colossus.extra?.baseHp).toBe(35)
  })

  test('a doubled aspect is deduped for the identity chips but kept in extra', () => {
    const doubled = normalizeSwuCard(
      { ...unit, Number: '155', Name: 'Aggression', Aspects: [{ S: 'Aggression' }, { S: 'Aggression' }] },
      names,
    )
    if (typeof doubled === 'string') throw new Error(doubled)
    expect(doubled.colors).toEqual(['aggression'])
    expect(doubled.extra?.aspects).toEqual(['Aggression', 'Aggression'])
  })

  test('a base with no aspect at all normalizes rather than throwing', () => {
    const lake = normalizeSwuCard({ ...base, Set: 'JTL', Number: '031', Aspects: [] }, names)
    if (typeof lake === 'string') throw new Error(lake)
    expect(lake.colors).toEqual([])
  })

  test('foil reprints are skipped; reprints with their own art are cards, flagged', () => {
    for (const variant of ['Foil', 'Hyperspace Foil', 'Prestige Foil']) {
      expect(normalizeSwuCard({ ...unit, VariantType: variant }, names)).toBe('foil')
    }
    for (const variant of ['Hyperspace', 'Showcase', 'Prestige', 'Serialized', 'Prestige Serialized']) {
      const card = normalizeSwuCard({ ...unit, Number: '317', VariantType: variant }, names)
      if (typeof card === 'string') throw new Error(card)
      expect(card.id).toBe('SOR_317')
      expect(card.extra?.variant).toBe(variant)
    }
    const standard = normalizeSwuCard(unit, names)
    if (typeof standard === 'string') throw new Error(standard)
    expect(standard.extra?.variant).toBeUndefined()
  })

  test('rejects a row with no art or no number', () => {
    expect(normalizeSwuCard({ ...unit, FrontArt: '' }, names)).toBe('no_image')
    expect(normalizeSwuCard({ ...unit, Number: '' }, names)).toBe('no_number')
  })
})

describe('normalizeSwuSets', () => {
  test('names and dates the sets from the meta list, newest first', () => {
    const cards = [unit, { ...unit, Set: 'SHD', Number: '001' }]
      .map((card) => normalizeSwuCard(card, new Map(metaSets.map((set) => [set.code, set.name]))))
      .filter((card): card is Exclude<typeof card, string> => typeof card !== 'string')
    expect(normalizeSwuSets(metaSets, cards)).toEqual([
      { code: 'SHD', name: 'Shadows of the Galaxy', releaseDate: '2024-07-12', cardCount: 1 },
      { code: 'SOR', name: 'Spark of Rebellion', releaseDate: '2024-03-08', cardCount: 1 },
    ])
  })

  test('a set the meta list does not know still ships, under its code', () => {
    const card = normalizeSwuCard({ ...unit, Set: 'HMW' }, new Map())
    if (typeof card === 'string') throw new Error(card)
    expect(normalizeSwuSets(metaSets, [card])).toEqual([{ code: 'HMW', name: 'HMW', cardCount: 1 }])
  })
})

describe('normalizeSwu', () => {
  test('keeps the standard cards and their own-art reprints, and counts what it dropped', () => {
    const { file, skipped } = normalizeSwu(
      [
        unit,
        leader,
        base,
        { ...unit, Number: '325', VariantType: 'Hyperspace' },
        // The same id twice: the first wins.
        { ...unit, VariantType: 'Showcase' },
        { ...leader, VariantType: 'Foil' },
      ],
      metaSets,
    )
    expect(file.gameId).toBe('swu')
    expect(file.cards.map((card) => card.id)).toEqual(['SOR_059', 'SOR_015', 'SOR_029', 'SOR_325'])
    expect(skipped).toEqual({ foil: 1, duplicate: 1, no_image: 0, no_number: 0 })
  })
})
