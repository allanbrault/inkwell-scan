import { describe, expect, test } from 'bun:test'
import type { OverlayCard } from '@inkwell/game-catalogs/types'
import { catalogPrints } from './catalog'

/** Shapes copied from real rows in data/pokemon and data/riftbound. */
const aggron: OverlayCard = {
  id: 'hgss4-1',
  name: 'Aggron',
  setCode: 'hgss4',
  setName: 'Triumphant',
  number: '1',
  rarity: 'Holo Rare',
  type: 'Pokémon',
  subtypes: ['Stage2'],
  colors: ['metal'],
  artist: 'Kagemaru Himeno',
  imageSmall: 'https://assets.tcgdex.net/en/hgss/hgss4/1/low.webp',
  imageLarge: 'https://assets.tcgdex.net/en/hgss/hgss4/1/high.webp',
  extra: { hp: 140 },
}

const pikachu: OverlayCard = {
  ...aggron,
  id: 'sv1-25',
  name: 'Pikachu',
  setCode: 'sv1',
  setName: 'Scarlet & Violet',
  number: '25',
  imageSmall: 'https://assets.tcgdex.net/en/sv/sv1/25/low.webp',
  imageLarge: 'https://assets.tcgdex.net/en/sv/sv1/25/high.webp',
}

const abandon: OverlayCard = {
  id: 'unl-131-219',
  name: 'Abandon',
  setCode: 'UNL',
  setName: 'Unleashed',
  number: '131',
  rarity: 'Uncommon',
  type: 'Spell',
  cost: 2,
  colors: ['chaos'],
  artist: 'Kudos Productions',
  imageSmall: 'https://cmsassets.rgpub.io/sanity/images/dsfx7636/abandon.png?w=320&fm=webp&q=80',
  imageLarge: 'https://cmsassets.rgpub.io/sanity/images/dsfx7636/abandon.png?w=744&fm=webp&q=85',
}

describe('catalogPrints', () => {
  test('one print per catalog card, printId === cardId', () => {
    const prints = catalogPrints([aggron, abandon])
    expect(prints).toHaveLength(2)
    expect(prints[0]).toEqual({
      printId: 'hgss4-1',
      cardId: 'hgss4-1',
      imageUrl: 'https://assets.tcgdex.net/en/hgss/hgss4/1/high.webp',
      setCode: 'hgss4',
      name: 'Aggron',
    })
    for (const print of prints) expect(print.printId).toBe(print.cardId)
  })

  test('hashes the large rendition — the small one is a 245px/320px thumbnail', () => {
    const [pokemon, riftbound] = catalogPrints([aggron, abandon])
    expect(pokemon?.imageUrl).toBe(aggron.imageLarge)
    expect(pokemon?.imageUrl).not.toBe(aggron.imageSmall)
    expect(riftbound?.imageUrl).toContain('w=744')
  })

  test('prints carry no localPath — these games download their art', () => {
    expect(catalogPrints([abandon])[0]?.localPath).toBeUndefined()
  })

  test('sets filter matches setCode case-insensitively', () => {
    expect(catalogPrints([aggron, pikachu, abandon], { sets: ['SV1'] }).map((p) => p.printId)).toEqual(['sv1-25'])
    expect(catalogPrints([aggron, pikachu, abandon], { sets: ['unl'] }).map((p) => p.printId)).toEqual(['unl-131-219'])
    expect(catalogPrints([aggron, pikachu, abandon], { sets: ['hgss4', 'UNL'] })).toHaveLength(2)
    expect(catalogPrints([aggron, pikachu], { sets: ['nope'] })).toEqual([])
    // An empty list is "no filter", not "no sets".
    expect(catalogPrints([aggron, pikachu], { sets: [] })).toHaveLength(2)
  })

  test('limit caps the result and applies after the sets filter', () => {
    expect(catalogPrints([aggron, pikachu, abandon], { limit: 2 }).map((p) => p.printId)).toEqual([
      'hgss4-1',
      'sv1-25',
    ])
    expect(catalogPrints([aggron, pikachu, abandon], { sets: ['hgss4', 'UNL'], limit: 1 }).map((p) => p.printId)).toEqual(
      ['hgss4-1'],
    )
    expect(catalogPrints([aggron], { limit: 0 })).toEqual([])
  })

  test('a card with no large image is dropped rather than downloaded', () => {
    expect(catalogPrints([{ ...abandon, imageLarge: '' }])).toEqual([])
  })
})
