/**
 * The packed format is read by the recognition worker and written by the
 * generator, so a silent decode error means every card mismatches at runtime
 * with no exception to trace. These tests pin the round trip exactly and make
 * every corruption path fail loudly.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  decodeHashDatabase,
  encodeHashDatabase,
  HASH_DB_FORMAT_VERSION,
  HASH_VARIANTS,
  type EncodableHashDatabase,
} from './hash-db-binary'

const HEX = '0123456789abcdef'

/**
 * Deterministic 64-hex-char hash, distinct per (card, variant).
 *
 * xorshift32 taking the HIGH nibble: an LCG's low bits cycle hard, and taking
 * `value % 16` from one produced 65 distinct hashes out of 80 — enough
 * collisions to break the reverse-index counts these tests assert on.
 */
function fakeHash(seed: number): string {
  let value = (seed * 2654435761) >>> 0 || 1
  let hex = ''
  for (let index = 0; index < 64; index += 1) {
    value ^= value << 13
    value ^= value >>> 17
    value ^= value << 5
    value >>>= 0
    hex += HEX[value >>> 28]
  }
  return hex
}

function makeDatabase(cardCount: number, options: { prints?: boolean } = {}): EncodableHashDatabase {
  const cards: Record<string, Record<string, string>> = {}
  const prints: Record<string, string> = {}
  for (let index = 0; index < cardCount; index += 1) {
    const id = `card-${index}`
    const record: Record<string, string> = {}
    HASH_VARIANTS.forEach((variant, variantIndex) => {
      record[variant] = fakeHash(index * 100 + variantIndex)
    })
    cards[id] = record
    prints[id] = options.prints ? `oracle-${Math.floor(index / 2)}` : id
  }
  return {
    cards: cards as EncodableHashDatabase['cards'],
    hashMode: 'phash_only',
    hashSize: 16,
    hashBitLength: 256,
    generatedAt: '2026-09-07T00:00:00.000Z',
    version: '2.0.0',
    gameId: 'mtg',
    ...(options.prints ? { prints } : {}),
  }
}

describe('encodeHashDatabase / decodeHashDatabase', () => {
  test('round-trips every hash variant byte for byte', () => {
    const database = makeDatabase(50)
    const decoded = decodeHashDatabase(encodeHashDatabase(database))

    expect(Object.keys(decoded.cards)).toEqual(Object.keys(database.cards))
    for (const [id, card] of Object.entries(database.cards)) {
      for (const variant of HASH_VARIANTS) {
        expect(decoded.cards[id]![variant]).toBe(card[variant]!)
      }
    }
  })

  test('preserves card order, so encode/decode is a true round trip', () => {
    const database = makeDatabase(20)
    const reordered = Object.fromEntries(Object.entries(database.cards).reverse())
    const decoded = decodeHashDatabase(encodeHashDatabase({ ...database, cards: reordered }))
    expect(Object.keys(decoded.cards)).toEqual(Object.keys(reordered))
  })

  test('rebuilds the reverse indexes the worker searches', () => {
    const decoded = decodeHashDatabase(encodeHashDatabase(makeDatabase(10)))
    // Six whole-card variants land in full_hashes; the two crops are separate.
    expect(Object.keys(decoded.full_hashes).length).toBe(60)
    expect(Object.keys(decoded.top_hashes).length).toBe(10)
    expect(Object.keys(decoded.left_hashes).length).toBe(10)
    const [hash, ids] = Object.entries(decoded.top_hashes)[0]!
    expect(decoded.cards[ids[0]!]!.top_hash).toBe(hash)
  })

  test('groups colliding hashes under one entry, as reprints require', () => {
    const database = makeDatabase(2)
    const shared = fakeHash(999)
    database.cards['card-0']!.hash = shared
    database.cards['card-1']!.hash = shared
    const decoded = decodeHashDatabase(encodeHashDatabase(database))
    expect(decoded.full_hashes[shared]).toEqual(['card-0', 'card-1'])
  })

  test('carries the prints map only when there is one', () => {
    expect(decodeHashDatabase(encodeHashDatabase(makeDatabase(4))).prints).toBeUndefined()
    const withPrints = decodeHashDatabase(encodeHashDatabase(makeDatabase(4, { prints: true })))
    expect(withPrints.prints).toEqual({
      'card-0': 'oracle-0',
      'card-1': 'oracle-0',
      'card-2': 'oracle-1',
      'card-3': 'oracle-1',
    })
  })

  test('preserves the metadata the worker validates against', () => {
    const decoded = decodeHashDatabase(encodeHashDatabase(makeDatabase(3)))
    expect(decoded.hashMode).toBe('phash_only')
    expect(decoded.hashSize).toBe(16)
    expect(decoded.hashBitLength).toBe(256)
    expect(decoded.version).toBe('2.0.0')
    expect(decoded.generatedAt).toBe('2026-09-07T00:00:00.000Z')
    expect(decoded.gameId).toBe('mtg')
  })

  test('handles an empty database without producing a corrupt file', () => {
    const decoded = decodeHashDatabase(encodeHashDatabase(makeDatabase(0)))
    expect(decoded.cards).toEqual({})
    expect(decoded.full_hashes).toEqual({})
  })

  test('handles DUAL-mode 512-bit hashes', () => {
    const database = makeDatabase(3)
    database.hashBitLength = 512
    database.hashMode = 'dual'
    for (const card of Object.values(database.cards)) {
      for (const variant of HASH_VARIANTS) card[variant] = card[variant]! + card[variant]!
    }
    const decoded = decodeHashDatabase(encodeHashDatabase(database))
    expect(decoded.hashBitLength).toBe(512)
    expect(decoded.hashMode).toBe('dual')
    expect(decoded.cards['card-0']!.hash.length).toBe(128)
    expect(decoded.cards['card-0']!.hash).toBe(database.cards['card-0']!.hash!)
  })

  test('is meaningfully smaller than the JSON it replaces', () => {
    const database = makeDatabase(500)
    // Minified and WITHOUT the three reverse indexes a real database carries,
    // so this is the conservative comparison: against the files on disk the
    // ratio is ~4.9x, against this floor it is ~2.5x.
    const json = Buffer.byteLength(JSON.stringify(database))
    expect(encodeHashDatabase(database).byteLength).toBeLessThan(json / 2)
  })
})

describe('rejecting bad input', () => {
  test('refuses a file that is not a packed database', () => {
    // Long enough to clear the header-length check, so it is the magic that rejects it.
    const json = new TextEncoder().encode(`{"cards":{},"padding":"${'x'.repeat(64)}"}`)
    expect(() => decodeHashDatabase(json)).toThrow(/bad magic/)
  })

  test('refuses a file too short to hold a header', () => {
    expect(() => decodeHashDatabase(new Uint8Array(8))).toThrow(/too short/)
  })

  test('refuses a truncated file rather than returning partial cards', () => {
    const packed = encodeHashDatabase(makeDatabase(10))
    expect(() => decodeHashDatabase(packed.slice(0, packed.byteLength - 40))).toThrow(/hash block/)
  })

  test('names the fix when the format version is newer than this build', () => {
    const packed = encodeHashDatabase(makeDatabase(2))
    new DataView(packed.buffer).setUint16(4, HASH_DB_FORMAT_VERSION + 1, true)
    expect(() => decodeHashDatabase(packed)).toThrow(/regenerate/)
  })

  test('refuses a hash whose length does not match hashBitLength', () => {
    const database = makeDatabase(2)
    database.cards['card-0']!.hash = 'abcd'
    expect(() => encodeHashDatabase(database)).toThrow(/expected 64 hex chars, got 4/)
  })

  test('refuses a non-hex hash instead of writing silent garbage', () => {
    const database = makeDatabase(2)
    database.cards['card-0']!.hash = 'z'.repeat(64)
    expect(() => encodeHashDatabase(database)).toThrow(/non-hex/)
  })

  test('refuses a prints map that does not cover every card', () => {
    const database = makeDatabase(4, { prints: true })
    delete database.prints!['card-2']
    expect(() => encodeHashDatabase(database)).toThrow(/missing an entry for 'card-2'/)
  })

  test('refuses an unknown hash mode', () => {
    const database = makeDatabase(2)
    database.hashMode = 'blake3'
    expect(() => encodeHashDatabase(database)).toThrow(/unknown hash mode/)
  })
})

/**
 * The synthetic cases above pin the format; this pins it against the real
 * databases, which are what actually ship. It reads the JSON half, which is a
 * working file and not shipped (only the packed .bin is), so it is skipped
 * on a checkout that has not generated the databases offline.
 */
describe('round trip against the generated databases', () => {
  const REPO_ROOT = resolve(import.meta.dir, '../../..')
  const GAMES = ['lorcana', 'riftbound', 'pokemon', 'mtg'] as const

  for (const game of GAMES) {
    const file = join(REPO_ROOT, 'data', game, 'recognition', 'card_hashes_complete.json')
    const present = existsSync(file)

    test.skipIf(!present)(`${game}: every card survives the round trip`, () => {
      const database = JSON.parse(readFileSync(file, 'utf8')) as EncodableHashDatabase
      const decoded = decodeHashDatabase(encodeHashDatabase(database))

      const ids = Object.keys(database.cards)
      expect(Object.keys(decoded.cards)).toEqual(ids)
      for (const id of ids) {
        for (const variant of HASH_VARIANTS) {
          expect(decoded.cards[id]![variant]).toBe(database.cards[id]![variant]!)
        }
      }
      for (const table of ['full_hashes', 'top_hashes', 'left_hashes'] as const) {
        const original = (database as unknown as Record<string, Record<string, string[]>>)[table]!
        expect(Object.keys(decoded[table]).length).toBe(Object.keys(original).length)
        for (const [hash, cardIds] of Object.entries(original)) {
          expect([...decoded[table][hash]!].sort()).toEqual([...cardIds].sort())
        }
      }
      expect(decoded.prints).toEqual(database.prints)
      expect(decoded.hashMode).toBe(database.hashMode as never)
      expect(decoded.hashBitLength).toBe(database.hashBitLength)
    }, 120_000)
  }
})
