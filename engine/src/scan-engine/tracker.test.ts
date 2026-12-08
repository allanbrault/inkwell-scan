import { describe, expect, test } from 'bun:test'
import { MISSES_TO_DROP, RECHECK_EVERY, Tracker, UNIDENTIFIED_FAST_ATTEMPTS, iou } from './tracker'

const box = (x: number, y: number, width = 100, height = 140) => ({ bbox: { x, y, width, height } })

describe('iou', () => {
  test('identical boxes overlap fully, disjoint ones not at all', () => {
    expect(iou(box(0, 0).bbox, box(0, 0).bbox)).toBe(1)
    expect(iou(box(0, 0).bbox, box(500, 0).bbox)).toBe(0)
  })
})

describe('Tracker', () => {
  test('a card that moves a little keeps its track', () => {
    const tracker = new Tracker()
    const [first] = tracker.update([box(100, 100)])
    const [second] = tracker.update([box(108, 104)])
    expect(second!.id).toBe(first!.id)
  })

  test('a card not seen for long enough is dropped', () => {
    const tracker = new Tracker()
    tracker.update([box(100, 100)])
    for (let i = 0; i < MISSES_TO_DROP; i++) tracker.update([])
    expect(tracker.tracks).toHaveLength(0)
  })

  test('a track carries its voted print, and another print of the card keeps its name', () => {
    const tracker = new Tracker()
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'bolt', 'bolt-8ed')
    expect([track!.cardId, track!.printId]).toEqual(['bolt', 'bolt-8ed'])
    tracker.settle(track!, 'bolt', 'bolt-9ed')
    expect([track!.cardId, track!.printId]).toEqual(['bolt', 'bolt-8ed'])
    tracker.settle(track!, null)
    expect([track!.cardId, track!.printId]).toEqual(['bolt', 'bolt-8ed'])
  })

  test('two neighbouring cards are two tracks', () => {
    const tracker = new Tracker()
    const tracks = tracker.update([box(100, 100), box(220, 100)])
    expect(new Set(tracks.map((track) => track.id)).size).toBe(2)
  })

  test('identified cards wait for a re-check; unidentified ones go first', () => {
    const tracker = new Tracker()
    const [known, unknown] = tracker.update([box(0, 0), box(300, 0)])
    tracker.settle(known!, 'card-a')
    tracker.update([box(0, 0), box(300, 0)])
    expect(tracker.pick(tracker.tracks, 5)).toEqual([unknown!])
    for (let i = 0; i < RECHECK_EVERY; i++) tracker.update([box(0, 0), box(300, 0)])
    expect(tracker.pick(tracker.tracks, 5)).toContain(known!)
  })

  test('an unidentified card slows down after a few failures, except under the pointer', () => {
    const tracker = new Tracker()
    const [track] = tracker.update([box(0, 0)])
    for (let i = 0; i < UNIDENTIFIED_FAST_ATTEMPTS; i++) {
      tracker.settle(track!, null)
      tracker.update([box(0, 0)])
    }
    expect(tracker.pick(tracker.tracks, 5)).toEqual([])
    expect(tracker.pick(tracker.tracks, 5, { x: 50, y: 50 })).toEqual([track!])
  })

  test('the budget is respected', () => {
    const tracker = new Tracker()
    tracker.update([box(0, 0), box(200, 0), box(400, 0), box(600, 0)])
    expect(tracker.pick(tracker.tracks, 2)).toHaveLength(2)
  })
})

describe('Tracker.pickZoom', () => {
  test('zooms only on cards a plain recognition already failed, pointer first, then least recently zoomed', () => {
    const tracker = new Tracker()
    const [a, b, c] = tracker.update([box(0, 0), box(300, 0), box(600, 0)])
    tracker.settle(a!, null)
    tracker.settle(b!, null)
    tracker.settle(c!, 'card-c')
    tracker.update([box(0, 0), box(300, 0), box(600, 0)])
    expect(tracker.pickZoom(5)).toHaveLength(2)
    expect(tracker.pickZoom(1, { x: 350, y: 50 })).toEqual([b!])
    tracker.zoomed(a!)
    tracker.update([box(0, 0), box(300, 0), box(600, 0)])
    expect(tracker.pickZoom(1)).toEqual([b!])
  })
})

describe('Tracker with recheckMs (time-based re-checks)', () => {
  const setup = () => {
    let now = 0
    const tracker = new Tracker({ recheckMs: 5000, now: () => now })
    return { tracker, advance: (ms: number) => void (now += ms) }
  }

  test('a card that stays put is re-checked after 5-10 s, not every few scans', () => {
    const { tracker, advance } = setup()
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'bolt')
    for (let i = 0; i < RECHECK_EVERY * 3; i++) {
      advance(100)
      expect(tracker.pick(tracker.update([box(0, 0)]), 6)).toHaveLength(0)
    }
    advance(10_000)
    expect(tracker.pick(tracker.update([box(0, 0)]), 6)).toEqual([track!])
  })

  test('a card that moved is re-checked at once', () => {
    const { tracker, advance } = setup()
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'bolt')
    advance(100)
    const moved = tracker.update([box(15, 15)])
    expect(moved[0]!.id).toBe(track!.id)
    expect(tracker.pick(moved, 6)).toEqual([track!])
  })

  test('a re-check that reads another card checks again on the next scan', () => {
    const { tracker, advance } = setup()
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'bolt')
    advance(10_000)
    tracker.update([box(0, 0)])
    tracker.settle(track!, 'shock')
    expect(track!.cardId).toBe('bolt')
    advance(100)
    expect(tracker.pick(tracker.update([box(0, 0)]), 6)).toEqual([track!])
    tracker.settle(track!, 'shock')
    expect(track!.cardId).toBe('shock')
  })
})

describe('Tracker card backs', () => {
  test('a back track is never named, however often the recognizer says back', () => {
    const tracker = new Tracker()
    const [track] = tracker.update([box(0, 0)])
    for (let i = 0; i < 5; i++) {
      tracker.settle(track!, null, null, true)
      expect(track!.cardId).toBeNull()
      expect(track!.printId).toBeNull()
      expect(track!.back).toBe(true)
    }
  })

  test('a back answer that also carries a card id still names nothing', () => {
    const tracker = new Tracker()
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'mcduck-manor', 'mcduck-manor', true)
    expect([track!.cardId, track!.back]).toEqual([null, true])
  })

  test('a back is scheduled like a named card and never zoomed', () => {
    const tracker = new Tracker()
    const [back, unknown] = tracker.update([box(0, 0), box(400, 0)])
    tracker.settle(back!, null, null, true)
    tracker.settle(unknown!, null)
    tracker.update([box(0, 0), box(400, 0)])
    // The unnamed card keeps its fast retries; the back waits for its re-check.
    expect(tracker.pick(tracker.tracks, 6)).toEqual([unknown!])
    expect(tracker.pickZoom(4)).toEqual([unknown!])
    // Under the pointer, a back is not "worth another look until named".
    expect(tracker.pick(tracker.tracks, 6, { x: 10, y: 10 })).toEqual([unknown!])
    for (let i = 0; i < RECHECK_EVERY; i++) tracker.update([box(0, 0), box(400, 0)])
    expect(tracker.pick(tracker.tracks, 6)).toContain(back!)
  })

  test('a card turned face up in place is re-checked on the next scan and named after the vote', () => {
    let now = 0
    const tracker = new Tracker({ recheckMs: 5000, now: () => now })
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, null, null, true)
    now = 6000 * 2
    tracker.update([box(0, 0)])
    expect(tracker.pick(tracker.tracks, 1)).toEqual([track!])
    tracker.settle(track!, 'card-a', 'card-a')
    expect([track!.cardId, track!.back]).toEqual([null, true])
    // Due again at once: the vote needs a second read.
    tracker.update([box(0, 0)])
    expect(tracker.pick(tracker.tracks, 1)).toEqual([track!])
    tracker.settle(track!, 'card-a', 'card-a')
    expect([track!.cardId, track!.back]).toEqual(['card-a', false])
  })

  test('forget() clears a back', () => {
    const tracker = new Tracker()
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, null, null, true)
    tracker.forget(track!.id)
    expect(track!.back).toBe(false)
  })
})

describe('Tracker under a confirm rule', () => {
  const rule = { sureTau: 0.6, sureReads: 2, weakReads: 5 }

  test('passes the score and group to the vote, and keeps a run in progress due on every scan', () => {
    const tracker = new Tracker()
    tracker.confirm = rule
    const [track] = tracker.update([box(0, 0)])
    for (let i = 1; i < rule.weakReads; i++) {
      tracker.settle(track!, 'card-a', 'card-a', false, { score: 0.55, group: 3 })
      expect(track!.cardId).toBeNull()
      tracker.update([box(0, 0)])
      // Past UNIDENTIFIED_FAST_ATTEMPTS too: read every scan while the run lasts.
      expect(tracker.pick(tracker.tracks, 5)).toEqual([track!])
    }
    tracker.settle(track!, 'card-a', 'card-a', false, { score: 0.55, group: 3 })
    expect([track!.cardId, track!.printId]).toEqual(['card-a', 'card-a'])
  })

  test('a broken run slows down like any unidentified card', () => {
    const tracker = new Tracker()
    tracker.confirm = rule
    const [track] = tracker.update([box(0, 0)])
    for (let i = 0; i < UNIDENTIFIED_FAST_ATTEMPTS; i++) {
      tracker.settle(track!, 'card-a', 'card-a', false, { score: 0.55 })
      tracker.update([box(0, 0)])
    }
    tracker.settle(track!, null)
    tracker.update([box(0, 0)])
    expect(tracker.pick(tracker.tracks, 5)).toEqual([])
  })

  test('two sure reads name a card; forget() drops a run in progress', () => {
    const tracker = new Tracker()
    tracker.confirm = rule
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'card-a', null, false, { score: 0.8 })
    expect(track!.cardId).toBeNull()
    tracker.forget(track!.id)
    tracker.settle(track!, 'card-a', null, false, { score: 0.8 })
    expect(track!.cardId).toBeNull()
    tracker.settle(track!, 'card-a', null, false, { score: 0.8 })
    expect(track!.cardId).toBe('card-a')
  })
})

describe('Tracker print tally (printChoice)', () => {
  const peers = (a: number, b: number) => [{ printId: 'sm1-24', cardId: 'sm1-24', score: a }, { printId: 'mcd-15', cardId: 'mcd-15', score: b }]
  const read = (a: number, b: number, group = 3300) => ({ score: 0.8, group, peers: peers(a, b) })

  test('off: no track ever has a tally, peers or not', () => {
    const tracker = new Tracker()
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'sm1-24', 'sm1-24', false, read(0.8, 0.9))
    expect(track!.printTally).toBeUndefined()
  })

  test('folds the shown card\'s reads in, before and after its first name', () => {
    const tracker = new Tracker()
    tracker.printChoice = true
    tracker.confirm = { sureTau: 0.6, sureReads: 2, weakReads: 5 }
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'sm1-24', 'sm1-24', false, read(0.8, 0.9))
    expect(track!.cardId).toBeNull() // the confirm run's first read still counts
    tracker.settle(track!, 'sm1-24', 'sm1-24', false, read(0.82, 0.88))
    expect(track!.cardId).toBe('sm1-24')
    expect(track!.printTally!.reads).toBe(2)
    expect(track!.printTally!.prints.get('mcd-15')!.sum).toBeCloseTo(1.78, 6)
    // An unreadable frame and a card back change nothing.
    tracker.settle(track!, null)
    tracker.settle(track!, null, null, true)
    expect(track!.printTally!.reads).toBe(2)
  })

  test('a challenger read is left out; the read the vote switches on starts the tally over', () => {
    const tracker = new Tracker()
    tracker.printChoice = true
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'sm1-24', 'sm1-24', false, read(0.8, 0.9))
    tracker.settle(track!, 'other', 'other', false, read(0.5, 0.5, 4000))
    expect(track!.cardId).toBe('sm1-24')
    expect([track!.printTally!.group, track!.printTally!.reads]).toEqual([3300, 1])
    tracker.settle(track!, 'other', 'other', false, read(0.6, 0.6, 4000))
    expect(track!.cardId).toBe('other')
    expect([track!.printTally!.group, track!.printTally!.reads]).toEqual([4000, 1])
  })

  test('without print ranks each read names its own print: every read of the group still counts', () => {
    const tracker = new Tracker()
    tracker.printChoice = true
    const [track] = tracker.update([box(0, 0)])
    const names = ['sm1-24', 'mcd-15', 'sm1-24', 'mcd-15', 'mcd-15', 'sm1-24']
    for (const name of names) tracker.settle(track!, name, name, false, read(0.84, 0.85))
    expect(track!.printTally!.reads).toBe(names.length)
    expect(track!.printTally!.group).toBe(3300)
  })

  test('forget() and clearPrintTallies() drop the tally', () => {
    const tracker = new Tracker()
    tracker.printChoice = true
    const [track] = tracker.update([box(0, 0)])
    tracker.settle(track!, 'sm1-24', 'sm1-24', false, read(0.8, 0.9))
    tracker.clearPrintTallies()
    expect(track!.printTally).toBeNull()
    tracker.settle(track!, 'sm1-24', 'sm1-24', false, read(0.8, 0.9))
    tracker.forget(track!.id)
    expect(track!.printTally).toBeNull()
  })
})
