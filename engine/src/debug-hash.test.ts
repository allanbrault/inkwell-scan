/**
 * Hash-debug matching primitives.
 */
import { describe, expect, test } from 'bun:test'
import {
  CURRENT_HASH_LENGTH,
  DEBUG_HASH_TYPES,
  DebugHashError,
  databaseHashLength,
  hashModeFor,
  matchDebugHash,
  thresholdForHashType,
  validateDebugHash,
  type HashDb,
} from './debug-hash'

const hex = (char: string, length = CURRENT_HASH_LENGTH) => char.repeat(length)

describe('validateDebugHash', () => {
  test('accepts the current 64-char hash and both legacy lengths', () => {
    expect(validateDebugHash(hex('a'))).toBe(hex('a'))
    expect(validateDebugHash(hex('0', 128))).toHaveLength(128)
    expect(validateDebugHash(hex('f', 288))).toHaveLength(288)
  })

  test('rejects missing, non-hex and wrong-length hashes', () => {
    expect(() => validateDebugHash(undefined)).toThrow(DebugHashError)
    expect(() => validateDebugHash('')).toThrow('Hash string is required')
    expect(() => validateDebugHash(hex('z'))).toThrow('Invalid hash format')
    expect(() => validateDebugHash(hex('a', 63))).toThrow('is not supported')
  })
})

describe('hashModeFor', () => {
  test('64 is single, 128/288 are dual', () => {
    expect(hashModeFor(hex('a'))).toBe('single')
    expect(hashModeFor(hex('a', 128))).toBe('dual')
    expect(hashModeFor(hex('a', 288))).toBe('dual')
  })
})

describe('matchDebugHash', () => {
  // '0' vs 'f' differs by 4 bits per hex char.
  const exact = hex('0')
  const near = '1' + hex('0', CURRENT_HASH_LENGTH - 1) // distance 1
  const far = hex('f') // distance 256

  const cards: HashDb = {
    'card-exact': { hash: exact, top_hash: exact },
    'card-near': { hash: near },
    'card-far': { hash: far },
    'card-missing-type': { top_hash: exact },
  }

  test('reports every hash type, ranked by distance', () => {
    const res = matchDebugHash({ hash: exact, cards, maxDistance: 120 })
    expect(res.results.map((r) => r.hashType)).toEqual([...DEBUG_HASH_TYPES])

    const full = res.results.find((r) => r.hashType === 'hash')!
    expect(full.totalCandidates).toBe(3)
    expect(full.matches.map((m) => m.cardId)).toEqual(['card-exact', 'card-near'])
    expect(full.matches[0].distance).toBe(0)
    expect(full.matches[0].similarity).toBe(100)
    expect(full.matches[1].distance).toBe(1)
  })

  test('similarity is 100 - distance/(4*hexLength)', () => {
    const res = matchDebugHash({ hash: exact, cards, maxDistance: 256 })
    const full = res.results.find((r) => r.hashType === 'hash')!
    const farMatch = full.matches.find((m) => m.cardId === 'card-far')!
    expect(farMatch.distance).toBe(256)
    expect(farMatch.similarity).toBe(0)
  })

  test('maxDistance filters and maxResults truncates', () => {
    const res = matchDebugHash({ hash: exact, cards, maxDistance: 0, maxResults: 1 })
    const full = res.results.find((r) => r.hashType === 'hash')!
    expect(full.matches.map((m) => m.cardId)).toEqual(['card-exact'])
  })

  test('card names come from the lookup map, falling back to the id', () => {
    const res = matchDebugHash({
      hash: exact,
      cards,
      cardNames: new Map([['card-exact', 'Mickey Mouse - Brave Little Tailor']]),
      maxDistance: 0,
    })
    const full = res.results.find((r) => r.hashType === 'hash')!
    expect(full.matches[0].cardName).toBe('Mickey Mouse - Brave Little Tailor')
    const top = res.results.find((r) => r.hashType === 'top_hash')!
    expect(top.matches.some((m) => m.cardId === 'card-missing-type' && m.cardName === 'card-missing-type')).toBe(true)
  })

  test('length-mismatched database yields a regeneration warning', () => {
    const legacy: HashDb = { 'card-a': { hash: hex('0', 288) } }
    const res = matchDebugHash({ hash: exact, cards: legacy })
    expect(res.results.every((r) => r.totalCandidates === 0)).toBe(true)
    expect(res.warning).toContain('Database hash length (288)')
    expect(res.warning).toContain('query hash length (64)')
  })

  test('no warning when at least one candidate was compared', () => {
    expect(matchDebugHash({ hash: exact, cards }).warning).toBeUndefined()
  })

  test('echoes the query metadata', () => {
    const res = matchDebugHash({ hash: exact, cards, maxDistance: 42 })
    expect(res.queryHash).toBe(exact)
    expect(res.hashLength).toBe(64)
    expect(res.hashMode).toBe('single')
    expect(res.maxDistance).toBe(42)
  })
})

describe('databaseHashLength', () => {
  test('reads the first entry with a string hash, else 0', () => {
    expect(databaseHashLength({ a: { top_hash: 'ff' }, b: { hash: hex('0') } })).toBe(64)
    expect(databaseHashLength({})).toBe(0)
  })
})

describe('thresholdForHashType', () => {
  test('partial crops use the lower worker threshold', () => {
    expect(thresholdForHashType('top_hash')).toBe(45)
    expect(thresholdForHashType('bottom_hash')).toBe(45)
    expect(thresholdForHashType('hash')).toBe(50)
    expect(thresholdForHashType('hash_zoom4_flipped')).toBe(50)
  })
})
