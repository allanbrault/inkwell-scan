/**
 * mergeHashDatabases (`hashes --only-new`): folding a day's new prints into
 * the shipped database must give what a full rebuild over the same hashes
 * gives, reverse indexes and the print map included.
 */
import { describe, expect, test } from 'bun:test'
import { buildReverseIndexes, mergeHashDatabases } from './hash'
import type { CardHash, HashDatabase } from './types'

const hash = (seed: string): CardHash => ({
  hash: `${seed}0`,
  hash_flipped: `${seed}1`,
  hash_zoom2: `${seed}2`,
  hash_zoom2_flipped: `${seed}3`,
  hash_zoom4: `${seed}4`,
  hash_zoom4_flipped: `${seed}5`,
  top_hash: `${seed}6`,
  left_hash: `${seed}7`,
})

const database = (cards: Record<string, CardHash>, prints?: Record<string, string>): HashDatabase => ({
  cards,
  ...buildReverseIndexes(cards),
  hashMode: 'dual',
  hashSize: 16,
  hashBitLength: 512,
  generatedAt: '2026-10-23T00:00:00.000Z',
  version: '2.0.0',
  gameId: 'mtg',
  ...(prints ? { prints } : {}),
})

describe('mergeHashDatabases', () => {
  test('a merge equals a full build over the union, sorted the same way', () => {
    const shipped = database({ 'a-10': hash('a'), 'a-2': hash('b') })
    const added = database({ 'a-9': hash('c') })
    const merged = mergeHashDatabases(shipped, added)
    expect(Object.keys(merged.cards)).toEqual(['a-2', 'a-9', 'a-10'])
    expect(merged.full_hashes).toEqual(buildReverseIndexes(merged.cards).full_hashes)
    expect(merged.full_hashes['c0']).toEqual(['a-9'])
  })

  test('a reprinted print takes the new hashes; a dropped one is kept', () => {
    const merged = mergeHashDatabases(database({ x: hash('old'), gone: hash('g') }), database({ x: hash('new') }))
    expect(merged.cards['x']).toEqual(hash('new'))
    expect(merged.cards['gone']).toEqual(hash('g'))
    expect(merged.full_hashes['old0']).toBeUndefined()
  })

  test('the print map survives from either side, and stays absent when it is the identity', () => {
    const withMap = mergeHashDatabases(database({ p1: hash('a') }, { p1: 'card-1' }), database({ p2: hash('b') }, { p2: 'card-2' }))
    expect(withMap.prints).toEqual({ p1: 'card-1', p2: 'card-2' })
    const identity = mergeHashDatabases(database({ p1: hash('a') }), database({ p2: hash('b') }))
    expect(identity.prints).toBeUndefined()
  })

  test('refuses to mix hash modes', () => {
    expect(() => mergeHashDatabases({ ...database({}), hashMode: 'dhash_only' }, database({}))).toThrow()
  })
})
