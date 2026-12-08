/**
 * The precise check's probability model and its bank rule (`printCheck` in the
 * embedding bank's metadata). Pure numbers: the image side (work frame,
 * alignment, difference masks, cell ZNCC) is in the other print-check files.
 *
 *   printCheck: {scorer: "ncc-luma", zone: "setNumber", alpha, bSet, qmin, gmin, minTiles?,
 *                autoGuard, pStar, autoLayouts?: ["left" | "right" | "band"], source?,
 *                tempered?, pGuess?, unconfirmedCap?, pAuto?, autoMargin?}
 *
 * The decision for one card (candidate order throughout):
 *
 *   gate        = tiles >= minTiles && zncc >= qmin && guard >= gmin
 *   p           = softmax(alpha_t (s_i - max s) + bSet_t ramp(guard) zSet_i)   with set-number evidence
 *                 softmax(alphaEmbed (s_i - max s))                              without (tempered rule)
 *   lead        = the set-number zone alone: softmax(bSet_t ramp(guard) zSet), top share - second share
 *   unconfirmed = the first failing clause: layout | embedding | disagree | guard | lead
 *   shown       = unconfirmed ? p with its top capped at the rule's cap : p
 *   auto        = top of shown when it reaches pAuto ("Auto": the scanner files it)
 *   guess       = top of shown when it is in [pGuess, pAuto) ("Likely")
 *
 * The recognizer alone never files a printing "Auto": without set-number
 * evidence the top is unconfirmed, so it is shown at most at the cap.
 */
import type { PrintCheckQuality } from './align'

export type PrintCheckLayout = 'left' | 'right' | 'band'

/**
 * The tempered model (fitted on independent pictures): the set-number evidence
 * counts in proportion to the alignment guard, and a card without set-number
 * evidence gets the recognizer's scores at their own, much lower, temperature.
 */
export interface PrintCheckTempered {
  /** Weight of the embedding score gap when there is set-number evidence. */
  alpha: number
  /** Weight of the set-number evidence at full guard. */
  bSet: number
  /** Weight of the embedding score gap without set-number evidence. */
  alphaEmbed: number
  /** The guard at which the evidence starts to count, and where it counts fully. */
  guardLow: number
  guardHigh: number
}

/** The bank's `printCheck` rule, read leniently (`parsePrintCheckRule`). */
export interface PrintCheckRule {
  /** Weight of the embedding score gap, `s_i - max s`. */
  alpha: number
  /** Weight of the set-number evidence (applied only when the alignment gate passes). */
  bSet: number
  /** Alignment gate: median tile ZNCC at least this. */
  qmin: number
  /** Alignment gate: whole-card guard ZNCC at least this. */
  gmin: number
  /** Alignment gate: at least this many tiles survived (default 8). */
  minTiles: number
  /** Auto rule: the guard at least this. */
  autoGuard: number
  /** The bank's original filing threshold (pAuto falls back to it). */
  pStar: number
  /** Auto rule: the set-number layouts it may file on; empty: never "Auto". */
  autoLayouts: string[]
  /** Provenance, ignored by the rule. */
  source?: string
  /** null: the untempered model. */
  tempered: PrintCheckTempered | null
  /** The best guess's threshold ("Likely"); null: no best guess. */
  pGuess: number | null
  /** The most an unconfirmed top may be shown at (see effectiveUnconfirmedCap). */
  unconfirmedCap: number
  /** The shown top at which a confirmed printing is filed "Auto". */
  pAuto: number
  /** The lead the set-number zone alone must give the top over the second printing. */
  autoMargin: number
}

export const PRINT_CHECK_SCORER = 'ncc-luma'
export const PRINT_CHECK_ZONE = 'setNumber'
export const DEFAULT_P_GUESS = 0.6
export const DEFAULT_UNCONFIRMED_CAP = 0.75

/** Why the auto rule does not confirm the model's top: the first clause that fails. */
export type PrintCheckUnconfirmed = 'layout' | 'embedding' | 'disagree' | 'guard' | 'lead'

/** The decision for one card. */
export interface PrintCheckOutcome {
  /** What a chooser shows, candidate order, summing to 1: the decision value. */
  probabilities: number[]
  /** The candidate the scanner files by itself ("Auto"), or null: the user chooses. */
  autoIndex: number | null
  /** The best guess ("Likely"): the shown top when it is not "Auto" and reaches pGuess. Never set with autoIndex. */
  guessIndex: number | null
  /** The alignment gate passed (the set-number evidence counted). */
  gate: boolean
  /** The set-number evidence per candidate. */
  zSet: number[]
  quality: PrintCheckQuality
  /** The model's probabilities before the cap. */
  rawProbabilities: number[]
  /** Why the top is not confirmed (null: it is). */
  unconfirmed: PrintCheckUnconfirmed | null
  /** The set-number zone's own lead of its top over the second printing (0 without set-number evidence). */
  evidenceLead: number
}

/** A JSON number (a boolean is never one), finite. */
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function validCap(value: unknown): number | null {
  const n = num(value)
  return n !== null && n > 0.5 && n < 1 ? n : null
}

/** `tempered`, lenient: alpha, alphaEmbed finite > 0, bSet finite, guardLow < guardHigh finite; else null. */
export function parsePrintCheckTempered(value: unknown): PrintCheckTempered | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const alpha = num(v.alpha)
  const bSet = num(v.bSet)
  const alphaEmbed = num(v.alphaEmbed)
  const guardLow = num(v.guardLow)
  const guardHigh = num(v.guardHigh)
  if (alpha === null || alpha <= 0 || bSet === null || alphaEmbed === null || alphaEmbed <= 0) return null
  if (guardLow === null || guardHigh === null || !(guardHigh > guardLow)) return null
  return { alpha, bSet, alphaEmbed, guardLow, guardHigh }
}

/** Fills the optional keys of a rule built in code. */
export function printCheckRule(
  base: Pick<PrintCheckRule, 'alpha' | 'bSet' | 'qmin' | 'gmin' | 'autoGuard' | 'pStar' | 'autoLayouts'> & Partial<PrintCheckRule>,
): PrintCheckRule {
  const pAuto = num(base.pAuto)
  const margin = num(base.autoMargin)
  return {
    minTiles: 8,
    tempered: null,
    pGuess: DEFAULT_P_GUESS,
    ...base,
    unconfirmedCap: validCap(base.unconfirmedCap) ?? DEFAULT_UNCONFIRMED_CAP,
    pAuto: pAuto !== null && pAuto > 0.5 && pAuto <= 1 ? pAuto : base.pStar,
    autoMargin: margin !== null && margin >= 0 && margin < 1 ? margin : 0,
  }
}

/**
 * The bank's `printCheck` value, or null when it is not a rule this reader runs
 * (the check is then off for that game). Never an error: the bank always loads.
 *
 * - not an object: null.
 * - `scorer`: absent or exactly "ncc-luma"; another value voids the rule. `zone`: absent or exactly "setNumber", same.
 * - `alpha` (> 0), `bSet`, `qmin`, `gmin`, `autoGuard`: finite numbers; `pStar` a finite number in (0, 1]. Else null.
 * - `minTiles`: absent 8, otherwise an integer >= 1 (8.0 counts), or null.
 * - `autoLayouts`: absent [] (never auto), otherwise an array of "left" / "right" / "band", or null.
 * - `source`: kept when a string.
 * - `tempered`: parsePrintCheckTempered; malformed is null and voids nothing else.
 * - `pGuess`: absent 0.6; a finite number in (0, 1]; anything else null (no best guess).
 * - `unconfirmedCap`: a finite number in (0.5, 1); anything else 0.75.
 * - `pAuto`: a finite number in (0.5, 1]; anything else `pStar`.
 * - `autoMargin`: a finite number in [0, 1); anything else 0. Other keys are ignored.
 */
export function parsePrintCheckRule(value: unknown): PrintCheckRule | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if ('scorer' in v && v.scorer !== PRINT_CHECK_SCORER) return null
  if ('zone' in v && v.zone !== PRINT_CHECK_ZONE) return null
  const alpha = num(v.alpha)
  const bSet = num(v.bSet)
  const qmin = num(v.qmin)
  const gmin = num(v.gmin)
  const autoGuard = num(v.autoGuard)
  const pStar = num(v.pStar)
  if (alpha === null || alpha <= 0 || bSet === null || qmin === null || gmin === null || autoGuard === null) return null
  if (pStar === null || pStar <= 0 || pStar > 1) return null
  let minTiles = 8
  if ('minTiles' in v) {
    const n = num(v.minTiles)
    if (n === null || n < 1 || n !== Math.round(n) || n > 10_000) return null
    minTiles = n
  }
  const autoLayouts: string[] = []
  if ('autoLayouts' in v) {
    if (!Array.isArray(v.autoLayouts)) return null
    for (const entry of v.autoLayouts) {
      if (entry !== 'left' && entry !== 'right' && entry !== 'band') return null
      autoLayouts.push(entry)
    }
  }
  let pGuess: number | null = DEFAULT_P_GUESS
  if ('pGuess' in v) {
    const n = num(v.pGuess)
    pGuess = n !== null && n > 0 && n <= 1 ? n : null
  }
  return printCheckRule({
    alpha,
    bSet,
    qmin,
    gmin,
    minTiles,
    autoGuard,
    pStar,
    autoLayouts,
    ...(typeof v.source === 'string' ? { source: v.source } : {}),
    tempered: parsePrintCheckTempered(v.tempered),
    pGuess,
    unconfirmedCap: validCap(v.unconfirmedCap) ?? DEFAULT_UNCONFIRMED_CAP,
    pAuto: num(v.pAuto) ?? undefined,
    autoMargin: num(v.autoMargin) ?? 0,
  })
}

/** The cap applied: `unconfirmedCap`, or `(0.5 + pAuto) / 2` when pAuto is not above it (always under pAuto, over a half). */
export function effectiveUnconfirmedCap(rule: PrintCheckRule): number {
  return rule.unconfirmedCap < rule.pAuto ? rule.unconfirmedCap : (0.5 + rule.pAuto) / 2
}

/** How much the set-number evidence counts at `guard`: 0 at or under guardLow, 1 at or over guardHigh, linear between. */
export function temperedRamp(t: PrintCheckTempered, guard: number): number {
  return Math.min(Math.max((guard - t.guardLow) / (t.guardHigh - t.guardLow), 0), 1)
}

/** The alignment gate: tiles >= minTiles, tile ZNCC >= qmin, guard >= gmin. */
export function printCheckGate(q: PrintCheckQuality, rule: PrintCheckRule): boolean {
  return q.tiles >= rule.minTiles && q.zncc >= rule.qmin && q.guardScore >= rule.gmin
}

function softmax(u: number[]): number[] {
  const um = Math.max(...u)
  const e = u.map((v) => Math.exp(v - um))
  const sum = e.reduce((a, b) => a + b, 0)
  return e.map((v) => v / sum)
}

/** The first index of the largest value (numpy argmax), null when empty. */
export function argmax(values: number[]): number | null {
  if (values.length === 0) return null
  let best = 0
  for (let i = 1; i < values.length; i++) if (values[i]! > values[best]!) best = i
  return best
}

function hasEvidence(z: number[]): boolean {
  return z.reduce((m, v) => Math.max(m, Math.abs(v)), 0) > 1e-9
}

/** The untempered model (a rule without `tempered`): softmax(alpha (s_i - max s) + gate bSet zSet_i). Scores or zSet of another count count as all 0. */
export function untemperedProbabilities(scores: number[], zSet: number[], gate: boolean, rule: PrintCheckRule): number[] {
  const k = Math.max(scores.length, zSet.length)
  if (k === 0) return []
  const s = scores.length === k ? scores : new Array<number>(k).fill(0)
  const z = zSet.length === k ? zSet : new Array<number>(k).fill(0)
  const top = Math.max(...s)
  return softmax(s.map((v, i) => rule.alpha * (v - top) + (gate ? rule.bSet * z[i]! : 0)))
}

/** The model's probabilities (tempered when the rule has it, else the untempered model). */
export function modelProbabilities(scores: number[], zSet: number[], quality: PrintCheckQuality, rule: PrintCheckRule): number[] {
  const g = printCheckGate(quality, rule)
  const t = rule.tempered
  if (!t) return untemperedProbabilities(scores, zSet, g, rule)
  const k = Math.max(scores.length, zSet.length)
  if (k === 0) return []
  const s = scores.length === k ? scores : new Array<number>(k).fill(0)
  const z = zSet.length === k ? zSet : new Array<number>(k).fill(0)
  const evidence = g && hasEvidence(z)
  const top = Math.max(...s)
  const r = temperedRamp(t, quality.guardScore)
  return softmax(s.map((v, i) => (evidence ? t.alpha * (v - top) + t.bSet * r * z[i]! : t.alphaEmbed * (v - top))))
}

/** The set-number zone alone, as shares: its top's share minus the second's (0..1). One candidate or none: 1. */
export function evidenceLead(zSet: number[], guardScore: number, rule: PrintCheckRule): number {
  if (zSet.length < 2) return 1
  const w = rule.tempered ? rule.tempered.bSet * temperedRamp(rule.tempered, guardScore) : rule.bSet
  const shares = softmax(zSet.map((v) => w * v)).sort((a, b) => b - a)
  return shares[0]! - shares[1]!
}

/** The first clause of the auto rule that does not confirm the model's top `p`, null when every one does. */
export function unconfirmedReason(
  p: number[],
  zSet: number[],
  gate: boolean,
  layout: string,
  guardScore: number,
  rule: PrintCheckRule,
): PrintCheckUnconfirmed | null {
  const j = argmax(p)
  if (j === null) return 'embedding'
  if (!rule.autoLayouts.includes(layout)) return 'layout'
  if (!gate || zSet.length !== p.length || !hasEvidence(zSet)) return 'embedding'
  if (argmax(zSet) !== j) return 'disagree'
  if (guardScore < rule.autoGuard) return 'guard'
  if (evidenceLead(zSet, guardScore, rule) < rule.autoMargin) return 'lead'
  return null
}

/** `p` with its top lowered to `cap` when above it, every other candidate keeping its share of the rest. */
export function capTop(p: number[], cap: number): number[] {
  const j = argmax(p)
  if (p.length < 2 || j === null || !(p[j]! > cap)) return p
  let rest = 0
  for (let i = 0; i < p.length; i++) if (i !== j) rest += p[i]!
  return p.map((v, i) => (i === j ? cap : rest > 1e-12 ? (v * (1 - cap)) / rest : (1 - cap) / (p.length - 1)))
}

function decide(
  p: number[],
  why: PrintCheckUnconfirmed | null,
  gate: boolean,
  zSet: number[],
  quality: PrintCheckQuality,
  rule: PrintCheckRule,
): PrintCheckOutcome {
  const shown = why === null ? p : capTop(p, effectiveUnconfirmedCap(rule))
  const j = argmax(shown)
  const autoIndex = j !== null && shown[j]! >= rule.pAuto ? j : null
  const guessIndex =
    autoIndex === null && shown.length >= 2 && rule.pGuess !== null && j !== null && shown[j]! >= rule.pGuess ? j : null
  return { probabilities: shown, autoIndex, guessIndex, gate, zSet, quality, rawProbabilities: p, unconfirmed: why, evidenceLead: 0 }
}

/**
 * The decision from the photo's evidence (the set-number part and the
 * alignment): the model's probabilities, a top the auto rule does not confirm
 * lowered to the rule's cap, "Auto" exactly when the shown top reaches pAuto,
 * "Likely" when it is in [pGuess, pAuto).
 */
export function printCheckOutcome(
  scores: number[],
  zSet: number[],
  quality: PrintCheckQuality,
  layout: string,
  rule: PrintCheckRule,
): PrintCheckOutcome {
  const g = printCheckGate(quality, rule)
  const p = modelProbabilities(scores, zSet, quality, rule)
  const why = unconfirmedReason(p, zSet, g, layout, quality.guardScore, rule)
  const o = decide(p, why, g, zSet, quality, rule)
  const evidence = g && zSet.length === p.length && hasEvidence(zSet)
  o.evidenceLead = evidence ? evidenceLead(zSet, quality.guardScore, rule) : 0
  return o
}

/** Embedding only (no photo evidence: a reference missing, the photo unreadable): never "Auto", shown at most at the cap. */
export function embeddingOnlyOutcome(scores: number[], count: number, rule: PrintCheckRule): PrintCheckOutcome {
  const s = scores.length === count ? scores : new Array<number>(count).fill(0)
  const none: PrintCheckQuality = { tiles: 0, zncc: 0, rms: 0, guardScore: -1 }
  const p = modelProbabilities(s, [], none, rule)
  return decide(p, 'embedding', false, new Array<number>(count).fill(0), none, rule)
}

// Display helpers (what a chooser shows)

/** Integer percentages that add up to 100 (largest remainder; ties to the earlier printing). */
export function printPercents(probabilities: number[]): number[] {
  const total = probabilities.reduce((a, b) => a + b, 0)
  if (!(total > 0) || !probabilities.every((p) => Number.isFinite(p) && p >= 0)) return probabilities.map(() => 0)
  const exact = probabilities.map((p) => (p / total) * 100)
  const out = exact.map((v) => Math.floor(v))
  const short = 100 - out.reduce((a, b) => a + b, 0)
  const order = exact
    .map((_, i) => i)
    .sort((a, b) => {
      const ra = exact[a]! - out[a]!
      const rb = exact[b]! - out[b]!
      return ra !== rb ? rb - ra : a - b
    })
  for (const i of order.slice(0, Math.max(0, short))) out[i]! += 1
  return out
}

/** "62%"-style labels: "<1%" for a printing that is possible but rounds to 0, ">99%" for one that rounds to 100 without being certain. */
export function printPercentLabels(probabilities: number[]): string[] {
  return printPercents(probabilities).map((percent, i) => {
    const p = probabilities[i]!
    if (percent === 0 && p > 0) return '<1%'
    if (percent === 100 && p < 1) return '>99%'
    return `${percent}%`
  })
}
