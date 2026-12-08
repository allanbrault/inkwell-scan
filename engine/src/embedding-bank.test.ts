import { describe, expect, test } from 'bun:test'
import {
  chooseLook,
  decodeEmbeddingBank,
  decodeEmbeddingBankIndex,
  embeddingConfirm,
  embeddingCropMode,
  embeddingPrintChoice,
  encodeEmbeddingBankV1,
  isEmbeddingConfirm,
  embeddingRotationRetry,
  matchEmbedding,
  matchLook,
  preferredPrint,
  type EmbeddingBank,
  type EmbeddingMatch,
} from './embedding-bank'

// Written by the offline bank writer (bankio.py `write_bank`): five rows of
// dim 8, rows 0 and 1 one identity group (a reprint), accept tau .6 / delta .05.
// The expected numbers below are what bankio.py `match` returned for the same
// queries, so this pins the Python writer and the TypeScript reader together.
const FIXTURE =
  'SVdFQgEAAQAIAAAABQAAAKAAAAAAAAAAAAAAAAAAAAB7ImdhbWVJZCI6ImxvcmNhbmEiLCJhY2NlcHQiOnsidGF1IjowLjYsImRlbHRhIjowLjA1fSwicHJpbnRJZHMiOlsiMS0xIiwiOS0xIiwiMS0yIiwiMS0zIiwiMS00Il0sImNhcmRJZHMiOlsiMS0xIiwiOS0xIiwiMS0yIiwiMS0zIiwiMS00Il0sImdyb3VwcyI6WzAsMCwxLDIsM119IzguuccumrBXr/6qGLiFqyQ4FrnuLrewhK+Kqy+44auJM3avfTc/rhIiCzpDNOazv6wEM0g6AK9TroE2wbWTr3cz6DAxJqsx+7lRNA+0Drc='

const Q = Float32Array.from([
  0.5903992056846619, -0.6258101463317871, 0.06656799465417862, -0.27251744270324707,
  -0.12146755307912827, -0.06492268294095993, -0.4022729694843292, 0.01733526773750782,
])
// halfway between rows 2 and 3: a lookalike with no margin
const QR = Float32Array.from([
  0.09090009331703186, 0.05784863978624344, 0.7061523199081421, -0.11662588268518448,
  -0.049001097679138184, 0.654700756072998, -0.052552152425050735, -0.20577193796634674,
])

const bank = decodeEmbeddingBank(Buffer.from(FIXTURE, 'base64'))

describe('decodeEmbeddingBank', () => {
  test('reads the header, metadata and rows', () => {
    expect(bank.dim).toBe(8)
    expect(bank.count).toBe(5)
    expect(bank.printIds).toEqual(['1-1', '9-1', '1-2', '1-3', '1-4'])
    expect(Array.from(bank.groups)).toEqual([0, 0, 1, 2, 3])
    expect(bank.meta.gameId).toBe('lorcana')
    expect(bank.meta.accept).toEqual({ tau: 0.6, delta: 0.05 })
    for (let r = 0; r < bank.count; r += 1) {
      let n = 0
      for (let d = 0; d < bank.dim; d += 1) n += bank.vectors[r * bank.dim + d]! ** 2
      expect(Math.sqrt(n)).toBeCloseTo(1, 2)
    }
  })

  test('rejects anything that is not a bank', () => {
    expect(() => decodeEmbeddingBank(new Uint8Array(64))).toThrow('bad magic')
    const truncated = Buffer.from(FIXTURE, 'base64').subarray(0, 200)
    expect(() => decodeEmbeddingBank(truncated)).toThrow('truncated')
  })
})

describe('matchEmbedding', () => {
  test('a clear match: the reprint in its own group does not eat the margin', () => {
    const m = matchEmbedding(bank, Q)!
    expect(m.row).toBe(0)
    expect(m.score).toBeCloseTo(0.9790233373641968, 4)
    expect(m.margin).toBeCloseTo(0.8162184357643127, 4)
    expect(m.accepted).toBe(true)
    expect(m.rotated).toBe(false)
  })

  test('a lookalike between two cards abstains on the margin', () => {
    const m = matchEmbedding(bank, QR)!
    expect(m.row).toBe(3)
    expect(m.score).toBeCloseTo(0.8873629570007324, 4)
    expect(m.margin).toBeLessThan(0.001)
    expect(m.accepted).toBe(false)
  })

  test('the better orientation wins', () => {
    const m = matchEmbedding(bank, QR, Q)!
    expect(m.row).toBe(0)
    expect(m.rotated).toBe(true)
    expect(m.accepted).toBe(true)
  })

  test('an explicit accept rule overrides the bank', () => {
    expect(matchEmbedding(bank, Q, undefined, { tau: 0.99, delta: 0 })!.accepted).toBe(false)
  })
})

/** The fixture with its metadata JSON patched (re-padded as bankio.py does). */
function withMeta(patch: Record<string, unknown>): Uint8Array {
  const bytes = Buffer.from(FIXTURE, 'base64')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const metaLength = view.getUint32(16, true)
  const meta = { ...JSON.parse(bytes.subarray(32, 32 + metaLength).toString('utf8')), ...patch }
  const start = 32 + metaLength + ((16 - ((32 + metaLength) % 16)) % 16)
  const blob = Buffer.from(JSON.stringify(meta))
  const pad = (16 - ((32 + blob.length) % 16)) % 16
  const head = Buffer.from(bytes.subarray(0, 32))
  new DataView(head.buffer, head.byteOffset, 32).setUint32(16, blob.length, true)
  return Buffer.concat([head, blob, Buffer.alloc(pad), bytes.subarray(start)])
}

describe('crop settings in the metadata', () => {
  test('a bank without them is read exactly as before: quad crop, no retry', () => {
    expect(embeddingCropMode(bank)).toBe('quad')
    expect(embeddingRotationRetry(bank)).toBe(false)
    expect(bank.meta.cropMode).toBeUndefined()
  })

  test('cropMode box and rotationRetry are read from the metadata', () => {
    const boxed = decodeEmbeddingBank(withMeta({ cropMode: 'box', rotationRetry: true }))
    expect(embeddingCropMode(boxed)).toBe('box')
    expect(embeddingRotationRetry(boxed)).toBe(true)
    // Same rows, same answers.
    expect(boxed.vectors).toEqual(bank.vectors)
    expect(matchEmbedding(boxed, Q)).toEqual(matchEmbedding(bank, Q))
    expect(embeddingCropMode(decodeEmbeddingBank(withMeta({ cropMode: 'quad', rotationRetry: false })))).toBe('quad')
  })

  test('a value this reader does not know is an error, not a silent quad', () => {
    expect(() => decodeEmbeddingBank(withMeta({ cropMode: 'mask' }))).toThrow('cropMode')
    expect(() => decodeEmbeddingBank(withMeta({ rotationRetry: 'yes' }))).toThrow('rotationRetry')
    expect(() => decodeEmbeddingBank(withMeta({ artGroups: [0, 1] }))).toThrow('artGroups')
  })
})

describe('the vote confirm rule in the metadata', () => {
  const confirm = { sureTau: 0.6, sureReads: 2, weakReads: 5, source: '2026-11-30 simulated camera tracks' }

  test('a bank without it has none', () => {
    expect(bank.meta.confirm).toBeUndefined()
    expect(embeddingConfirm(bank)).toBeNull()
  })

  test('is read without its provenance, and changes nothing about matching', () => {
    const ruled = decodeEmbeddingBank(withMeta({ confirm }))
    expect(embeddingConfirm(ruled)).toEqual({ sureTau: 0.6, sureReads: 2, weakReads: 5 })
    expect(matchEmbedding(ruled, Q)).toEqual(matchEmbedding(bank, Q))
  })

  test('a rule this reader cannot read is ignored, not an error: the bank loads with the old vote', () => {
    for (const bad of [true, { sureTau: 0.6, sureReads: 2 }, { sureTau: '0.6', sureReads: 2, weakReads: 5 }, { sureTau: 0.6, sureReads: 0, weakReads: 5 }, { sureTau: 0.6, sureReads: 2, weakReads: 4.5 }]) {
      expect(embeddingConfirm(decodeEmbeddingBank(withMeta({ confirm: bad })))).toBeNull()
      expect(isEmbeddingConfirm(bad)).toBe(false)
    }
    expect(isEmbeddingConfirm(confirm)).toBe(true)
  })

  test('survives the version 1 re-encode', () => {
    const ruled = decodeEmbeddingBank(withMeta({ confirm }))
    const back = decodeEmbeddingBank(encodeEmbeddingBankV1(ruled))
    expect(back.meta.confirm).toEqual(confirm)
    expect(embeddingConfirm(back)).toEqual(embeddingConfirm(ruled))
  })
})

/** A look with the given score and acceptance, for the orientation rule. */
function look(quarterTurns: number, score: number, accepted: boolean): EmbeddingMatch {
  return { row: quarterTurns, printId: `p${quarterTurns}`, cardId: `c${quarterTurns}`, score, margin: accepted ? 0.2 : 0, rotated: quarterTurns === 2, quarterTurns, accepted }
}

describe('chooseLook (quarter-turn retry)', () => {
  test('an accepted upright look is the answer and the turns are never computed', () => {
    const first = look(0, 0.7, true)
    let called = false
    expect(chooseLook(first, () => { called = true; return [] })).toBe(first)
    expect(called).toBe(false)
  })

  test('otherwise the accepted look with the highest score wins', () => {
    const looks = [look(0, 0.5, false), look(1, 0.66, true), look(2, 0.45, false), look(3, 0.71, true)]
    expect(chooseLook(looks[0]!, () => looks).quarterTurns).toBe(3)
  })

  test('an accepted look beats a higher score that is not accepted', () => {
    const looks = [look(0, 0.5, false), look(1, 0.8, false), look(2, 0.45, false), look(3, 0.6, true)]
    expect(chooseLook(looks[0]!, () => looks).quarterTurns).toBe(3)
  })

  test('equal accepted scores: the lower turn', () => {
    const looks = [look(0, 0.5, false), look(1, 0.7, true), look(2, 0.45, false), look(3, 0.7, true)]
    expect(chooseLook(looks[0]!, () => looks).quarterTurns).toBe(1)
  })

  test('nothing accepted: the first look stands unless a turn scores strictly higher, and nothing is named', () => {
    const first = look(2, 0.55, false)
    const tie = [look(0, 0.5, false), look(1, 0.55, false), first, look(3, 0.4, false)]
    expect(chooseLook(first, () => tie)).toBe(first)
    const higher = [look(0, 0.5, false), look(1, 0.58, false), first, look(3, 0.4, false)]
    const chosen = chooseLook(first, () => higher)
    expect(chosen.quarterTurns).toBe(1)
    expect(chosen.accepted).toBe(false)
  })

  test('the four looks of a real bank: a turned query is found by the retry', () => {
    const first = matchEmbedding(bank, QR, QR)!
    expect(first.accepted).toBe(false)
    const all = [matchLook(bank, QR, 0)!, matchLook(bank, Q, 1)!, matchLook(bank, QR, 2)!, matchLook(bank, QR, 3)!]
    const chosen = chooseLook(first, () => all)
    expect(chosen.quarterTurns).toBe(1)
    expect(chosen.row).toBe(0)
    expect(chosen.accepted).toBe(true)
  })
})

describe('name-level identity groups', () => {
  // Rows: two arts of one card name (A-1, A-2), and another card B.
  const unit = (v: number[]) => { const n = Math.hypot(...v); return v.map((x) => x / n) }
  const rows = [unit([1, 0.3, 0]), unit([1, 0, 0.3]), unit([0, 1, 0])]
  const makeBank = (groups: number[]): EmbeddingBank => ({
    dim: 3,
    count: 3,
    vectors: Float32Array.from(rows.flat()),
    printIds: ['A-1', 'A-2', 'B-1'],
    cardIds: ['A-1', 'A-2', 'B-1'],
    groups: Int32Array.from(groups),
    meta: { accept: { tau: 0.6, delta: 0.05 } },
  })
  // Nearest A-2, but A-1 is almost as near: art groups see a lookalike.
  const query = Float32Array.from(unit([1, 0.12, 0.16]))

  test('art groups: two arts of one card compete, and the matcher abstains', () => {
    const m = matchEmbedding(makeBank([0, 1, 2]), query)!
    expect(m.printId).toBe('A-2')
    expect(m.margin).toBeLessThan(0.05)
    expect(m.accepted).toBe(false)
  })

  test('name groups: the margin is over the other card, and the shown print is still the nearest art', () => {
    const m = matchEmbedding(makeBank([0, 0, 1]), query)!
    expect(m.accepted).toBe(true)
    expect(m.printId).toBe('A-2')
    expect(m.cardId).toBe('A-2')
    expect(m.margin).toBeGreaterThan(0.5)
  })

  test('a bank where every row is one group: the margin is taken against -1, as bankio.py does', () => {
    const m = matchEmbedding(makeBank([0, 0, 0]), query)!
    expect(m.margin).toBeCloseTo(m.score + 1, 6)
  })
})

// The same five rows written by bankio.py in format version 2 (int8 vectors,
// the ids and groups as tables), and the numbers bankio.py `match` returned
// for Q and QR against it.
const FIXTURE_V2 =
  'SVdFQgIAAgAIAAAABQAAADYAAAA2AAAAAAAAAAAAAAB7ImdhbWVJZCI6ImxvcmNhbmEiLCJhY2NlcHQiOnsidGF1IjowLjYsImRlbHRhIjowLjA1fX0AAAAAAAAAAAAAAQAAAAUAAAADMS0xAzktMQMxLTIDMS0zAzEtNAAAAAAAAAAAAgAAAAAAAAABAAIAAwAAAAAAAAAAAAAAAAAAAIxtpztWd6Q7aanCO5eZyjtdt8A7ZYEV5Or1nPRngRbj6fSY9CjsT/ACfy3X9CN/7vBCxu0oGgQegS7VtQ=='

// bankio.py, float16 in format version 2, with the table forms the real banks
// use: UUID print ids (one an MTG back face, "<uuid>:1"), card ids pooled
// (three rows share a card), and an artGroups value past uint16.
const FIXTURE_V2_TABLES =
  'SVdFQgIAAQAIAAAABQAAADYAAAC5AAAAAAAAAAAAAAB7ImdhbWVJZCI6ImxvcmNhbmEiLCJhY2NlcHQiOnsidGF1IjowLjYsImRlbHRhIjowLjA1fX0AAAAAAAAAAAAAAQEAAAUAAAAAAEGbC7pEiI96YZRUTOkeAAAenyBbFUHLv4JGFy3swjUCOjEueBv9+MtNILl3Q1nzohMRAKimQykJ/E4Nt9E3hjXygBoA/////wAAQACAAAAAAAAAAQABAQIAAgAAAC54G/34y00guXdDWfOiExEAqKZDKQn8Tg230TeGNfKAGgAAAAAAAAABAAEAAgAAAAAAAAABAAIAAwAEAAAAAAAAAAEAAAACAAAAAwAAAHARAQAAAAAAAAAAIzguuccumrBXr/6qGLiFqyQ4FrnuLrewhK+Kqy+44auJM3avfTc/rhIiCzpDNOazv6wEM0g6AK9TroE2wbWTr3cz6DAxJqsx+7lRNA+0Drc='

describe('format version 2', () => {
  const v2 = decodeEmbeddingBank(Buffer.from(FIXTURE_V2, 'base64'))

  test('int8 rows decode to unit length, close to the float16 ones', () => {
    expect(v2.count).toBe(5)
    expect(v2.printIds).toEqual(bank.printIds)
    expect(v2.cardIds).toEqual(bank.cardIds)
    expect(Array.from(v2.groups)).toEqual([0, 0, 1, 2, 3])
    expect(v2.meta).toEqual(bank.meta)
    expect(v2.vectors[0]).toBeCloseTo(0.5160589218139648, 6)
    expect(v2.vectors[6]).toBeCloseTo(-0.510949432849884, 6)
    for (let r = 0; r < v2.count; r += 1) {
      let n = 0
      for (let d = 0; d < v2.dim; d += 1) {
        n += v2.vectors[r * v2.dim + d]! ** 2
        expect(Math.abs(v2.vectors[r * v2.dim + d]! - bank.vectors[r * bank.dim + d]!)).toBeLessThan(0.01)
      }
      expect(Math.sqrt(n)).toBeCloseTo(1, 5)
    }
  })

  test('matches as bankio.py does, and as version 1 decides', () => {
    const m = matchEmbedding(v2, Q)!
    expect(m.row).toBe(0)
    expect(m.score).toBeCloseTo(0.9786844253540039, 5)
    expect(m.margin).toBeCloseTo(0.8147557377815247, 5)
    expect(m.accepted).toBe(true)
    const r = matchEmbedding(v2, QR)!
    expect(r.row).toBe(3)
    expect(r.score).toBeCloseTo(0.8882697224617004, 5)
    expect(r.margin).toBeCloseTo(0.0016232728958129883, 5)
    expect(r.accepted).toBe(false)
  })

  test('UUID ids, pooled card ids and int32 art groups', () => {
    const t = decodeEmbeddingBank(Buffer.from(FIXTURE_V2_TABLES, 'base64'))
    expect(t.printIds).toEqual([
      '0000419b-0bba-4488-8f7a-6194544ce91e',
      '001e9f20-5b15-41cb-bf82-46172decc235:1',
      '2e781bfd-f8cb-4d20-b977-4359f3a21311',
      'a8a64329-09fc-4e0d-b7d1-378635f2801a',
      'ffffffff-0000-4000-8000-000000000001',
    ])
    expect(t.cardIds).toEqual([
      ...Array(3).fill('2e781bfd-f8cb-4d20-b977-4359f3a21311'),
      ...Array(2).fill('a8a64329-09fc-4e0d-b7d1-378635f2801a'),
    ])
    expect(t.meta.artGroups).toEqual([0, 1, 2, 3, 70000])
    // float16 in version 2 is the version 1 rows, bit for bit.
    expect(t.vectors).toEqual(bank.vectors)
  })

  test('the index reads the tables without the vectors', () => {
    const index = decodeEmbeddingBankIndex(Buffer.from(FIXTURE_V2_TABLES, 'base64'))
    expect(index.cardIds[4]).toBe('a8a64329-09fc-4e0d-b7d1-378635f2801a')
    expect('vectors' in index).toBe(false)
  })

  test('a truncated table is an error', () => {
    expect(() => decodeEmbeddingBank(Buffer.from(FIXTURE_V2_TABLES, 'base64').subarray(0, 120))).toThrow('truncated')
  })

  test('re-encoded as version 1 for the older readers', () => {
    const t = decodeEmbeddingBank(Buffer.from(FIXTURE_V2_TABLES, 'base64'))
    const v1 = encodeEmbeddingBankV1(t)
    expect(Array.from(v1.subarray(4, 7))).toEqual([1, 0, 1])
    const back = decodeEmbeddingBank(v1)
    expect(back.printIds).toEqual(t.printIds)
    expect(back.cardIds).toEqual(t.cardIds)
    expect(Array.from(back.groups)).toEqual(Array.from(t.groups))
    expect(back.meta).toEqual(t.meta)
    expect(back.vectors).toEqual(t.vectors)
    // float16 rows re-encode to the same bytes: the original version 1 file's vectors.
    const original = Buffer.from(FIXTURE, 'base64')
    expect(Buffer.from(v1.subarray(v1.length - 80))).toEqual(original.subarray(original.length - 80))
    // int8 rows round to the nearest float16.
    const fromInt8 = decodeEmbeddingBank(encodeEmbeddingBankV1(v2))
    for (let i = 0; i < v2.vectors.length; i += 1) expect(Math.abs(fromInt8.vectors[i]! - v2.vectors[i]!)).toBeLessThan(5e-4)
  })
})

describe('preferredPrint', () => {
  // base1-52 and its English-only base4-78 reprint are one picture; lc-45 is alone.
  const reprints: EmbeddingBank = {
    dim: 1, count: 3, vectors: Float32Array.from([1, 1, 1]),
    printIds: ['base4-78', 'base1-52', 'lc-45'], cardIds: ['base4-78', 'base1-52', 'lc-45'],
    groups: Int32Array.from([0, 0, 1]), meta: { gameId: 'pokemon', accept: { tau: 0.5, delta: 0 }, artGroups: [7, 7, 8] } as EmbeddingBank['meta'],
  }
  const matched = (row: number): EmbeddingMatch => ({
    row, printId: reprints.printIds[row]!, cardId: reprints.cardIds[row]!, score: 0.8, margin: 0.2, rotated: false, quarterTurns: 0, accepted: true,
  })

  test('names the best-ranked print of the same artwork, keeping the score', () => {
    const ranks = new Map([['base1-52', 3], ['base4-78', 1_000_010]])
    const named = preferredPrint(reprints, matched(0), ranks)
    expect([named.row, named.printId, named.cardId]).toEqual([1, 'base1-52', 'base1-52'])
    expect([named.score, named.margin, named.accepted]).toEqual([0.8, 0.2, true])
  })

  test('keeps the match without ranks, without art groups, or for a picture printed once', () => {
    expect(preferredPrint(reprints, matched(0), null)).toEqual(matched(0))
    expect(preferredPrint({ ...reprints, meta: { ...reprints.meta, artGroups: undefined } }, matched(0), new Map([['base1-52', 0]]))).toEqual(matched(0))
    expect(preferredPrint(reprints, matched(2), new Map([['base1-52', 0]]))).toEqual(matched(2))
  })

  test('an unranked print never displaces a ranked one, and ties keep the match', () => {
    expect(preferredPrint(reprints, matched(1), new Map([['base1-52', 5]])).row).toBe(1)
    expect(preferredPrint(reprints, matched(0), new Map([['base1-52', 5]])).row).toBe(1)
    expect(preferredPrint(reprints, matched(0), new Map([['base1-52', 5], ['base4-78', 5]])).row).toBe(0)
  })
})

describe('artPeers (which printing)', () => {
  // Rows 0, 1, 3 are one picture: p-a (two pictures of it) and its reprint p-b; row 2 is another card.
  const peered: EmbeddingBank = {
    dim: 2, count: 4,
    vectors: Float32Array.from([1, 0, 0.8, 0.6, 0, 1, 0.6, 0.8]),
    printIds: ['p-a', 'p-b', 'p-c', 'p-a'], cardIds: ['c-a', 'c-b', 'c-c', 'c-a'],
    groups: Int32Array.from([0, 0, 1, 0]), meta: { gameId: 'pokemon', accept: { tau: 0.5, delta: 0 }, artGroups: [5, 5, 6, 5] } as EmbeddingBank['meta'],
  }

  test('not asked for: no artPeers key at all', () => {
    expect('artPeers' in matchEmbedding(peered, Float32Array.from([1, 0]), Float32Array.from([0, 1]))!).toBe(false)
    expect('artPeers' in matchLook(peered, Float32Array.from([1, 0]), 1)!).toBe(false)
  })

  test('one per print of the matched picture (its best row), best first, scored on the look that won', () => {
    // The 180 look [0.6, 0.8] wins (row 3 scores 1): the peers are its scores, not the upright's.
    const match = matchEmbedding(peered, Float32Array.from([Math.SQRT1_2, Math.SQRT1_2]), Float32Array.from([0.6, 0.8]), undefined, true)!
    expect([match.row, match.quarterTurns]).toEqual([3, 2])
    expect(match.artPeers!.map((p) => p.printId)).toEqual(['p-a', 'p-b'])
    expect(match.artPeers![0]!.score).toBeCloseTo(1, 5)
    expect(match.artPeers![1]!.score).toBeCloseTo(0.96, 5)
    expect(match.artPeers![1]!.cardId).toBe('c-b')
  })

  test('falls back to the identity groups without artGroups, and survives preferredPrint', () => {
    const noArt = { ...peered, meta: { ...peered.meta, artGroups: undefined } }
    const match = matchLook(noArt, Float32Array.from([1, 0]), 0, undefined, true)!
    expect(match.artPeers!.map((p) => p.printId)).toEqual(['p-a', 'p-b'])
    const named = preferredPrint(peered, matchLook(peered, Float32Array.from([1, 0]), 0, undefined, true)!, new Map([['p-b', 1], ['p-a', 2]]))
    expect(named.printId).toBe('p-b')
    expect(named.artPeers!.map((p) => p.printId)).toEqual(['p-a', 'p-b'])
  })

  test('the near-tie rule is read leniently from the metadata', () => {
    expect(embeddingPrintChoice(bank)).toBeNull()
    expect(embeddingPrintChoice(decodeEmbeddingBank(withMeta({ printChoice: { delta: 0.02, minReads: 3, source: 'x' } })))).toEqual({ delta: 0.02, minReads: 3, source: 'x' })
    expect(embeddingPrintChoice(decodeEmbeddingBank(withMeta({ printChoice: { delta: 'wide' } })))).toBeNull()
    const ruled = decodeEmbeddingBank(withMeta({ printChoice: { delta: 0.02 } }))
    expect(matchEmbedding(ruled, Q)).toEqual(matchEmbedding(bank, Q))
    expect(decodeEmbeddingBank(encodeEmbeddingBankV1(ruled)).meta.printChoice).toEqual({ delta: 0.02 })
  })
})
