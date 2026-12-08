import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PRINT_RANK_TIER,
  addPrintRead,
  artPeersFromScores,
  parsePrintChoiceRule,
  printChoiceOf,
  type PrintCandidate,
  type PrintChoiceReason,
  type PrintChoiceRule,
  type PrintTally,
} from './print-choice'

/**
 * The shared "which printing" fixture, the one ScanKit and the Android port
 * read too. It lives with the iOS tests; the public export of this package has
 * no `ios/` directory, and only then is the suite skipped (a fixture moved or
 * renamed inside the repo fails here instead of skipping).
 */
const repoRoot = join(import.meta.dir, '..', '..', '..')
const fixturePath = join(repoRoot, 'ios', 'ScanKit', 'Tests', 'ScanKitTests', 'Fixtures', 'print-choice.json')
const haveIos = existsSync(join(repoRoot, 'ios'))

interface ExpectedChoice {
  representative: string
  reason: PrintChoiceReason
  reads: number
  candidates: Array<{ printId: string; score: number }>
}

interface FixtureCase {
  name: string
  reads?: Array<{ row: number; scores: number[] }>
  tally?: { group: number; reads: number; prints: Record<string, { sum: number; count: number }> }
  filter: string[] | null
  ranks: 'default' | Record<string, number> | null
  narrowLanguage: boolean
  rule: PrintChoiceRule | null
  alwaysAsk: boolean
  representative: string
  expect: { printId: string; printChoice: ExpectedChoice | null; lastPeers?: Array<{ printId: string; score: number }> }
}

interface Fixture {
  tolerance: number
  rankTier: number
  bank: { printIds: string[]; artGroups: number[] }
  ranks: Record<string, number>
  meta: Array<{ name: string; value: unknown; expect: PrintChoiceRule | null }>
  cases: FixtureCase[]
}

const fixture: Fixture | null = haveIos ? (JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture) : null

function closeTo(actual: Array<{ printId: string; score: number }>, expected: Array<{ printId: string; score: number }>, tolerance: number): void {
  expect(actual.map((c) => c.printId)).toEqual(expected.map((c) => c.printId))
  actual.forEach((candidate, i) => expect(Math.abs(candidate.score - expected[i]!.score)).toBeLessThanOrEqual(tolerance))
}

describe.skipIf(!haveIos)('print-choice.json (shared with ScanKit and Android)', () => {
  const f = fixture!

  test('the rank tier is the catalogs\' encoding', () => {
    expect(f.rankTier).toBe(PRINT_RANK_TIER)
  })

  for (const meta of f?.meta ?? []) {
    test(`meta: ${meta.name}`, () => {
      expect(parsePrintChoiceRule(meta.value)).toEqual(meta.expect)
    })
  }

  for (const c of f?.cases ?? []) {
    test(c.name, () => {
      const allowed = c.filter ? new Set(c.filter) : null
      let tally: PrintTally | null = null
      let lastPeers: PrintCandidate[] = []
      if (c.reads) {
        for (const read of c.reads) {
          lastPeers = artPeersFromScores(f.bank, read.row, read.scores, allowed)
          tally = addPrintRead(tally, f.bank.artGroups[read.row]!, lastPeers)
        }
      } else if (c.tally) {
        tally = {
          group: c.tally.group,
          reads: c.tally.reads,
          prints: new Map(Object.entries(c.tally.prints).map(([printId, entry]) => [printId, { cardId: printId, ...entry }])),
        }
      }
      const ranks = c.ranks === 'default' ? f.ranks : c.ranks
      const outcome = printChoiceOf({
        representative: c.representative,
        tally,
        allowed,
        ranks: ranks ? new Map(Object.entries(ranks)) : null,
        narrowLanguage: c.narrowLanguage,
        rule: c.rule,
        alwaysAsk: c.alwaysAsk,
      })
      expect(outcome.printId).toBe(c.expect.printId)
      if (c.expect.lastPeers) closeTo(lastPeers, c.expect.lastPeers, f.tolerance)
      if (c.expect.printChoice === null) {
        expect(outcome.printChoice).toBeNull()
        return
      }
      const choice = outcome.printChoice!
      expect(choice).not.toBeNull()
      expect({ representative: choice.representative, reason: choice.reason, reads: choice.reads }).toEqual({
        representative: c.expect.printChoice.representative,
        reason: c.expect.printChoice.reason,
        reads: c.expect.printChoice.reads,
      })
      closeTo(choice.candidates, c.expect.printChoice.candidates, f.tolerance)
    })
  }
})

describe('print choice (web specifics)', () => {
  test('peers carry the card of the print', () => {
    const peers = artPeersFromScores({ printIds: ['p1', 'p2', 'p1'], cardIds: ['c1', 'c2', 'c1'], artGroups: [4, 4, 4] }, 0, [0.5, 0.7, 0.9])
    expect(peers).toEqual([{ printId: 'p1', cardId: 'c1', score: 0.9 }, { printId: 'p2', cardId: 'c2', score: 0.7 }])
  })

  test('a resolved print names its card', () => {
    const tally = addPrintRead(null, 4, [{ printId: 'p2', cardId: 'c2', score: 0.9 }, { printId: 'p1', cardId: 'c1', score: 0.7 }])
    expect(printChoiceOf({ representative: 'p1', tally, rule: { delta: 0.03, minReads: 1 } })).toEqual({ printChoice: null, printId: 'p2', cardId: 'c2' })
  })

  test('the same tally object grows while the group stays', () => {
    const first = addPrintRead(null, 4, [{ printId: 'p1', cardId: 'c1', score: 0.8 }])
    const second = addPrintRead(first, 4, [{ printId: 'p1', cardId: 'c1', score: 0.6 }])
    expect(second).toBe(first)
    expect(second.reads).toBe(2)
    expect(second.prints.get('p1')).toEqual({ cardId: 'c1', sum: 0.8 + 0.6, count: 2 })
    expect(addPrintRead(second, 5, []).reads).toBe(1)
  })
})
