/**
 * One tracked card's identity, from a stream of single-frame answers.
 *
 * One frame is not to be trusted either way: a video frame is compressed,
 * a hand can cross the card, and recognition abstains far more often than it
 * errs. Measured on real 1080p video frames (cards ~110x150 px), a single
 * frame recognized about half the cards it detected and never named a wrong
 * one, so:
 *
 * - the first recognition names the card at once (abstaining is the common
 *   failure, a wrong answer the rare one);
 * - a different card replaces it only after SWITCH_AFTER answers in a row;
 * - frames that find the card but cannot read it keep the name;
 * - HIDE_AFTER frames with no card at all forget it (the tracker drops a
 *   track it stops seeing well before that matters).
 *
 * The answer also names the PRINT: the recognizer's row, one per artwork
 * (MTG and Flesh and Blood print one card with many arts; every other game
 * is one print per card, print id == card id). The print is voted inside the
 * card: the card decides the identity, so an answer naming another print of
 * the shown card never counts against it (two reprints of one artwork can
 * win frame by frame in turn), and the shown print moves to another one
 * only after SWITCH_AFTER answers in a row name it, like a card does.
 *
 * A card back (the recognizer saw the game's back, card-back.ts) is voted as
 * an identity of its own that never names a card: the first answer shows it
 * at once, and a card turning face down (or face up) in place takes
 * SWITCH_AFTER answers in a row either way, like any other change.
 *
 * A bank can ask for more before the FIRST name (embedding-bank.ts `confirm`,
 * passed to `push`): a patch of floor or table that keeps landing on the same
 * look-alike scores weakly read after read, so the first name then needs a run
 * of consecutive agreeing answers, `sureReads` long when every one of them
 * scored at least `sureTau`, else `weakReads` long. Answers agree on the
 * matched picture (`group`, the bank's same-picture group: reprints of one
 * artwork are different cards that the art cannot tell apart), else on the
 * card; the name given is the last answer's. An unreadable answer (a read the
 * recognizer rejected), a card back or no card at all starts the run over.
 * Without a rule the first answer names the card at once, as above. Once a
 * card is named, replacing it is SWITCH_AFTER answers either way.
 */
import type { EmbeddingConfirm } from '../embedding-bank'

export const SWITCH_AFTER = 2
export const HIDE_AFTER = 2

export type FrameAnswer =
  /**
   * A detection under the pointer, recognized (`printId`: the recognizer's
   * print, when it names one; `score`: its match score; `group`: the matched
   * picture's group, both read only under a `confirm` rule).
   */
  | { kind: 'card'; cardId: string; printId?: string | null; score?: number; group?: number | string | null }
  /** A detection under the pointer that recognition could not settle. */
  | { kind: 'unreadable' }
  /** A detection under the pointer that is a card back: never a card. */
  | { kind: 'back' }
  /** No detection under the pointer. */
  | { kind: 'nothing' }

/** The vote's key for a card back: not a string any card id can be. */
const BACK = Symbol('card back')
type Identity = string | typeof BACK

export class HoverVote {
  /** The card or the back shown (null: nothing). */
  private identity: Identity | null = null
  /** The shown card's print (null: the recognizer named none, or nothing is shown). */
  shownPrint: string | null = null
  private challenger: Identity | null = null
  private challengerPrint: string | null = null
  private challengerVotes = 0
  private printChallenger: string | null = null
  private printVotes = 0
  private misses = 0
  /** Under a `confirm` rule, before the first name: the run's key (picture group, else card), length, and whether a read in it was weak. */
  private runKey: string | number | null = null
  private runVotes = 0
  private runWeak = false

  /** Answers in a row agreeing on a first name not given yet (0: no run; only under a `confirm` rule). */
  get pendingVotes(): number {
    return this.runVotes
  }

  /** The card shown (null: nothing, or a card back). */
  get shown(): string | null {
    return this.identity === BACK ? null : this.identity
  }

  /** Whether what is shown is a card back. */
  get back(): boolean {
    return this.identity === BACK
  }

  /**
   * Returns the card to show after this frame (null: nothing, or a card back).
   * `confirm`: the bank's first-name rule (null / absent: the first answer names).
   */
  push(answer: FrameAnswer, confirm?: EmbeddingConfirm | null): string | null {
    if (answer.kind === 'nothing') {
      this.challenger = null
      this.challengerVotes = 0
      this.endRun()
      if (++this.misses >= HIDE_AFTER) this.show(null, null)
      return this.shown
    }
    this.misses = 0
    if (answer.kind === 'unreadable') {
      this.endRun()
      return this.shown
    }

    const identity: Identity = answer.kind === 'back' ? BACK : answer.cardId
    const printId = answer.kind === 'back' ? null : answer.printId ?? null
    if (this.identity === null) {
      if (confirm && answer.kind === 'card' && !this.confirmed(answer, confirm)) return this.shown
      this.show(identity, printId)
      return this.shown
    }
    if (identity === this.identity) {
      this.challenger = null
      this.challengerVotes = 0
      this.pushPrint(printId)
      return this.shown
    }
    if (identity === this.challenger) {
      this.challengerVotes++
    } else {
      this.challenger = identity
      this.challengerVotes = 1
    }
    this.challengerPrint = printId
    if (this.challengerVotes >= SWITCH_AFTER) this.show(identity, this.challengerPrint)
    return this.shown
  }

  /** Another answer for the shown card: its print takes over after SWITCH_AFTER in a row. */
  private pushPrint(printId: string | null): void {
    if (printId === null || printId === this.shownPrint) {
      this.printChallenger = null
      this.printVotes = 0
      return
    }
    if (this.shownPrint === null) {
      this.shownPrint = printId
      return
    }
    if (printId === this.printChallenger) this.printVotes++
    else {
      this.printChallenger = printId
      this.printVotes = 1
    }
    if (this.printVotes >= SWITCH_AFTER) {
      this.shownPrint = printId
      this.printChallenger = null
      this.printVotes = 0
    }
  }

  /** One more answer in the first name's run: whether the run is now long enough to name it. */
  private confirmed(answer: Extract<FrameAnswer, { kind: 'card' }>, confirm: EmbeddingConfirm): boolean {
    const key = answer.group ?? answer.cardId
    const weak = !(typeof answer.score === 'number' && answer.score >= confirm.sureTau)
    if (this.runVotes > 0 && key === this.runKey) {
      this.runVotes++
      this.runWeak ||= weak
    } else {
      this.runKey = key
      this.runVotes = 1
      this.runWeak = weak
    }
    return this.runVotes >= (this.runWeak ? confirm.weakReads : confirm.sureReads)
  }

  private endRun(): void {
    this.runKey = null
    this.runVotes = 0
    this.runWeak = false
  }

  private show(identity: Identity | null, printId: string | null): void {
    this.identity = identity
    this.shownPrint = identity === null || identity === BACK ? null : printId
    this.challenger = null
    this.challengerPrint = null
    this.challengerVotes = 0
    this.printChallenger = null
    this.printVotes = 0
    this.endRun()
  }

  reset(): void {
    this.show(null, null)
    this.misses = 0
  }
}
