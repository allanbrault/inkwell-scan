/**
 * "Which printing is it?": when a scanned card's picture is printed in several
 * sets (a same-picture group of the bank, `artGroups`) and the reads cannot
 * tell those prints apart, the scanner says so instead of naming one of them.
 *
 * Three pure steps, the same on every scan engine (the native ports mirror
 * them, pinned by the shared fixture `print-choice.json`):
 *
 * 1. **Peers, per read** (`artPeersFromScores`, filled by embedding-bank.ts
 *    `matchLook` when asked): every print of the matched row's same-picture
 *    group, one entry per print (the best score over its rows: a print can
 *    have several reference pictures), restricted to the candidate filter,
 *    scored on the look (upright, 180, quarter turn) that won the match.
 *    Ordered by score, best first, then print id.
 * 2. **Tally, per track** (`addPrintRead`): a running sum and count per print
 *    over the reads folded in for the track's current group. A read for
 *    another group starts the tally over. Which reads are folded in is the
 *    tracker's business (scan-engine/tracker.ts).
 * 3. **The rule** (`printChoiceOf`): from the tally, the prints still in
 *    play, and either the one print they come down to (the track is named by
 *    it) or a `PrintChoice` (the track keeps its stable representative name
 *    and says it is not an answer):
 *
 *    (0) No rule in the bank (`printChoice` metadata) and "always ask" off:
 *        inactive, the representative stands (today's behaviour).
 *    (a) The tallied prints the candidate filter allows.
 *    (b) Language narrowing (on unless the scan language is automatic): only
 *        the prints of the best tier of the print preference ranks, where a
 *        print's tier is floor(rank / PRINT_RANK_TIER) and an unranked print
 *        is the worst tier. No ranks: no narrowing.
 *    (c) "Always ask": all of (b), reason 'samePicture'. Otherwise, once the
 *        tally holds at least `minReads` reads, the prints whose mean score is
 *        >= (best mean among (b)) - delta; before that, all of (b). Reason
 *        'nearTie'.
 *    (d) One print left: resolved, no choice; the track is named by it.
 *    (e) Two or more: a PrintChoice, candidates ordered by rank (unranked
 *        last), then mean score (best first), then print id (ordinal).
 *
 * Within one language tier the rank is the set's release order (oldest
 * first), so the candidates come in release order, the order a chooser lists
 * them in.
 *
 * Dependency-free and DOM-free: a worker, the main thread and a test runner
 * import the same definition.
 */

/**
 * Ranks of one language tier span this many values: the print preference
 * ranks are `tier * PRINT_RANK_TIER + set order` (tier 0: printed in the scan
 * language, 1: in the game's base language, 2: another language only).
 */
export const PRINT_RANK_TIER = 1_000_000

/** One print of a same-picture group and its score (cosine). */
export interface PrintCandidate {
  printId: string
  /** The card the print belongs to (the bank's `cardIds`): what a scanner files. */
  cardId: string
  score: number
}

/** Why a track asks which printing it is. */
export type PrintChoiceReason = 'nearTie' | 'samePicture'

/** A track whose reads cannot tell the prints of its picture apart (absent: nothing to choose). */
export interface PrintChoice {
  /** The print the track is named by meanwhile (the print preference's pick): stable, not an answer. */
  representative: string
  /** At least two distinct prints, each scored by its mean over the reads; see the header for the order. */
  candidates: PrintCandidate[]
  /** Reads behind the scores. */
  reads: number
  /** 'nearTie': the bank's calibrated rule kept them; 'samePicture': "always ask", the whole group. */
  reason: PrintChoiceReason
}

/** The bank's near-tie rule (metadata `printChoice`), as read by `embeddingPrintChoice`. */
export interface PrintChoiceRule {
  /** Prints whose mean score is within this of the best mean are a near tie. */
  delta: number
  /** Reads the tally needs before the rule drops any print (absent in the metadata: 1). */
  minReads: number
  /** Provenance, ignored by the rule. */
  source?: string
}

/**
 * The near-tie rule in a bank's metadata, or null. Lenient like `confirm`: a
 * value this reader cannot read is ignored (the game keeps today's naming),
 * never an error. `delta` must be a finite number >= 0; `minReads`, when
 * present, an integer >= 1 (otherwise the whole rule is ignored); a `source`
 * that is not a string is dropped; other keys are ignored.
 */
export function parsePrintChoiceRule(value: unknown): PrintChoiceRule | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { delta, minReads, source } = value as Record<string, unknown>
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta < 0) return null
  if (minReads !== undefined && !(typeof minReads === 'number' && Number.isInteger(minReads) && minReads >= 1)) return null
  return {
    delta,
    minReads: typeof minReads === 'number' ? minReads : 1,
    ...(typeof source === 'string' ? { source } : {}),
  }
}

/** The rows of a bank the peers are read from. */
export interface PeerBank {
  printIds: readonly string[]
  /** Absent: the print ids. */
  cardIds?: readonly string[]
  /** Same-picture group per row. */
  artGroups: ArrayLike<number>
}

const groupRowsCache = new WeakMap<object, Map<number, number[]>>()

/** Every row of each same-picture group, built once per `key` (the bank). */
export function rowsByGroup(key: object, artGroups: ArrayLike<number>): Map<number, number[]> {
  const cached = groupRowsCache.get(key)
  if (cached) return cached
  const rows = new Map<number, number[]>()
  for (let row = 0; row < artGroups.length; row += 1) {
    const group = artGroups[row]!
    const list = rows.get(group)
    if (list) list.push(row)
    else rows.set(group, [row])
  }
  groupRowsCache.set(key, rows)
  return rows
}

/**
 * The prints of `row`'s same-picture group with their scores for one look:
 * `scores[r]` is bank row r's score against the look that won. One entry per
 * print, its best row's score; only the prints `allowed` holds (null: all).
 * Best first, then print id (ordinal). Empty when no row of the group is allowed.
 */
export function artPeersFromScores(
  bank: PeerBank,
  row: number,
  scores: ArrayLike<number>,
  allowed: ReadonlySet<string> | null = null,
  groupRows: readonly number[] = rowsByGroup(bank, bank.artGroups).get(bank.artGroups[row]!) ?? [row],
): PrintCandidate[] {
  const best = new Map<string, PrintCandidate>()
  for (const r of groupRows) {
    const printId = bank.printIds[r]!
    if (allowed && !allowed.has(printId)) continue
    const score = scores[r]!
    const seen = best.get(printId)
    if (!seen || score > seen.score) best.set(printId, { printId, cardId: bank.cardIds?.[r] ?? printId, score })
  }
  return [...best.values()].sort(byScoreThenId)
}

const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byScoreThenId = (a: PrintCandidate, b: PrintCandidate) => b.score - a.score || ordinal(a.printId, b.printId)

/** A track's running per-print scores over its reads of one group. */
export interface PrintTally {
  group: number
  /** Reads folded in since the tally (re)started. */
  reads: number
  prints: Map<string, { cardId: string; sum: number; count: number }>
}

/**
 * Fold one read's peers into `tally` for `group` (the track's current group):
 * a tally of another group (or none) starts over. Returns the tally to keep
 * (the same object, mutated, when the group is unchanged).
 */
export function addPrintRead(tally: PrintTally | null, group: number, peers: readonly PrintCandidate[]): PrintTally {
  const into = tally && tally.group === group ? tally : { group, reads: 0, prints: new Map() }
  into.reads += 1
  for (const peer of peers) {
    const entry = into.prints.get(peer.printId)
    if (entry) {
      entry.sum += peer.score
      entry.count += 1
    } else {
      into.prints.set(peer.printId, { cardId: peer.cardId, sum: peer.score, count: 1 })
    }
  }
  return into
}

export interface PrintChoiceInput {
  /** The track's stable name (the print preference's pick of the group). */
  representative: string
  tally: PrintTally | null
  /** The candidate filter's print ids (null: every print). */
  allowed?: ReadonlySet<string> | null
  /** The print preference ranks for the scan language (null: none). */
  ranks?: ReadonlyMap<string, number> | null
  /** Keep only the best language tier (false: the scan language is automatic). Default true. */
  narrowLanguage?: boolean
  /** The bank's near-tie rule (null: none). */
  rule: PrintChoiceRule | null
  /** The user's "always ask for reprints": every print left after the language narrowing. */
  alwaysAsk?: boolean
}

export interface PrintChoiceOutcome {
  /** Null: nothing to choose. */
  printChoice: PrintChoice | null
  /** The print the track is named by: the one print left, else the representative. */
  printId: string
  /** That print's card, when the tally knows it (null: the representative's own card). */
  cardId: string | null
}

/** Rule (0)-(e) of the header. */
export function printChoiceOf(input: PrintChoiceInput): PrintChoiceOutcome {
  const { representative, tally, allowed = null, ranks = null, narrowLanguage = true, rule, alwaysAsk = false } = input
  const unchanged: PrintChoiceOutcome = { printChoice: null, printId: representative, cardId: null }
  if (!tally || (!rule && !alwaysAsk)) return unchanged

  // (a) the tallied prints the filter allows.
  let kept: PrintCandidate[] = []
  for (const [printId, entry] of tally.prints) {
    if (entry.count <= 0 || (allowed && !allowed.has(printId))) continue
    kept.push({ printId, cardId: entry.cardId, score: entry.sum / entry.count })
  }
  if (kept.length === 0) return unchanged

  // (b) the best language tier.
  const rankOf = (printId: string) => ranks?.get(printId) ?? Number.POSITIVE_INFINITY
  if (narrowLanguage && ranks) {
    const tierOf = (printId: string) => Math.floor(rankOf(printId) / PRINT_RANK_TIER)
    const best = Math.min(...kept.map((candidate) => tierOf(candidate.printId)))
    kept = kept.filter((candidate) => tierOf(candidate.printId) === best)
  }

  // (c) the near tie, or the whole group.
  let reason: PrintChoiceReason = 'samePicture'
  if (!alwaysAsk) {
    reason = 'nearTie'
    if (rule && tally.reads >= rule.minReads) {
      const best = Math.max(...kept.map((candidate) => candidate.score))
      kept = kept.filter((candidate) => candidate.score >= best - rule.delta)
    }
  }

  // (d) one left: resolved.
  if (kept.length === 1) return { printChoice: null, printId: kept[0]!.printId, cardId: kept[0]!.cardId }

  // (e) a choice.
  kept.sort((a, b) => {
    const ra = rankOf(a.printId)
    const rb = rankOf(b.printId)
    if (ra !== rb) return ra < rb ? -1 : 1
    return byScoreThenId(a, b)
  })
  return { printChoice: { representative, candidates: kept, reads: tally.reads, reason }, printId: representative, cardId: null }
}
