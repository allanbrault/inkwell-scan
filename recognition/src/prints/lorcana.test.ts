import { describe, expect, test } from 'bun:test'
import path from 'node:path'
import { lorcanaCardName, lorcanaPrints, lorcanaSetCode, type LorcanaCatalogCard } from './lorcana'

const THUMBNAILS = '/repo/public/lorcana/images/cards/en/thumbnail'

/** Trimmed copies of real cards_all.json entries. */
const woody: LorcanaCatalogCard = {
  id: '13-1',
  expansions: ['set13'],
  translations: {
    en: { name: 'Woody', title: 'Helping a Friend' },
    de: { name: 'Woody', title: 'Hilft einem Freund' },
  },
}

/** A set-8 card that was also reprinted in the Illumineer's Quest 2 deck. */
const questReprint: LorcanaCatalogCard = {
  id: '8-15',
  expansions: ['quest2', 'set8'],
  translations: { en: { name: 'Belle', title: 'Strange but Special' } },
}

/** Quest-only cards are numbered off the product, not a numbered set. */
const questOnly: LorcanaCatalogCard = {
  id: 'Q2-1',
  expansions: ['quest2'],
  translations: { en: { name: 'Ursula', title: 'Deceiver' } },
}

/** Locations have no title line. */
const location: LorcanaCatalogCard = {
  id: '5-6',
  expansions: ['quest2', 'set5'],
  translations: { en: { name: 'The Queen’s Castle', title: null } },
}

describe('lorcanaSetCode', () => {
  test('the id prefix wins over the promo products that reprinted the card', () => {
    expect(lorcanaSetCode(woody)).toBe('set13')
    expect(lorcanaSetCode(questReprint)).toBe('set8')
    expect(lorcanaSetCode(location)).toBe('set5')
  })

  test('falls back to the first expansion for cards with no numbered set', () => {
    expect(lorcanaSetCode(questOnly)).toBe('quest2')
    expect(lorcanaSetCode({ id: '99-4' })).toBe('99')
  })
})

describe('lorcanaCardName', () => {
  test('joins the English name and title, and copes without either', () => {
    expect(lorcanaCardName(woody)).toBe('Woody - Helping a Friend')
    expect(lorcanaCardName(location)).toBe('The Queen’s Castle')
    expect(lorcanaCardName({ id: '1-1' })).toBeUndefined()
  })
})

describe('lorcanaPrints', () => {
  test('points at the thumbnail already on disk, with no imageUrl to download', () => {
    const prints = lorcanaPrints([woody], {}, THUMBNAILS)
    expect(prints).toEqual([
      {
        printId: '13-1',
        cardId: '13-1',
        localPath: path.join(THUMBNAILS, '13-1.webp'),
        setCode: 'set13',
        name: 'Woody - Helping a Friend',
      },
    ])
    expect(prints[0]!.imageUrl).toBeUndefined()
  })

  test('printId === cardId, so a rebuilt database stays comparable to the committed one', () => {
    for (const print of lorcanaPrints([woody, questReprint, questOnly, location], {}, THUMBNAILS)) {
      expect(print.printId).toBe(print.cardId)
    }
  })

  test('a card whose thumbnail is absent is still listed — the hash stage counts it', () => {
    // Nothing here touches the filesystem: the print is built from the id, and
    // whether /repo/... exists is the hash stage's `missing` report to make.
    const prints = lorcanaPrints([{ id: '99-999', expansions: ['set99'] }], {}, THUMBNAILS)
    expect(prints).toHaveLength(1)
    expect(prints[0]!.localPath).toBe(path.join(THUMBNAILS, '99-999.webp'))
    expect(prints[0]!.name).toBeUndefined()
  })

  test('sets filter matches the resolved set code case-insensitively', () => {
    const cards = [woody, questReprint, questOnly]
    expect(lorcanaPrints(cards, { sets: ['SET13'] }, THUMBNAILS).map((p) => p.printId)).toEqual(['13-1'])
    // The reprint files under its numbered set, not under quest2.
    expect(lorcanaPrints(cards, { sets: ['quest2'] }, THUMBNAILS).map((p) => p.printId)).toEqual(['Q2-1'])
    expect(lorcanaPrints(cards, { sets: [] }, THUMBNAILS)).toHaveLength(3)
  })

  test('limit caps the result', () => {
    expect(lorcanaPrints([woody, questReprint, questOnly], { limit: 2 }, THUMBNAILS)).toHaveLength(2)
    expect(lorcanaPrints([woody], { limit: 0 }, THUMBNAILS)).toEqual([])
  })
})
