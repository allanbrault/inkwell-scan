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
