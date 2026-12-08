import { describe, expect, test } from 'bun:test'
import { HIDE_AFTER, HoverVote, SWITCH_AFTER } from './vote'

describe('HoverVote', () => {
  test('the first recognition shows at once', () => {
    const vote = new HoverVote()
    expect(vote.push({ kind: 'card', cardId: 'a' })).toBe('a')
  })

  test('an unreadable frame keeps the card', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'a' })
    expect(vote.push({ kind: 'unreadable' })).toBe('a')
    expect(vote.push({ kind: 'unreadable' })).toBe('a')
  })

  test('a different card needs consecutive votes to take over', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'a' })
    for (let i = 1; i < SWITCH_AFTER; i++) expect(vote.push({ kind: 'card', cardId: 'b' })).toBe('a')
    expect(vote.push({ kind: 'card', cardId: 'b' })).toBe('b')
  })

  test('a confirmation of the shown card resets the challenger', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'a' })
    vote.push({ kind: 'card', cardId: 'b' })
    vote.push({ kind: 'card', cardId: 'a' })
    for (let i = 1; i < SWITCH_AFTER; i++) expect(vote.push({ kind: 'card', cardId: 'b' })).toBe('a')
  })

  test('hides after enough frames with nothing under the pointer', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'a' })
    for (let i = 1; i < HIDE_AFTER; i++) expect(vote.push({ kind: 'nothing' })).toBe('a')
    expect(vote.push({ kind: 'nothing' })).toBeNull()
  })

  test('a detection between misses resets the miss count', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'a' })
    vote.push({ kind: 'nothing' })
    vote.push({ kind: 'unreadable' })
    for (let i = 1; i < HIDE_AFTER; i++) expect(vote.push({ kind: 'nothing' })).toBe('a')
  })
})

describe('HoverVote prints', () => {
  test('the first recognition shows its print', () => {
    const vote = new HoverVote()
    expect(vote.push({ kind: 'card', cardId: 'bolt', printId: 'bolt-m10' })).toBe('bolt')
    expect(vote.shownPrint).toBe('bolt-m10')
  })

  test('another print of the shown card never resets the card', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'bolt', printId: 'bolt-8ed' })
    // Two reprints of one artwork winning frame by frame in turn.
    for (let i = 0; i < 6; i++) {
      expect(vote.push({ kind: 'card', cardId: 'bolt', printId: i % 2 ? 'bolt-8ed' : 'bolt-9ed' })).toBe('bolt')
      expect(vote.shownPrint).toBe('bolt-8ed')
    }
  })

  test('a different print takes over after consecutive votes, the card staying', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'bolt', printId: 'bolt-m10' })
    for (let i = 1; i < SWITCH_AFTER; i++) {
      expect(vote.push({ kind: 'card', cardId: 'bolt', printId: 'bolt-sld' })).toBe('bolt')
      expect(vote.shownPrint).toBe('bolt-m10')
    }
    expect(vote.push({ kind: 'card', cardId: 'bolt', printId: 'bolt-sld' })).toBe('bolt')
    expect(vote.shownPrint).toBe('bolt-sld')
  })

  test('a new card brings its own print, and a hidden card forgets it', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'bolt', printId: 'bolt-m10' })
    for (let i = 0; i < SWITCH_AFTER; i++) vote.push({ kind: 'card', cardId: 'serra', printId: 'serra-m10' })
    expect(vote.shown).toBe('serra')
    expect(vote.shownPrint).toBe('serra-m10')
    for (let i = 0; i < HIDE_AFTER; i++) vote.push({ kind: 'nothing' })
    expect(vote.shownPrint).toBeNull()
  })

  test('an answer without a print keeps the shown one', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'bolt', printId: 'bolt-m10' })
    vote.push({ kind: 'card', cardId: 'bolt' })
    expect(vote.shownPrint).toBe('bolt-m10')
  })
})

describe('HoverVote card backs', () => {
  test('a back shows at once and never names a card', () => {
    const vote = new HoverVote()
    expect(vote.push({ kind: 'back' })).toBeNull()
    expect(vote.back).toBe(true)
    expect(vote.shown).toBeNull()
    expect(vote.shownPrint).toBeNull()
    expect(vote.push({ kind: 'unreadable' })).toBeNull()
    expect(vote.back).toBe(true)
  })

  test('a named card turned face down takes consecutive back reads, and the way back too', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'a', printId: 'a-1' })
    for (let i = 1; i < SWITCH_AFTER; i++) {
      expect(vote.push({ kind: 'back' })).toBe('a')
      expect(vote.back).toBe(false)
    }
    expect(vote.push({ kind: 'back' })).toBeNull()
    expect([vote.back, vote.shownPrint]).toEqual([true, null])
    for (let i = 1; i < SWITCH_AFTER; i++) {
      expect(vote.push({ kind: 'card', cardId: 'b' })).toBeNull()
      expect(vote.back).toBe(true)
    }
    expect(vote.push({ kind: 'card', cardId: 'b' })).toBe('b')
    expect(vote.back).toBe(false)
  })

  test('one stray back read does not unname a card', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'card', cardId: 'a' })
    vote.push({ kind: 'back' })
    vote.push({ kind: 'card', cardId: 'a' })
    for (let i = 1; i < SWITCH_AFTER; i++) expect(vote.push({ kind: 'back' })).toBe('a')
  })

  test('a back is forgotten like a card', () => {
    const vote = new HoverVote()
    vote.push({ kind: 'back' })
    for (let i = 0; i < HIDE_AFTER; i++) vote.push({ kind: 'nothing' })
    expect(vote.back).toBe(false)
    vote.push({ kind: 'back' })
    vote.reset()
    expect(vote.back).toBe(false)
  })
})

describe('HoverVote first name under a confirm rule', () => {
  const rule = { sureTau: 0.6, sureReads: 2, weakReads: 5 }
  const read = (cardId: string, score: number, group?: number) => ({ kind: 'card' as const, cardId, printId: cardId, score, ...(group !== undefined ? { group } : {}) })

  test('two sure reads in a row name the card, one does not', () => {
    const vote = new HoverVote()
    expect(vote.push(read('a', 0.7), rule)).toBeNull()
    expect(vote.pendingVotes).toBe(1)
    expect(vote.push(read('a', 0.65), rule)).toBe('a')
    expect(vote.shownPrint).toBe('a')
    expect(vote.pendingVotes).toBe(0)
  })

  test('weak reads need weakReads in a row', () => {
    const vote = new HoverVote()
    for (let i = 1; i < rule.weakReads; i++) expect(vote.push(read('a', 0.55), rule)).toBeNull()
    expect(vote.push(read('a', 0.55), rule)).toBe('a')
  })

  test('one weak read makes the whole run weak, wherever it falls', () => {
    const first = new HoverVote()
    first.push(read('a', 0.55), rule)
    expect(first.push(read('a', 0.9), rule)).toBeNull()
    const last = new HoverVote()
    last.push(read('a', 0.9), rule)
    expect(last.push(read('a', 0.59), rule)).toBeNull()
    for (let i = 2; i < rule.weakReads - 1; i++) expect(last.push(read('a', 0.9), rule)).toBeNull()
    expect(last.push(read('a', 0.9), rule)).toBe('a')
  })

  test('a score exactly at sureTau is sure, a read without a score is weak', () => {
    const at = new HoverVote()
    at.push(read('a', 0.6), rule)
    expect(at.push(read('a', 0.6), rule)).toBe('a')
    const unscored = new HoverVote()
    unscored.push({ kind: 'card', cardId: 'a' }, rule)
    expect(unscored.push(read('a', 0.9), rule)).toBeNull()
  })

  test('a rejected read, a disagreeing read, a back or no card starts the run over', () => {
    for (const breaker of [{ kind: 'unreadable' as const }, read('b', 0.9), { kind: 'nothing' as const }]) {
      const vote = new HoverVote()
      vote.push(read('a', 0.9), rule)
      vote.push(breaker, rule)
      expect(vote.push(read('a', 0.9), rule)).toBeNull()
      expect(vote.push(read('a', 0.9), rule)).toBe('a')
    }
    const backed = new HoverVote()
    backed.push(read('a', 0.9), rule)
    backed.push({ kind: 'back' }, rule)
    expect(backed.back).toBe(true)
    expect(backed.pendingVotes).toBe(0)
  })

  test('a weak run broken by a rejection needs weakReads again', () => {
    const vote = new HoverVote()
    for (let i = 1; i < rule.weakReads; i++) vote.push(read('a', 0.55), rule)
    vote.push({ kind: 'unreadable' }, rule)
    for (let i = 1; i < rule.weakReads; i++) expect(vote.push(read('a', 0.55), rule)).toBeNull()
    expect(vote.push(read('a', 0.55), rule)).toBe('a')
  })

  test('reads agree on the picture group: reprints of one artwork keep the run, the last read names', () => {
    const vote = new HoverVote()
    vote.push(read('base-4', 0.9, 7), rule)
    expect(vote.push(read('base2-4', 0.9, 7), rule)).toBe('base2-4')
    const other = new HoverVote()
    other.push(read('base-4', 0.9, 7), rule)
    expect(other.push(read('base-4', 0.9, 8), rule)).toBeNull()
  })

  test('once named, a change of card is SWITCH_AFTER reads, weak or not', () => {
    const vote = new HoverVote()
    vote.push(read('a', 0.9), rule)
    vote.push(read('a', 0.9), rule)
    for (let i = 1; i < SWITCH_AFTER; i++) expect(vote.push(read('b', 0.54), rule)).toBe('a')
    expect(vote.push(read('b', 0.54), rule)).toBe('b')
  })

  test('reset forgets a run in progress', () => {
    const vote = new HoverVote()
    vote.push(read('a', 0.9), rule)
    vote.reset()
    expect(vote.pendingVotes).toBe(0)
    expect(vote.push(read('a', 0.9), rule)).toBeNull()
  })

  test('without a rule the first read names the card at once, whatever its score', () => {
    for (const confirm of [undefined, null]) {
      const vote = new HoverVote()
      expect(vote.push(read('a', 0.31), confirm)).toBe('a')
      expect(vote.pendingVotes).toBe(0)
    }
  })
})
