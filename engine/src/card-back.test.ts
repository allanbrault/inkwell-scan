import { describe, expect, test } from 'bun:test'
import {
  bestBackScore,
  CARD_BACK_MIN_SCORE,
  cardBackThreshold,
  findCardBacks,
  isCardBack,
  parseCardBackList,
  type CardBackFetch,
} from './card-back'
import { getCardBackListPath, getDefaultCardBackPaths } from './game-assets'

/** A unit vector at `angle` radians in the plane of the first two dimensions. */
function unit(angle: number, dim = 8): Float32Array {
  const v = new Float32Array(dim)
  v[0] = Math.cos(angle)
  v[1] = Math.sin(angle)
  return v
}

/** A static host: `files` maps a URL to [content-type, body]; anything else is a 404, or `fallback` (an SPA's index page). */
function host(files: Record<string, [string, string]>, fallback?: [string, string]): { fetch: CardBackFetch; asked: string[] } {
  const asked: string[] = []
  const fetch: CardBackFetch = async (url) => {
    asked.push(url)
    const file = files[url] ?? fallback
    if (!file) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    return new Response(file[1], { status: 200, headers: { 'content-type': file[0] } })
  }
  return { fetch, asked }
}

describe('card-back paths', () => {
  test('the list and the default backs live under the game', () => {
    expect(getCardBackListPath('lorcana')).toBe('/lorcana/card-backs.json')
    expect(getDefaultCardBackPaths('riftbound')).toEqual([
      '/riftbound/images/card-back.jpg',
      '/riftbound/images/card-back.png',
      '/riftbound/images/card-back.webp',
    ])
  })

  test('a list keeps relative image paths and drops everything else', () => {
    expect(
      parseCardBackList('lorcana', [
        'images/card-back.jpg',
        'images/card-backs/digital.PNG',
        'images/card-back.jpg', // twice
        '/lorcana/images/abs.jpg',
        '../mtg/images/card-back.jpg',
        'images/./x.jpg',
        'https://example.com/back.jpg',
        'images/card-back.svg',
        'images/back.jpg?v=2',
        42,
        '',
      ]),
    ).toEqual(['/lorcana/images/card-back.jpg', '/lorcana/images/card-backs/digital.PNG'])
  })

  test('a body that is not a list is no list at all; an empty list is no backs', () => {
    expect(parseCardBackList('lorcana', { backs: [] })).toBeNull()
    expect(parseCardBackList('lorcana', 'images/card-back.jpg')).toBeNull()
    expect(parseCardBackList('lorcana', [])).toEqual([])
  })
})

describe('findCardBacks', () => {
  test('fetches every back the list names, skipping the missing ones', async () => {
    const { fetch } = host({
      '/lorcana/card-backs.json': ['application/json', JSON.stringify(['images/card-back.jpg', 'images/gone.png', 'images/digital.webp'])],
      '/lorcana/images/card-back.jpg': ['image/jpeg', 'jpg'],
      '/lorcana/images/digital.webp': ['image/webp', 'webp'],
    })
    const backs = await findCardBacks('lorcana', fetch)
    expect(backs.map((back) => back.path)).toEqual(['/lorcana/images/card-back.jpg', '/lorcana/images/digital.webp'])
    expect(await backs[1]!.blob.text()).toBe('webp')
  })

  test('without a list, the first default back that is served', async () => {
    const { fetch, asked } = host({ '/riftbound/images/card-back.png': ['image/png', 'png'] })
    const backs = await findCardBacks('riftbound', fetch)
    expect(backs.map((back) => back.path)).toEqual(['/riftbound/images/card-back.png'])
    expect(asked).toEqual(['/riftbound/card-backs.json', '/riftbound/images/card-back.jpg', '/riftbound/images/card-back.png'])
  })

  test('an HTML page answering for a missing file is not a list or a back', async () => {
    const { fetch } = host({}, ['text/html; charset=utf-8', '<!doctype html>'])
    expect(await findCardBacks('mtg', fetch)).toEqual([])
  })

  test('a list that is not JSON falls back to the default back', async () => {
    const { fetch } = host({
      '/mtg/card-backs.json': ['application/json', '{ nope'],
      '/mtg/images/card-back.jpg': ['image/jpeg', 'jpg'],
    })
    expect((await findCardBacks('mtg', fetch)).map((back) => back.path)).toEqual(['/mtg/images/card-back.jpg'])
  })

  test('an empty list means no backs, without probing the defaults', async () => {
    const { fetch, asked } = host({
      '/mtg/card-backs.json': ['application/json', '[]'],
      '/mtg/images/card-back.jpg': ['image/jpeg', 'jpg'],
    })
    expect(await findCardBacks('mtg', fetch)).toEqual([])
    expect(asked).toEqual(['/mtg/card-backs.json'])
  })

  test('a fetch that throws (an extension origin without the file) is no backs, never an error', async () => {
    const fetch: CardBackFetch = async () => {
      throw new TypeError('Failed to fetch')
    }
    expect(await findCardBacks('lorcana', fetch)).toEqual([])
  })
})

describe('the back-vs-card decision', () => {
  test('the threshold defaults to the bank accept tau', () => {
    expect(CARD_BACK_MIN_SCORE).toBeNull()
    expect(cardBackThreshold(0.56)).toBe(0.56)
  })

  test('the best back score is taken over every back and every look', () => {
    const backs = [unit(0), unit(Math.PI / 2)]
    const looks = [unit(Math.PI), unit(Math.PI / 2 - 0.1), unit(-0.5)]
    expect(bestBackScore(backs, looks)).toBeCloseTo(Math.cos(0.1), 6)
    expect(bestBackScore([], looks)).toBe(-Infinity)
    expect(() => bestBackScore([unit(0, 4)], [unit(0, 8)])).toThrow()
  })

  test('a back wins when it beats the best card and the threshold', () => {
    const tau = 0.56
    // A back that a card would have been named for: the card cleared tau, the back scores higher.
    expect(isCardBack(0.81, 0.62, tau)).toBe(true)
    // A tie goes to the back.
    expect(isCardBack(0.7, 0.7, tau)).toBe(true)
    // A real card: it matches its bank row far better than any back.
    expect(isCardBack(0.4, 0.88, tau)).toBe(false)
    // Below the threshold, a back is not called even when no card is close either.
    expect(isCardBack(0.5, 0.3, tau)).toBe(false)
  })

  test('synthetic embeddings: a look near the back is a back, a look near a card is not', () => {
    const back = unit(0)
    const card = unit(1.2) // a bank row; cos(1.2) ~ 0.36 from the back
    const tau = 0.56
    const decide = (look: Float32Array) => {
      const cardScore = bestBackScore([card], [look]) // cosine to the one card
      return isCardBack(bestBackScore([back], [look]), cardScore, tau)
    }
    expect(decide(unit(0.15))).toBe(true) // close to the back
    expect(decide(unit(0.5))).toBe(true) // in between, nearer the back
    expect(decide(unit(1.1))).toBe(false) // close to the card
    expect(decide(unit(-1.6))).toBe(false) // close to neither
  })
})
