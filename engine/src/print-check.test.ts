import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  argmax,
  buildReferenceGroup,
  effectiveUnconfirmedCap,
  embeddingOnlyOutcome,
  evidenceLead,
  modelProbabilities,
  parsePrintCheckRule,
  printCheckEvidence,
  printCheckGate,
  printCheckOutcome,
  printCheckRule,
  printPercentLabels,
  printPercents,
  runPrintCheck,
  unconfirmedReason,
  type PrintCheckOutcome,
  type PrintCheckRule,
  type PrintCheckZone,
  type RGBAImage,
} from './print-check'
import { fitHomography, globalSearch, znccSearch } from './print-check/align'
import { readPng, syntheticCard, SYNTHETIC_H as H, SYNTHETIC_W as W } from './print-check/test-support'
import {
  applyH,
  blur,
  boxmax,
  boxsum,
  cellNcc,
  channels,
  down2,
  gainFit,
  gradmag,
  mask,
  plane,
  warpOne,
  workChannels,
  type Mask,
  type Matrix3,
  type Plane,
  type Point,
} from './print-check/imaging'

/**
 * The precise check against the shared fixtures the native scanners read too
 * (written by the reference implementation, never regenerated from a port).
 * They live with the iOS tests; a checkout without `ios/` (the public export)
 * skips these suites, and the synthetic suite at the end still runs.
 */
const repoRoot = join(import.meta.dir, '..', '..', '..')
const fixtures = join(repoRoot, 'ios', 'ScanKit', 'Tests', 'ScanKitTests', 'Fixtures')
const haveIos = existsSync(join(repoRoot, 'ios'))

type Json = any
const load = (name: string): Json => JSON.parse(readFileSync(join(fixtures, name), 'utf8'))

const toPlane = (rows: number[][]): Plane => plane(rows[0]!.length, rows.length, Float32Array.from(rows.flat()))
const toMask = (rows: number[][]): Mask => ({ width: rows[0]!.length, height: rows.length, data: Uint8Array.from(rows.flat().map((v) => (v ? 1 : 0))) })
const planes3 = (rows: number[][][]): Plane[] => [0, 1, 2].map((c) => plane(rows[0]!.length, rows.length, Float32Array.from(rows.flat().map((p) => p[c]!))))
const points = (v: number[][]): Point[] => v.map(([x, y]) => ({ x: x!, y: y! }))
const matrix = (v: number[][]): Matrix3 => v.flat()

function maxDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  expect(a.length).toBe(b.length)
  let worst = 0
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i]! - b[i]!))
  return worst
}

describe.skipIf(!haveIos)('print-autocheck.json primitives', () => {
  const p = haveIos ? load('print-autocheck.json').primitives : null

  test('channels', () => {
    const rgb: number[][][] = p.channels.rgb
    const h = rgb.length
    const w = rgb[0]!.length
    const data = new Uint8ClampedArray(w * h * 4)
    rgb.flat().forEach((px, i) => data.set([px[0]!, px[1]!, px[2]!, 255], i * 4))
    const got = channels({ width: w, height: h, data })
    const expected = planes3(p.channels.out)
    for (let k = 0; k < 3; k++) expect(maxDiff(got[k]!.data, expected[k]!.data)).toBeLessThanOrEqual(1e-3)
  })

  test('blur, gradmag, down2', () => {
    expect(maxDiff(blur(toPlane(p.blur.x)).data, toPlane(p.blur.out).data)).toBeLessThanOrEqual(1e-3)
    expect(maxDiff(gradmag(toPlane(p.gradmag.x)).data, toPlane(p.gradmag.out).data)).toBeLessThanOrEqual(1e-3)
    const got = down2(toPlane(p.down2.x))
    const expected = toPlane(p.down2.out)
    expect([got.width, got.height]).toEqual([expected.width, expected.height])
    expect(maxDiff(got.data, expected.data)).toBeLessThanOrEqual(1e-3)
  })

  test('boxsum and boxmax (separable = every offset OR)', () => {
    expect(Array.from(boxsum(toMask(p.boxsum.m), p.boxsum.r))).toEqual(p.boxsum.out.flat())
    expect(boxmax(toMask(p.boxmax.m), p.boxmax.r)).toEqual(toMask(p.boxmax.out))
    const w = 37
    const h = 29
    let seed = 7
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
    const big = mask(w, h)
    for (let i = 0; i < big.data.length; i++) big.data[i] = rand() < 0.05 ? 1 : 0
    for (const r of [1, 2, 5, 20]) {
      const brute = mask(w, h)
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          let any = 0
          for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++)
            for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) any |= big.data[yy * w + xx]!
          brute.data[y * w + x] = any
        }
      expect(boxmax(big, r)).toEqual(brute)
    }
  })

  test('warp', () => {
    const shape: number[] = p.warp.shape
    const { plane: out, valid } = warpOne(toPlane(p.warp.img), matrix(p.warp.H), shape[1]!, shape[0]!)
    expect(maxDiff(out.data, toPlane(p.warp.out).data)).toBeLessThanOrEqual(1e-3)
    expect(valid).toEqual(toMask(p.warp.valid))
  })

  test('fitHomography (mapped points)', () => {
    const src = points(p.fitHomography.src)
    const got = fitHomography(src, points(p.fitHomography.dst), p.fitHomography.w)
    const a = applyH(got, src)
    const b = applyH(matrix(p.fitHomography.H), src)
    for (let i = 0; i < a.length; i++) {
      expect(Math.abs(a[i]!.x - b[i]!.x)).toBeLessThanOrEqual(1e-3)
      expect(Math.abs(a[i]!.y - b[i]!.y)).toBeLessThanOrEqual(1e-3)
    }
  })

  test('znccSearch', () => {
    const c = p.znccSearch
    const r = znccSearch(toPlane(c.F), toPlane(c.M), c.cx, c.cy, c.T, c.R)
    expect(r).not.toBeNull()
    expect(Math.abs(r!.dx - c.dx)).toBeLessThanOrEqual(1e-3)
    expect(Math.abs(r!.dy - c.dy)).toBeLessThanOrEqual(1e-3)
    expect(Math.abs(r!.score - c.score)).toBeLessThanOrEqual(1e-3)
  })

  test('gainFit and cellNcc', () => {
    const got = gainFit(planes3(p.gainFit.src), planes3(p.gainFit.dst), mask(6, 6, true))
    const expected = planes3(p.gainFit.out)
    for (let k = 0; k < 3; k++) expect(maxDiff(got[k]!.data, expected[k]!.data)).toBeLessThanOrEqual(1e-3)
    const a = toPlane(p.cellNcc.a).data
    expect(Math.abs(cellNcc(a, toPlane(p.cellNcc.b).data) - p.cellNcc.out)).toBeLessThanOrEqual(1e-3)
    expect(cellNcc(a, new Float32Array(a.length).fill(9))).toBe(p.cellNcc.flat)
  })
})

describe.skipIf(!haveIos)('print-autocheck.json model and end to end', () => {
  const f = haveIos ? load('print-autocheck.json') : null
  const fixtureRule = (): PrintCheckRule =>
    printCheckRule({
      alpha: f.model.weights[0],
      bSet: f.model.weights[1],
      qmin: 0.6,
      gmin: 0.5,
      autoGuard: f.model.autoGuard,
      pStar: f.model.pStar,
      autoLayouts: f.model.autoLayouts,
    })

  test('probabilities (raw, the untempered model) and the auto rule at pStar', () => {
    expect(f.probabilities.length).toBe(8)
    for (const c of f.probabilities) {
      const o = printCheckOutcome(c.scores, c.zSetNumber, { tiles: c.alignTiles, zncc: c.alignZncc, rms: 0, guardScore: c.alignGuard }, c.layout, fixtureRule())
      expect(o.gate).toBe(c.gate === 1)
      expect(maxDiff(o.rawProbabilities, c.p)).toBeLessThanOrEqual(1e-4)
      expect(o.autoIndex).toBe(c.autoIndex)
    }
  })

  const cases: Json[] = haveIos ? f.endToEnd : []
  const zonesOf = (c: Json): PrintCheckZone[] =>
    ['setNumber', 'stamp'].filter((n) => c.zones[n]).map((name) => {
      const [x, y, w, h] = c.zones[name] as number[]
      return { name, x: x!, y: y!, w: w!, h: h! }
    })
  const relClose = (got: number, expected: number, floor = 0) => Math.abs(got - expected) <= Math.max(floor, Math.ceil(expected * 0.02))

  for (const c of cases) {
    test(`end to end: ${c.name}`, () => {
      const e = c.expect
      const dir = join(fixtures, 'print-autocheck-cases', String(c.dir).replace('cases/', ''))
      const refs = c.candidates.map((_: string, i: number) => readPng(join(dir, `ref${i}.png`)))
      const photo = readPng(join(dir, 'photo.png'))
      const group = buildReferenceGroup(refs.map(workChannels))
      e.refAlignTiles.forEach((t: number | null, i: number) => {
        if (t === null) expect(group.refQuality[i]).toBeNull()
        else expect(Math.abs(group.refQuality[i]!.tiles - t)).toBeLessThanOrEqual(2)
      })
      expect(group.refOk).toEqual(e.refOk)
      for (const [key, value] of Object.entries(e.maskPixels as Record<string, number>)) {
        expect(relClose(group.maskPixels[key]!, value)).toBe(true)
      }

      const photoChannels = workChannels(photo)
      const corners4 = points([[0, 0], [440, 0], [440, 614], [0, 614]])
      const global = applyH(globalSearch(group.refs[0]![0]!, photoChannels[0]!), corners4)
      points(e.globalSearchCorners).forEach((b, i) => {
        expect(Math.abs(global[i]!.x - b.x)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(global[i]!.y - b.y)).toBeLessThanOrEqual(0.5)
      })

      const ev = printCheckEvidence(group, photoChannels, zonesOf(c))
      const corners = applyH(ev.homography, [...corners4, { x: 220, y: 307 }])
      points(e.photoToRefCorners).forEach((b, i) => {
        expect(Math.abs(corners[i]!.x - b.x)).toBeLessThanOrEqual(1)
        expect(Math.abs(corners[i]!.y - b.y)).toBeLessThanOrEqual(1)
      })
      expect(Math.abs(ev.quality.tiles - e.alignTiles)).toBeLessThanOrEqual(2)
      expect(Math.abs(ev.quality.zncc - e.alignZncc)).toBeLessThanOrEqual(0.02)
      expect(Math.abs(ev.quality.guardScore - e.alignGuard)).toBeLessThanOrEqual(0.02)
      for (const [key, value] of Object.entries(e.pairPixels as Record<string, number>)) {
        expect(ev.pairPixels[key]).toBeDefined()
        expect(relClose(ev.pairPixels[key]!, value, 40)).toBe(true)
      }
      expect(maxDiff(ev.z, e.z)).toBeLessThanOrEqual(0.02)
      for (const [part, values] of Object.entries(e.zPart as Record<string, number[]>)) {
        expect(maxDiff(ev.zPart[part]!, values)).toBeLessThanOrEqual(0.02)
      }

      const o = printCheckOutcome(c.scores, ev.zPart.setNumber!, ev.quality, c.layout, fixtureRule())
      expect(o.gate).toBe(e.gate === 1)
      expect(maxDiff(o.rawProbabilities, e.p)).toBeLessThanOrEqual(0.02)
      expect(o.autoIndex === null ? null : c.candidates[o.autoIndex]).toBe(e.auto ?? null)

      const setNumber = zonesOf(c).find((z) => z.name === 'setNumber')!
      const ran = runPrintCheck({ references: refs, photo, scores: c.scores, setNumber, layout: c.layout }, fixtureRule(), group)
      expect(maxDiff(ran.rawProbabilities, e.p)).toBeLessThanOrEqual(0.02)
      expect(Math.abs(ran.probabilities.reduce((a, b) => a + b, 0) - 1)).toBeLessThan(1e-9)
      expect([ran.autoIndex, ran.gate]).toEqual([o.autoIndex, o.gate])
    }, 60_000)
  }
})

describe.skipIf(!haveIos)('print-check-meta.json: the bank rule is read leniently', () => {
  test('every case', () => {
    const cases: Json[] = load('print-check-meta.json').cases
    expect(cases.length).toBeGreaterThanOrEqual(30)
    for (const c of cases) {
      const r = parsePrintCheckRule(c.value)
      if (c.expect === null) {
        expect({ name: c.name, rule: r }).toEqual({ name: c.name, rule: null })
        continue
      }
      expect(r).not.toBeNull()
      const got = { alpha: r!.alpha, bSet: r!.bSet, qmin: r!.qmin, gmin: r!.gmin, minTiles: r!.minTiles, autoGuard: r!.autoGuard, pStar: r!.pStar, autoLayouts: r!.autoLayouts, ...(r!.source !== undefined ? { source: r!.source } : {}) }
      expect({ name: c.name, rule: got }).toEqual({ name: c.name, rule: c.expect })
    }
  })
})

/** One outcome against a fixture's expectation (print-check-v23.json's shape). */
function expectOutcome(o: PrintCheckOutcome, e: Json, tol: number, what: string): void {
  expect({ what, gate: o.gate }).toEqual({ what, gate: e.gate })
  expect(maxDiff(o.rawProbabilities, e.raw)).toBeLessThanOrEqual(tol)
  expect(maxDiff(o.probabilities, e.p)).toBeLessThanOrEqual(tol)
  expect({ what, unconfirmed: o.unconfirmed }).toEqual({ what, unconfirmed: e.unconfirmed ?? null })
  if (e.lead !== undefined) expect(Math.abs(o.evidenceLead - e.lead)).toBeLessThanOrEqual(tol)
  expect({ what, auto: o.autoIndex, guess: o.guessIndex }).toEqual({ what, auto: e.autoIndex ?? null, guess: e.guessIndex ?? null })
  expect(Math.abs(o.probabilities.reduce((a, b) => a + b, 0) - 1)).toBeLessThan(1e-9)
}

describe.skipIf(!haveIos)('print-check-v23.json: Auto at pAuto with a clear lead, Likely at pGuess', () => {
  const f = haveIos ? load('print-check-v23.json') : null
  const rule = (): PrintCheckRule => parsePrintCheckRule(f.rule)!
  const variants = (): [string, PrintCheckRule][] => {
    const base = rule()
    return [
      ['v23', base],
      ['v23OldBank', { ...base, autoGuard: 0.9 }],
      ['v23NoPAuto', { ...base, pAuto: base.pStar, autoMargin: 0 }],
      ['v23Cap70', { ...base, unconfirmedCap: 0.7 }],
    ]
  }

  test('the rule carries pAuto, autoMargin and unconfirmedCap', () => {
    const r = rule()
    expect([r.pAuto, r.autoMargin, r.unconfirmedCap, r.pStar, r.pGuess]).toEqual([0.8, 0.5, 0.75, 0.97, 0.6])
    expect(f.defaultCap).toBe(0.75)
    expect(effectiveUnconfirmedCap(r)).toBeLessThan(r.pAuto)
    expect(effectiveUnconfirmedCap(r)).toBeGreaterThan(r.pGuess!)
    expect(effectiveUnconfirmedCap({ ...r, pAuto: 0.7 })).toBeCloseTo(0.6, 12)
  })

  test('unconfirmedCap, pAuto and autoMargin parse leniently and void nothing', () => {
    for (const [key, list, read] of [
      ['unconfirmedCap', 'capParse', (r: PrintCheckRule) => r.unconfirmedCap],
      ['pAuto', 'pAutoParse', (r: PrintCheckRule) => r.pAuto],
      ['autoMargin', 'marginParse', (r: PrintCheckRule) => r.autoMargin],
    ] as const) {
      const cases: Json[] = f[list]
      expect(cases.length).toBeGreaterThanOrEqual(10)
      for (const c of cases) {
        const raw = { ...f.rule }
        delete raw[key]
        if (c.present) raw[key] = c.value
        const r = parsePrintCheckRule(raw)
        expect(r).not.toBeNull()
        expect({ key, name: c.name, value: read(r!) }).toEqual({ key, name: c.name, value: c.expect })
        expect([r!.pStar, r!.pGuess]).toEqual([0.97, 0.6])
      }
    }
  })

  test('outcomes', () => {
    expect(f.outcomes.length).toBeGreaterThanOrEqual(22)
    for (const c of f.outcomes) {
      for (const [key, r] of variants()) {
        const o = printCheckOutcome(c.scores, c.zSetNumber, { tiles: c.alignTiles, zncc: c.alignZncc, rms: 0, guardScore: c.alignGuard }, c.layout, r)
        expectOutcome(o, c[key], 1e-4, `${c.name} ${key}`)
      }
    }
  })

  test('embedding only', () => {
    for (const c of f.embeddingOnly) expectOutcome(embeddingOnlyOutcome(c.scores, c.k, rule()), c.v23, 1e-4, `embedding only ${c.name}`)
  })

  test('the three real photos from their pinned evidence', () => {
    expect(f.real.length).toBe(3)
    for (const c of f.real) {
      const q = { tiles: c.alignTiles, zncc: c.alignZncc, rms: 0, guardScore: c.alignGuard }
      const all = variants()
      for (const [key, r, s] of [
        ['v23', all[0]![1], c.filteredScores],
        ['v23NoScores', all[0]![1], []],
        ['v23OldBank', all[1]![1], c.filteredScores],
        ['v23NoPAuto', all[2]![1], c.filteredScores],
      ] as const) {
        expectOutcome(printCheckOutcome(s as number[], c.zSetNumber, q, c.layout, r), c[key], 1e-4, `${c.name} ${key}`)
      }
      const filed = c.v23.autoIndex ?? c.v23.guessIndex
      expect(filed === null || filed === undefined ? null : c.filtered[filed]).toBe(c.truth)
    }
  })
})

describe.skipIf(!haveIos)('print-check-v22.json: the image pipeline on three real phone photos', () => {
  const f = haveIos ? load('print-check-v22.json') : null
  for (const c of haveIos ? (f.real as Json[]) : []) {
    test(c.name, () => {
      const e = c.expect
      const dir = join(fixtures, String(c.dir).replace('real/', 'print-check-real/'))
      const refs = (c.refIndex as number[]).map((i) => readPng(join(dir, `ref${i}.png`)))
      const photo = readPng(join(dir, 'photo.png'))
      const group = buildReferenceGroup(refs.map(workChannels))
      expect(group.refOk).toEqual(e.refOk)
      const [x, y, w, h] = c.zones.setNumber as number[]
      const zone = { name: 'setNumber', x: x!, y: y!, w: w!, h: h! }
      const ev = printCheckEvidence(group, workChannels(photo), [zone])
      expect(Math.abs(ev.quality.tiles - e.alignTiles)).toBeLessThanOrEqual(2)
      expect(Math.abs(ev.quality.zncc - e.alignZncc)).toBeLessThanOrEqual(0.02)
      expect(Math.abs(ev.quality.guardScore - e.alignGuard)).toBeLessThanOrEqual(0.02)
      const corners = applyH(ev.homography, points([[0, 0], [440, 0], [440, 614], [0, 614], [220, 307]]))
      points(e.photoToRefCorners).forEach((b, i) => {
        expect(Math.abs(corners[i]!.x - b.x)).toBeLessThanOrEqual(1)
        expect(Math.abs(corners[i]!.y - b.y)).toBeLessThanOrEqual(1)
      })
      expect(maxDiff(ev.zPart.setNumber!, e.zSetNumber)).toBeLessThanOrEqual(0.02)
    }, 60_000)
  }
})

/** Fixture-free: the decision's invariants, the display helpers and a synthetic card. Run everywhere. */
describe('print check (self-contained)', () => {
  const rule = printCheckRule({
    alpha: 25.8,
    bSet: 27.2,
    qmin: 0.6,
    gmin: 0.5,
    autoGuard: 0.5,
    pStar: 0.97,
    autoLayouts: ['band', 'left', 'right'],
    tempered: { alpha: 5.8, bSet: 25.2, alphaEmbed: 7.5, guardLow: 0.5, guardHigh: 0.9 },
    pAuto: 0.8,
    autoMargin: 0.5,
  })

  test('the shown top is the decision: Auto iff >= pAuto, Likely iff in [pGuess, pAuto), the cap never reorders', () => {
    let seed = 11
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!
    for (let n = 0; n < 3000; n++) {
      const r: PrintCheckRule = {
        ...rule,
        pAuto: pick([0.8, 0.97, 0.9, 0.7, 0.99, 0.55, 0.6]),
        autoMargin: pick([0.5, 0, 0.9]),
        autoGuard: pick([0.5, 0.9]),
        unconfirmedCap: pick([0.75, 0.6, 0.95]),
        tempered: rand() < 0.5 ? null : rule.tempered,
      }
      const k = 2 + Math.floor(rand() * 4)
      const s = Array.from({ length: k }, rand)
      const z = Array.from({ length: k }, () => rand() - 0.5)
      const q = { tiles: Math.floor(rand() * 31), zncc: 0.3 + 0.7 * rand(), rms: 0, guardScore: 0.3 + 0.7 * rand() }
      const layout = pick(['left', 'band', 'right', 'none'])
      for (const o of [printCheckOutcome(s, z, q, layout, r), embeddingOnlyOutcome(s, k, r)]) {
        const top = Math.max(...o.probabilities)
        expect(top >= r.pAuto).toBe(o.autoIndex !== null)
        expect(top >= r.pGuess! && top < r.pAuto).toBe(o.guessIndex !== null)
        expect(argmax(o.probabilities)).toBe(argmax(o.rawProbabilities))
        expect(Math.abs(o.probabilities.reduce((a, b) => a + b, 0) - 1)).toBeLessThan(1e-9)
        if (o.unconfirmed !== null) expect(o.autoIndex).toBeNull()
      }
      // Auto needs every clause: the set number naming the top with a clear lead, a layout and guard the rule files on.
      const o = printCheckOutcome(s, z, q, layout, r)
      if (o.autoIndex !== null) {
        expect(printCheckGate(q, r)).toBe(true)
        expect(argmax(z)).toBe(o.autoIndex)
        expect(evidenceLead(z, q.guardScore, r)).toBeGreaterThanOrEqual(r.autoMargin)
        expect(unconfirmedReason(modelProbabilities(s, z, q, r), z, true, layout, q.guardScore, r)).toBeNull()
      }
    }
    const o = embeddingOnlyOutcome([1, 0, 0], 3, rule)
    expect([o.autoIndex, o.unconfirmed]).toEqual([null, 'embedding'])
    expect(o.probabilities[0]).toBeCloseTo(0.75, 9)
    expect(o.probabilities[1]).toBeCloseTo(o.probabilities[2]!, 12)
  })

  test('percent labels add up to 100', () => {
    expect(printPercents([0.75, 0.2, 0.05])).toEqual([75, 20, 5])
    expect(printPercents([1 / 3, 1 / 3, 1 / 3])).toEqual([34, 33, 33])
    expect(printPercentLabels([0.996, 0.004])).toEqual(['>99%', '<1%'])
    expect(printPercentLabels([1, 0])).toEqual(['100%', '0%'])
    for (let n = 0; n < 200; n++) {
      const p = Array.from({ length: 2 + (n % 5) }, (_, i) => ((n * 7 + i * 13) % 17) + 0.5)
      expect(printPercents(p).reduce((a, b) => a + b, 0)).toBe(100)
    }
  })

  test('parsePrintCheckRule: malformed voids the rule, never throws', () => {
    expect(parsePrintCheckRule(null)).toBeNull()
    expect(parsePrintCheckRule({ alpha: 1 })).toBeNull()
    const ok = { alpha: 1, bSet: 2, qmin: 0.6, gmin: 0.5, autoGuard: 0.5, pStar: 0.9 }
    expect(parsePrintCheckRule(ok)?.autoLayouts).toEqual([])
    expect(parsePrintCheckRule({ ...ok, scorer: 'other' })).toBeNull()
    expect(parsePrintCheckRule({ ...ok, alpha: true })).toBeNull()
    expect(parsePrintCheckRule({ ...ok, pGuess: 'x' })?.pGuess).toBeNull()
    expect(parsePrintCheckRule({ ...ok, pAuto: 0.8 })?.pAuto).toBe(0.8)
    expect(parsePrintCheckRule({ ...ok, pAuto: 0.4 })?.pAuto).toBe(0.9)
  })

  /**
   * A synthetic card in two printings that differ only in the set-number
   * corner; the "photo" is printing 1, slightly rotated and scaled. The check
   * must name printing 1 from the set number, against scores that lean the
   * other way.
   */
  test('a synthetic card: the set number decides', () => {
    const card = syntheticCard
    const refs = [card(0), card(1)]
    const t = (1.5 * Math.PI) / 180
    const s = 1.02
    const cx = W / 2
    const cy = H / 2
    // out(x) = in(H x): a small rotation and scale about the centre.
    const hm: Matrix3 = [s * Math.cos(t), -s * Math.sin(t), cx - s * (Math.cos(t) * cx - Math.sin(t) * cy), s * Math.sin(t), s * Math.cos(t), cy - s * (Math.sin(t) * cx + Math.cos(t) * cy), 0, 0, 1]
    // The photo: printing 1's RGB resampled through that warp.
    const photoData = new Uint8ClampedArray(W * H * 4)
    const rgb = [0, 1, 2].map((k) => warpOne(plane(W, H, Float32Array.from({ length: W * H }, (_, i) => refs[1]!.data[i * 4 + k]!)), hm, W, H).plane)
    for (let i = 0; i < W * H; i++) photoData.set([rgb[0]!.data[i]!, rgb[1]!.data[i]!, rgb[2]!.data[i]!, 255], i * 4)
    const photo: RGBAImage = { width: W, height: H, data: photoData }
    const o = runPrintCheck({ references: refs, photo, scores: [0.62, 0.6], setNumber: { x: 0, y: 0.9, w: 0.5, h: 0.09 }, layout: 'left' }, rule)
    expect(o.gate).toBe(true)
    expect(o.zSet[1]!).toBeGreaterThan(o.zSet[0]!)
    expect(argmax(o.probabilities)).toBe(1)
    expect(o.autoIndex).toBe(1)
    // No photo or a missing reference: the scores alone, never Auto.
    const none = runPrintCheck({ references: [refs[0]!, null], photo, scores: [0.62, 0.6], setNumber: { x: 0, y: 0.9, w: 0.5, h: 0.09 }, layout: 'left' }, rule)
    expect([none.autoIndex, none.unconfirmed, argmax(none.probabilities)]).toEqual([null, 'embedding', 0])
  }, 60_000)

  /**
   * The worker's OpenCV steps with the real OpenCV.js (print-check/opencv-check.ts).
   * In a child process: importing OpenCV.js ends a `bun test` process silently,
   * which would pass every suite that had not run yet.
   */
  test('OpenCV: rectified upright from a detection, and app-sized inputs', () => {
    const run = Bun.spawnSync(['bun', join(import.meta.dir, 'print-check', 'opencv-check.ts')], { stdout: 'pipe', stderr: 'pipe' })
    const out = run.stdout.toString()
    expect({ exitCode: run.exitCode, out, err: run.stderr.toString() }).toMatchObject({ exitCode: 0 })
    expect(out).toContain('ok synthetic upright')
    expect(out).toContain('ok synthetic upside down')
    if (haveIos) expect(out).toContain('ok app-sized bw10-85')
  }, 120_000)
})
