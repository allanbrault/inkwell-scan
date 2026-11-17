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
 */

export const SWITCH_AFTER = 2
export const HIDE_AFTER = 2

export type FrameAnswer =
  /** A detection under the pointer, recognized (`printId`: the recognizer's print, when it names one). */
  | { kind: 'card'; cardId: string; printId?: string | null }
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

  /** The card shown (null: nothing, or a card back). */
  get shown(): string | null {
    return this.identity === BACK ? null : this.identity
  }

  /** Whether what is shown is a card back. */
  get back(): boolean {
    return this.identity === BACK
  }

  /** Returns the card to show after this frame (null: nothing, or a card back). */
  push(answer: FrameAnswer): string | null {
    if (answer.kind === 'nothing') {
      this.challenger = null
      this.challengerVotes = 0
      if (++this.misses >= HIDE_AFTER) this.show(null, null)
      return this.shown
    }
    this.misses = 0
    if (answer.kind === 'unreadable') return this.shown

    const identity: Identity = answer.kind === 'back' ? BACK : answer.cardId
    const printId = answer.kind === 'back' ? null : answer.printId ?? null
    if (this.identity === null) {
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

  private show(identity: Identity | null, printId: string | null): void {
    this.identity = identity
    this.shownPrint = identity === null || identity === BACK ? null : printId
    this.challenger = null
    this.challengerPrint = null
    this.challengerVotes = 0
    this.printChallenger = null
    this.printVotes = 0
  }

  reset(): void {
    this.show(null, null)
    this.misses = 0
  }
}
