/**
 * "Which printing is it?", the precise check. When a scanned card's picture is
 * printed in several sets (print-choice.ts names the candidates), the photo of
 * that card is compared with each candidate printing's catalog picture where
 * they differ (the set symbol and number, a sub-section of the card) and that
 * evidence, plus the recognizer's scores, becomes a probability per printing.
 * Confident enough ("Auto"), the scanner files the printing itself; less sure
 * but over the bank's `pGuess`, it is the likely printing; otherwise the user
 * chooses, the rows ranked by those percentages.
 *
 *   1. Reference group (buildReferenceGroup): every candidate's catalog picture
 *      aligned into reference 0's frame (similarity search, then pyramid tile
 *      ZNCC with a robust homography), and per pair of printings the mask of
 *      where they differ (gain-fitted colour + gradient differences, cleaned,
 *      dense texture removed). Built once per candidate set.
 *   2. Evidence (printCheckEvidence): the photo aligned to reference 0 with the
 *      difference masks excluded, then per masked 24 px cell the best ZNCC of
 *      the photo against each candidate; the cells inside the set-number zone
 *      give `zSet`.
 *   3. Outcome (print-check/model.ts): the bank's `printCheck` rule turns
 *      scores + zSet + the alignment quality into the shown probabilities and
 *      the decision (Auto / Likely / choose).
 *
 * Everything works in a 440x614 work frame. The images handed in must be
 * UPRIGHT cards (a photo upside down aligns nowhere and gives embedding-only
 * percentages) already brought to the work frame with OpenCV's resize, INTER_AREA
 * when both sides shrink and INTER_LINEAR otherwise (`workResize` says which;
 * the embedding worker's `print_check` message does it for you).
 *
 * The same algorithm runs in the native scanners, pinned by the same shared
 * fixtures (print-check.test.ts). CPU-bound (a few hundred ms for two or three
 * candidates, most of it building the reference group): run it in a worker,
 * never on the main thread.
 */
import type { CardZoneRect } from './card-zones'
import { buildReferenceGroup, printCheckEvidence, type PrintCheckZone, type ReferenceGroup } from './print-check/group'
import { workChannels, type RGBAImage } from './print-check/imaging'
import { embeddingOnlyOutcome, printCheckOutcome, type PrintCheckOutcome, type PrintCheckRule } from './print-check/model'

export { PRINT_CHECK_CONSTANTS, type PrintCheckQuality } from './print-check/align'
export { buildReferenceGroup, printCheckEvidence, type PrintCheckEvidence, type PrintCheckZone, type ReferenceGroup } from './print-check/group'
export { WORK_HEIGHT as PRINT_CHECK_WORK_HEIGHT, WORK_WIDTH as PRINT_CHECK_WORK_WIDTH, workResize, type RGBAImage } from './print-check/imaging'
export {
  DEFAULT_P_GUESS,
  DEFAULT_UNCONFIRMED_CAP,
  argmax,
  capTop,
  effectiveUnconfirmedCap,
  embeddingOnlyOutcome,
  evidenceLead,
  modelProbabilities,
  parsePrintCheckRule,
  printCheckGate,
  printCheckOutcome,
  printCheckRule,
  printPercentLabels,
  printPercents,
  unconfirmedReason,
  type PrintCheckLayout,
  type PrintCheckOutcome,
  type PrintCheckRule,
  type PrintCheckTempered,
  type PrintCheckUnconfirmed,
} from './print-check/model'

/** One card for the precise check (`print_check`). Images are RGBA of any size; the worker brings them to the work frame. */
export interface PrintCheckRequest {
  /** The photo of the scanned card, already rectified (the card only), upright after `quarterTurns`. */
  photo?: RGBAImage | null;
  /**
   * Instead of `photo`: the detection that named the card, as the scanner cut
   * it (useScanEngine's `getRecognitionProposal(cardId).snapshot`): the worker
   * warps its four corners to the upright card itself. Needs `quad`.
   */
  detection?: { imageData: RGBAImage; quad?: { x: number; y: number }[] | null } | null;
  /** Quarter turns counter-clockwise that make the card upright: the look that named it (the proposal's / recognition's `quarterTurns`). */
  quarterTurns?: number;
  /** Each candidate's catalog picture, upright, candidate order; null when it could not be had (embedding only). */
  references: (RGBAImage | null)[];
  /** The candidates' print ids, same order: the key a built reference group is reused under. */
  candidates?: string[];
  /** The recognizer's mean score per candidate (PrintCandidate.score); [] when unknown. */
  scores: number[];
  /** card-zones.ts setNumberZone / setNumberLayout for these candidates. */
  setNumber: CardZoneRect;
  layout: string;
  /** A rule to use instead of the loaded bank's `printCheck` (its raw metadata shape). */
  rule?: unknown;
}

/** One card to check. Every image is an upright card at 440x614 (see the header). */
export interface PrintCheckInput {
  /** Each candidate's catalog picture, candidate order; null when it could not be had (the check is then embedding only). */
  references: (RGBAImage | null)[]
  /** The photo of the scanned card; null when there is none (embedding only). */
  photo: RGBAImage | null
  /** The recognizer's mean score per candidate (PrintCandidate.score), same order; [] when unknown. */
  scores: number[]
  /** The set-number zone for these candidates (card-zones.ts `setNumberZone`). */
  setNumber: CardZoneRect
  /** Its layout (card-zones.ts `setNumberLayout`). */
  layout: string
}

/** The set-number zone as the evidence names it. */
export function setNumberCheckZone(rect: CardZoneRect): PrintCheckZone {
  return { name: 'setNumber', x: rect.x, y: rect.y, w: rect.w, h: rect.h }
}

/**
 * The whole check for one card. One candidate: probability 1, never "Auto".
 * A missing reference or photo: the recognizer's scores alone (never "Auto").
 * `group`: a group already built for these references (one candidate set
 * checked against several photos); it is built here otherwise.
 */
export function runPrintCheck(input: PrintCheckInput, rule: PrintCheckRule, group?: ReferenceGroup): PrintCheckOutcome {
  const k = input.references.length
  if (k < 2) {
    return {
      probabilities: k === 0 ? [] : [1],
      autoIndex: null,
      guessIndex: null,
      gate: false,
      zSet: new Array<number>(k).fill(0),
      quality: { tiles: 0, zncc: 0, rms: 0, guardScore: -1 },
      rawProbabilities: k === 0 ? [] : [1],
      unconfirmed: 'embedding',
      evidenceLead: 0,
    }
  }
  const references = input.references
  if (!input.photo || references.some((r) => r === null)) return embeddingOnlyOutcome(input.scores, k, rule)
  const g = group ?? buildReferenceGroup((references as RGBAImage[]).map(workChannels))
  const zone = setNumberCheckZone(input.setNumber)
  const ev = printCheckEvidence(g, workChannels(input.photo), [zone])
  return printCheckOutcome(input.scores, ev.zPart[zone.name] ?? [], ev.quality, input.layout, rule)
}
