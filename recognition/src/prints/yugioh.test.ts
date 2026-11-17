import { describe, expect, test } from 'bun:test'
import type { OverlayCard } from '@inkwell/game-catalogs/types'
import { yugiohArtUrl, yugiohPrints } from './yugioh'

/** A re-hosted layout, as a build that mirrors the art writes it into the catalog. */
const BASE = 'https://cards.example.test/yugioh/en/full'

function card(id: string, setCode: string, altArts?: string[]): OverlayCard {
  return {
    id,
    name: `Card ${id}`,
    setCode,
    setName: setCode,
    number: 'EN001',
    type: 'Monster',
    colors: [],
    imageSmall: `https://cards.example.test/yugioh/en/thumbnail/${id}.webp`,
    imageLarge: `${BASE}/${id}.webp`,
    ...(altArts ? { extra: { altArts } } : {}),
  }
}

const cards = [card('46986420', 'LOB', ['46986414', '36996508']), card('5043010', 'COTD'), card('101403005', 'OCG')]

describe('yugiohPrints', () => {
  test('one print per artwork; an alternate art resolves to its card', () => {
    const prints = yugiohPrints(cards)
    expect(prints.map((print) => [print.printId, print.cardId])).toEqual([
      ['46986420', '46986420'],
      ['46986414', '46986420'],
      ['36996508', '46986420'],
      ['5043010', '5043010'],
      ['101403005', '101403005'],
    ])
    // Without a mirror: the catalog's own host, the art id swapped in.
    expect(prints[1]?.imageUrl).toBe(`${BASE}/46986414.webp`)
    expect(prints.every((print) => !print.imageUrl?.includes('ygoprodeck'))).toBe(true)
  })

  test("an alternate art on YGOPRODeck's URLs is its own file, not the main art", () => {
    const ygo = { id: '46986420', imageLarge: 'https://images.ygoprodeck.com/images/cards/46986420.jpg' }
    expect(yugiohArtUrl(ygo, '46986420')).toBe(ygo.imageLarge)
    expect(yugiohArtUrl(ygo, '46986414')).toBe('https://images.ygoprodeck.com/images/cards/46986414.jpg')
    expect(() => yugiohArtUrl({ id: '1', imageLarge: 'https://x.test/other.jpg' }, '2')).toThrow()
  })

  test('a mirrored artwork is read off disk and never downloaded', () => {
    const prints = yugiohPrints(cards, {}, (artId) => (artId === '46986414' ? `/mirror/yugioh/en/full/${artId}.webp` : null))
    expect(prints[1]).toMatchObject({ printId: '46986414', localPath: '/mirror/yugioh/en/full/46986414.webp' })
    expect(prints[1]?.imageUrl).toBeUndefined()
    expect(prints[0]?.localPath).toBeUndefined()
  })

  test('--set and --limit cut the list', () => {
    expect(yugiohPrints(cards, { sets: ['lob'] }).map((print) => print.printId)).toEqual(['46986420', '46986414', '36996508'])
    expect(yugiohPrints(cards, { limit: 2 })).toHaveLength(2)
    expect(yugiohPrints(cards, { limit: 0 })).toEqual([])
  })
})
