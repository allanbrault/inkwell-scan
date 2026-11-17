import { describe, expect, test } from 'bun:test'
import { normalizeLorcast, normalizeLorcastCard, type LorcastCard, type LorcastSet } from './lorcast'

const SET: LorcastSet = { id: 'set_a', name: 'Test Chapter', code: '1', released_at: '2023-08-18' }
const PROMO: LorcastSet = { id: 'set_b', name: 'Test Promos', code: 'P1', released_at: '2024-01-01' }

function card(overrides: Partial<LorcastCard> = {}): LorcastCard {
  return {
    id: 'crd_1',
    name: 'Test Hero',
    version: 'Brave Tester',
    image_uris: {
      digital: {
        small: 'https://img.test/small/crd_1.avif',
        normal: 'https://img.test/normal/crd_1.avif',
        large: 'https://img.test/large/crd_1.avif',
      },
    },
    cost: 3,
    inkwell: true,
    ink: 'Amber',
    inks: null,
    type: ['Character'],
    classifications: ['Storyborn', 'Hero'],
    text: 'Does a thing.',
    strength: 2,
    willpower: 3,
    lore: 1,
    rarity: 'Common',
    illustrators: ['A. Artist'],
    collector_number: '7',
    set: { code: '1', name: 'Test Chapter' },
    ...overrides,
  }
}

describe('normalizeLorcastCard', () => {
  test('maps a card to the OverlayCard shape with a <set>-<number> id', () => {
    expect(normalizeLorcastCard(card(), SET)).toEqual({
      id: '1-7',
      name: 'Test Hero',
      subtitle: 'Brave Tester',
      setCode: '1',
      setName: 'Test Chapter',
      number: '7',
      rarity: 'Common',
      type: 'Character',
      subtypes: ['Storyborn', 'Hero'],
      cost: 3,
      colors: ['amber'],
      text: 'Does a thing.',
      artist: 'A. Artist',
      imageSmall: 'https://img.test/small/crd_1.avif',
      imageLarge: 'https://img.test/normal/crd_1.avif',
      extra: { lorcastId: 'crd_1', inkwell: true, strength: 2, willpower: 3, lore: 1 },
    })
  })

  test('dual-ink cards take every ink; an action song keeps its second type as a subtype', () => {
    const normalized = normalizeLorcastCard(card({ inks: ['Amber', 'Steel'], type: ['Action', 'Song'], classifications: null }), SET)
    expect(normalized?.colors).toEqual(['amber', 'steel'])
    expect(normalized?.type).toBe('Action')
    expect(normalized?.subtypes).toEqual(['Song'])
  })

  test('a card with no image is dropped', () => {
    expect(normalizeLorcastCard(card({ image_uris: {} }), SET)).toBeNull()
  })
})

describe('normalizeLorcast', () => {
  test('sorts sets newest first, counts cards per set and drops duplicate ids', () => {
    const { file, skipped } = normalizeLorcast(
      {
        sets: [SET, PROMO],
        cards: { '1': [card(), card({ id: 'crd_dup' })], P1: [card({ id: 'crd_2', collector_number: '1' })] },
      },
      '2026-01-01T00:00:00.000Z',
    )
    expect(skipped).toBe(1)
    expect(file.gameId).toBe('lorcana')
    expect(file.cards.map((c) => c.id)).toEqual(['1-7', 'P1-1'])
    expect(file.sets.map((s) => [s.code, s.cardCount])).toEqual([
      ['P1', 1],
      ['1', 1],
    ])
  })
})
