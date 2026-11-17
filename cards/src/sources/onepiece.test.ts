import { describe, expect, test } from 'bun:test'
import {
  limitlessUrl,
  normalizeOnePiece,
  normalizeOnePieceCard,
  normalizeOnePieceLanguage,
  normalizeOnePieceSets,
  onePieceBaseId,
  onePieceImageUrls,
  onePieceNumber,
  onePieceSetCode,
  onePieceSetNames,
  type OnePieceArtSource,
  type PunkRecordsCard,
  type PunkRecordsPacks,
} from './onepiece'

/** `resolveOnePieceArt`'s answer, spelled out by hand for these fixtures. */
function art(entries: Record<string, OnePieceArtSource>): Map<string, OnePieceArtSource> {
  return new Map(Object.entries(entries))
}

const LIMITLESS = 'https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com/one-piece'
const OPTCG = 'https://optcgapi.com/media/static/Card_Images'

const packs: PunkRecordsPacks = {
  '569101': {
    id: '569101',
    raw_title: 'BOOSTER PACK -ROMANCE DAWN- [OP-01]',
    title_parts: { label: 'OP-01', prefix: 'BOOSTER PACK', title: 'ROMANCE DAWN' },
  },
  '569114': {
    id: '569114',
    raw_title: 'BOOSTER PACK -THE AZURE SEA’S SEVEN- [OP14-EB04]',
    title_parts: { label: 'OP14-EB04', prefix: 'BOOSTER PACK', title: 'THE AZURE SEA’S SEVEN' },
  },
  '569302': {
    id: '569302',
    raw_title: 'PREMIUM BOOSTER -ONE PIECE CARD THE BEST vol.2- [PRB-02]',
    title_parts: { label: 'PRB-02', prefix: 'PREMIUM BOOSTER', title: 'ONE PIECE CARD THE BEST vol.2' },
  },
  '569901': { id: '569901', raw_title: 'Promotion card', title_parts: { label: null, prefix: null, title: 'Promotion card' } },
}

/** OP01-001 Roronoa Zoro — a Leader, so its `cost` is really Life. */
const zoro: PunkRecordsCard = {
  id: 'OP01-001',
  pack_id: '569101',
  name: 'Roronoa Zoro',
  category: 'Leader',
  rarity: 'Leader',
  colors: ['Red'],
  cost: 5,
  power: 5000,
  counter: null,
  attributes: ['Slash'],
  types: ['Supernovas', 'Straw Hat Crew'],
  effect: '[DON!! x1] [Your Turn] All of your Characters gain +1000 power.',
  trigger: null,
  block_number: 1,
  img_full_url: 'https://en.onepiece-cardgame.com/images/cardlist/card/OP01-001.png?260828',
}

/** OP01-016 Nami — a Character, so `cost` really is a cost. */
const nami: PunkRecordsCard = {
  id: 'OP01-016',
  pack_id: '569101',
  name: 'Nami',
  category: 'Character',
  rarity: 'Rare',
  colors: ['Red'],
  cost: 1,
  power: 2000,
  counter: 1000,
  attributes: ['Special'],
  types: ['Straw Hat Crew'],
  effect: '[On Play] Look at 5 cards from the top of your deck.',
  trigger: null,
  block_number: 1,
}

const namiParallel: PunkRecordsCard = { ...nami, id: 'OP01-016_p1' }

/** Limitless has no PRB sets, so this one falls back to the optcgapi mirror. */
const premium: PunkRecordsCard = {
  ...nami,
  id: 'PRB02-006',
  pack_id: '569302',
  name: 'Roronoa Zoro',
  colors: ['Green'],
  cost: 4,
}

describe('id parsing', () => {
  test('splits a card id into its set code and number', () => {
    expect(onePieceSetCode('OP01-001')).toBe('OP01')
    expect(onePieceSetCode('ST21-003')).toBe('ST21')
    expect(onePieceSetCode('PRB01-045')).toBe('PRB01')
    expect(onePieceSetCode('P-038')).toBe('P')
    expect(onePieceNumber('OP01-001')).toBe('001')
    expect(onePieceNumber('P-038')).toBe('038')
  })

  test('an alt art keeps its suffix in the number but resolves to a base id', () => {
    expect(onePieceNumber('OP01-016_p1')).toBe('016_p1')
    expect(onePieceBaseId('OP01-016_p1')).toBe('OP01-016')
    expect(onePieceBaseId('OP07-091_r1')).toBe('OP07-091')
    expect(onePieceBaseId('OP01-016')).toBe('OP01-016')
  })
})

describe('onePieceImageUrls', () => {
  test('uses Limitless where the set is covered', () => {
    expect(onePieceImageUrls('OP01-001', 'OP01', true)).toEqual({
      small: `${LIMITLESS}/OP01/OP01-001_EN.webp`,
      large: `${LIMITLESS}/OP01/OP01-001_EN.webp`,
    })
  })

  test('falls back to the optcgapi mirror where it is not', () => {
    expect(onePieceImageUrls('PRB02-006', 'PRB02', false)).toEqual({
      small: `${OPTCG}/PRB02-006.jpg`,
      large: `${OPTCG}/PRB02-006.jpg`,
    })
  })

  test('asks Limitless for the Japanese rendition when one is wanted', () => {
    expect(onePieceImageUrls('OP01-001', 'OP01', true, 'JP').large).toBe(`${LIMITLESS}/OP01/OP01-001_JP.webp`)
    expect(limitlessUrl('OP01-001', 'OP01', 'JP')).toBe(`${LIMITLESS}/OP01/OP01-001_JP.webp`)
  })

  test('the choice is per card, not per set — the two CDNs have different gaps', () => {
    // Limitless carries no `_rN` reprint art, so a card in a set it otherwise
    // covers can still have to come from optcgapi.
    const sources = art({ 'OP01-016_p1': 'limitless', 'OP01-016_r1': 'optcg' })
    expect(onePieceImageUrls('OP01-016_p1', 'OP01', sources.get('OP01-016_p1') === 'limitless').large).toContain(LIMITLESS)
    expect(onePieceImageUrls('OP01-016_r1', 'OP01', sources.get('OP01-016_r1') === 'limitless').large).toContain(OPTCG)
  })
})

describe('onePieceSetNames', () => {
  const names = onePieceSetNames(packs)

  test('turns a pack label into the set code the card ids use', () => {
    expect(names.get('OP01')).toBe('ROMANCE DAWN')
    expect(names.get('PRB02')).toBe('ONE PIECE CARD THE BEST vol.2')
  })

  test('registers both halves of a joint release', () => {
    expect(names.get('OP14')).toBe('THE AZURE SEA’S SEVEN')
    expect(names.get('EB04')).toBe('THE AZURE SEA’S SEVEN')
  })

  test('names the promo bucket, which has no pack label', () => {
    expect(names.get('P')).toBe('Promotion card')
  })
})

describe('normalizeOnePieceCard', () => {
  const names = onePieceSetNames(packs)
  const limitless = art({ 'OP01-001': 'limitless', 'OP01-016': 'limitless', 'OP01-016_p1': 'limitless', 'PRB02-006': 'optcg' })

  test("a Leader's cost is really Life, so it moves out of `cost`", () => {
    const card = normalizeOnePieceCard(zoro, names, limitless)
    if (typeof card === 'string') throw new Error(card)
    expect(card.cost).toBeNull()
    expect(card.extra?.life).toBe(5)
    expect(card).toMatchObject({
      id: 'OP01-001',
      setCode: 'OP01',
      setName: 'ROMANCE DAWN',
      number: '001',
      type: 'Leader',
      colors: ['red'],
      subtypes: ['Supernovas', 'Straw Hat Crew'],
    })
  })

  test('a Character keeps its cost and carries no life', () => {
    const card = normalizeOnePieceCard(nami, names, limitless)
    if (typeof card === 'string') throw new Error(card)
    expect(card.cost).toBe(1)
    expect(card.extra?.life).toBeUndefined()
    expect(card.extra?.counter).toBe(1000)
  })

  test('an alt art is its own row and points back at the card it reprints', () => {
    const card = normalizeOnePieceCard(namiParallel, names, limitless)
    if (typeof card === 'string') throw new Error(card)
    expect(card.id).toBe('OP01-016_p1')
    expect(card.number).toBe('016_p1')
    expect(card.extra?.baseId).toBe('OP01-016')
    expect(card.imageLarge).toBe(`${LIMITLESS}/OP01/OP01-016_p1_EN.webp`)
  })

  test('a set Limitless does not carry uses the fallback CDN', () => {
    const card = normalizeOnePieceCard(premium, names, limitless)
    if (typeof card === 'string') throw new Error(card)
    expect(card.imageLarge).toBe(`${OPTCG}/PRB02-006.jpg`)
  })

  test('never emits the official Bandai host, which a browser refuses cross-site', () => {
    const card = normalizeOnePieceCard(zoro, names, limitless)
    if (typeof card === 'string') throw new Error(card)
    expect(card.imageLarge).not.toContain('onepiece-cardgame.com')
    expect(card.imageSmall).not.toContain('onepiece-cardgame.com')
  })

  test('drops a colour the game does not print', () => {
    const card = normalizeOnePieceCard({ ...nami, colors: ['Red', 'Chartreuse'] }, names, limitless)
    if (typeof card === 'string') throw new Error(card)
    expect(card.colors).toEqual(['red'])
  })

  test('rejects a row with no id, set or name', () => {
    expect(normalizeOnePieceCard({ ...nami, id: '' }, names, limitless)).toBe('no_id')
    expect(normalizeOnePieceCard({ ...nami, id: 'nodash' }, names, limitless)).toBe('no_set')
    expect(normalizeOnePieceCard({ ...nami, name: '  ' }, names, limitless)).toBe('no_name')
  })

  test('drops an alt art neither CDN serves rather than shipping a broken image', () => {
    // Roughly 8% of parallels are on neither; the card they reprint is still
    // in the catalog under its plain id, so only the extra artwork is lost.
    const orphan = { ...namiParallel, id: 'OP01-016_p9' }
    expect(normalizeOnePieceCard(orphan, names, limitless)).toBe('no_art')
    const { file } = normalizeOnePiece([nami, orphan], packs, art({ 'OP01-016': 'limitless' }))
    expect(file.cards.map((card) => card.id)).toEqual(['OP01-016'])
  })
})

describe('normalizeOnePieceSets', () => {
  test('dates the sets, offers the dashed code as an alias and sorts newest first', () => {
    const names = onePieceSetNames(packs)
    const cards = [zoro, premium]
      .map((card) => normalizeOnePieceCard(card, names, art({ 'OP01-001': 'limitless', 'PRB02-006': 'optcg' })))
      .filter((card): card is Exclude<typeof card, string> => typeof card !== 'string')
    expect(normalizeOnePieceSets(cards, names)).toEqual([
      {
        code: 'PRB02',
        name: 'ONE PIECE CARD THE BEST vol.2',
        releaseDate: '2025-10-03',
        cardCount: 1,
        aliases: ['PRB-02'],
      },
      { code: 'OP01', name: 'ROMANCE DAWN', releaseDate: '2022-12-02', cardCount: 1, aliases: ['OP-01'] },
    ])
  })
})

describe('HTML entities', () => {
  test("the dataset ships Bandai's HTML, so names arrive escaped", () => {
    const names = onePieceSetNames(packs)
    const card = normalizeOnePieceCard(
      { ...nami, name: 'Ace &amp; Newgate', effect: 'Draw 1 card &amp; rest it.', types: ['Whitebeard &amp; Sons'] },
      names,
      art({ 'OP01-016': 'limitless' }),
    )
    if (typeof card === 'string') throw new Error(card)
    expect(card.name).toBe('Ace & Newgate')
    expect(card.text).toBe('Draw 1 card & rest it.')
    expect(card.subtypes).toEqual(['Whitebeard & Sons'])
  })
})

describe('normalizeOnePiece', () => {
  test('keeps every printing, alt arts included', () => {
    const { file, skipped } = normalizeOnePiece([zoro, nami, namiParallel, premium], packs, art({ 'OP01-001': 'limitless', 'OP01-016': 'limitless', 'OP01-016_p1': 'limitless', 'PRB02-006': 'optcg' }))
    expect(file.gameId).toBe('onepiece')
    expect(file.cards.map((card) => card.id)).toEqual(['OP01-001', 'OP01-016', 'OP01-016_p1', 'PRB02-006'])
    expect(skipped).toEqual({ no_id: 0, no_set: 0, no_name: 0, no_art: 0 })
  })
})

describe('normalizeOnePieceLanguage', () => {
  const base = normalizeOnePiece([zoro, nami], packs, art({ 'OP01-001': 'limitless', 'OP01-016': 'limitless' })).file

  test('a localized name becomes a sidecar entry', () => {
    const { file } = normalizeOnePieceLanguage(
      'fr',
      [{ ...nami, name: 'Nami' }, { ...zoro, name: 'Zoro Roronoa' }],
      base,
    )
    // Nami reads the same in French, so only Zoro is worth storing.
    expect(Object.keys(file.cards)).toEqual(['OP01-001'])
    expect(file.cards['OP01-001']).toEqual({ name: 'Zoro Roronoa' })
  })

  test('Japanese also swaps the art, because Limitless publishes a JP rendition', () => {
    const { file } = normalizeOnePieceLanguage('ja', [{ ...zoro, name: 'ロロノア・ゾロ' }], base, art({ 'OP01-001': 'limitless' }))
    expect(file.cards['OP01-001']).toEqual({
      name: 'ロロノア・ゾロ',
      imageSmall: `${LIMITLESS}/OP01/OP01-001_JP.webp`,
      imageLarge: `${LIMITLESS}/OP01/OP01-001_JP.webp`,
    })
  })

  test('a printing the English catalog never got is counted, not stored', () => {
    const { file, skipped } = normalizeOnePieceLanguage('fr', [{ ...nami, id: 'OP01-016_p9', name: 'Nami' }], base)
    expect(Object.keys(file.cards)).toEqual([])
    expect(skipped.not_in_catalog).toBe(1)
  })
})
