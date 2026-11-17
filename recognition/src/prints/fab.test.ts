import { describe, expect, test } from 'bun:test'
import type { FabCard, FabPrinting } from '@inkwell/game-catalogs/sources/fab'
import { fabArtworkKey, fabPrints } from './fab'

const CDN = 'https://legendstory-production-s3-public.s3.amazonaws.com/media/cards/large'

function printing(overrides: Partial<FabPrinting> = {}): FabPrinting {
  return {
    unique_id: 'p-plain',
    id: 'MST131',
    set_id: 'MST',
    edition: 'N',
    foiling: 'S',
    art_variations: [],
    image_url: `${CDN}/MST131.webp`,
    ...overrides,
  }
}

function card(overrides: Partial<FabCard> = {}): FabCard {
  return {
    unique_id: 'card-1',
    name: 'Command and Conquer',
    printings: [printing()],
    ...overrides,
  }
}

describe('fabArtworkKey', () => {
  test('ignores foiling and edition, which do not change the picture', () => {
    const plain = printing({ foiling: 'S', edition: 'F' })
    const rainbow = printing({ unique_id: 'p-rf', foiling: 'R', edition: 'U' })
    expect(fabArtworkKey(rainbow)).toBe(fabArtworkKey(plain))
  })

  test('separates an art variation, which does', () => {
    expect(fabArtworkKey(printing({ art_variations: ['EA'] }))).not.toBe(fabArtworkKey(printing()))
  })

  test('is order-insensitive across art variations', () => {
    expect(fabArtworkKey(printing({ art_variations: ['AA', 'EA'] }))).toBe(
      fabArtworkKey(printing({ art_variations: ['EA', 'AA'] })),
    )
  })
})

describe('fabPrints', () => {
  test('one print per artwork, resolving back to the catalog card id', () => {
    const { prints, duplicateArtworks } = fabPrints([
      card({
        printings: [
          printing({ unique_id: 'p-rf', foiling: 'R' }),
          printing({ unique_id: 'p-plain', foiling: 'S' }),
          printing({ unique_id: 'p-cf', foiling: 'C' }),
        ],
      }),
    ])
    expect(prints).toHaveLength(1)
    expect(duplicateArtworks).toBe(2)
    // The plainest printing wins, whatever order the dump lists them in.
    expect(prints[0]).toEqual({
      printId: 'p-plain',
      cardId: 'card-1',
      imageUrl: `${CDN}/MST131.webp`,
      setCode: 'MST',
      name: 'Command and Conquer',
    })
  })

  test('an extended art is its own print', () => {
    const { prints } = fabPrints([
      card({
        printings: [printing(), printing({ unique_id: 'p-ea', id: 'MST131', art_variations: ['EA'] })],
      }),
    ])
    expect(prints.map((print) => print.printId).sort()).toEqual(['p-ea', 'p-plain'])
  })

  test('many printings of one card all resolve to that one card id', () => {
    const { prints } = fabPrints([
      card({
        printings: [
          printing({ unique_id: 'a', set_id: 'ARC', id: 'ARC159' }),
          printing({ unique_id: 'b', set_id: 'MST', id: 'MST131' }),
        ],
      }),
    ])
    expect(prints).toHaveLength(2)
    expect(new Set(prints.map((print) => print.cardId))).toEqual(new Set(['card-1']))
  })

  test('counts printings with no image instead of emitting a print with no URL', () => {
    const { prints, noImage } = fabPrints([card({ printings: [printing({ image_url: '' })] })])
    expect(prints).toHaveLength(0)
    expect(noImage).toBe(1)
  })

  test('--set narrows by set code, case-insensitively', () => {
    const cards = [
      card({
        printings: [
          printing({ unique_id: 'a', set_id: 'ARC', id: 'ARC159' }),
          printing({ unique_id: 'b', set_id: 'MST', id: 'MST131' }),
        ],
      }),
    ]
    expect(fabPrints(cards, { sets: ['mst'] }).prints.map((print) => print.printId)).toEqual(['b'])
  })

  test('--limit caps the finished list', () => {
    const cards = [
      card({
        printings: [
          printing({ unique_id: 'a', set_id: 'ARC', id: 'ARC159' }),
          printing({ unique_id: 'b', set_id: 'MST', id: 'MST131' }),
        ],
      }),
    ]
    expect(fabPrints(cards, { limit: 1 }).prints).toHaveLength(1)
  })
})
