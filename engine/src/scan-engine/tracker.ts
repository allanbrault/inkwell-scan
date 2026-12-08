/**
 * Every card in the picture (a video, a camera, a shared screen), carried from
 * one whole-frame scan to the next.
 *
 * A scan finds every card in the frame, but recognizing all of them every
 * time would waste most of the budget on cards already known. So detections
 * are matched to the previous scan's tracks by overlap, and recognition is
 * spent where it is missing:
 *
 * - a new or unidentified card is tried on the next scans, then less often
 *   (UNIDENTIFIED_RETRY_EVERY) once it has failed a few times;
 * - an identified card is re-checked now and then (RECHECK_EVERY scans, or
 *   with `recheckMs` every 1-2x that long while it stays put and at once when
 *   it moves), which is how a card swapped for another on the same spot gets
 *   noticed;
 * - the card under the pointer always goes first.
 *
 * A card the whole-frame pass cannot name also gets a zoomed second look
 * (pickZoom): the detector run again on a crop a few cards wide around it,
 * where the card fills far more of the model's 640 px input and its corners,
 * hence the warp the hash is taken from, come out much more precise. On real
 * video frames that named 6 of 9 cards the whole frame could not on one
 * table, 4 of 8 on another.
 *
 * Identity is voted per track (HoverVote, one per track): the
 * first recognition names the card (or, under the bank's `confirm` rule, a
 * run of agreeing ones, which keeps the track due on every scan until it
 * names the card or breaks), a different answer needs two in a row
 * to replace it, and an unreadable frame changes nothing. The print (which
 * artwork of the card) is voted the same way inside the card, so another
 * print of the same card never resets the track. A track that is
 * not seen for MISSES_TO_DROP scans is dropped: the card left, or the
 * video cut to another camera.
 *
 * A card back (the recognizer's 'card_back' answer) is voted the same way
 * but never names the track: `cardId` stays null and `back` says why. It is
 * scheduled like a named card (re-checked now and then, so a card turned face
 * up is noticed) and never zoomed.
 *
 * With `printChoice` on, each track also keeps a print tally
 * (print-choice.ts): the per-print scores of its reads' same-picture group
 * (`ReadDetails.peers`), for the engine to ask "which printing is it?". A read
 * is folded in when it names the card the track shows or another print of the
 * tallied group (or, before the first name, any accepted read: the confirm
 * run's reads count), for the group that read matched; a read for another
 * group starts the tally over, and a read naming a card of another picture (a
 * challenger the vote has not switched to) is left out.
 * Nothing else changes: a named card is re-checked at the usual cadence, which
 * is what lets an ambiguous card's tally narrow while it lies still.
 */
import type { BoundingBox as FrameRect, Point } from '../detection-types'
import type { EmbeddingConfirm } from '../embedding-bank'
import { addPrintRead, type PrintCandidate, type PrintTally } from '../print-choice'
import { HoverVote } from './vote'

export const MISSES_TO_DROP = 2
export const RECHECK_EVERY = 12
export const UNIDENTIFIED_FAST_ATTEMPTS = 3
export const UNIDENTIFIED_RETRY_EVERY = 3
/** Overlap needed to call a detection the same card as a track. */
export const MATCH_IOU = 0.45
/** A named card whose box overlaps where it was last recognized less than this has moved: re-checked now. */
export const MOVED_IOU = 0.7

/** A card back, where `settle` compares what was read with what is shown. */
const BACK_KEY = Symbol('card back')

export interface TrackerOptions {
  /**
   * Re-check a named card that has not moved after this long (ms), each card
   * at a random point between this and twice it so the re-checks spread out,
   * instead of every RECHECK_EVERY scans. A card that moved is re-checked at
   * once. Unset: the scan count rule.
   */
  recheckMs?: number
  /** The clock, ms (tests). */
  now?: () => number
}

/** What a recognition said beyond the card, for the vote's `confirm` rule. */
export interface ReadDetails {
  /** The match score. */
  score?: number
  /** The matched picture's group (the bank's `artGroups`). */
  group?: number | null
  /** The prints of that group scored on this read (print-choice.ts), folded into the tally under `printChoice`. */
  peers?: readonly PrintCandidate[] | null
}

export interface TrackedDetection {
  bbox: FrameRect
  quad?: [Point, Point, Point, Point]
}

export interface Track {
  id: number
  bbox: FrameRect
  quad?: [Point, Point, Point, Point]
  cardId: string | null
  /** The recognizer's print of that card (MTG / FaB: one per artwork; elsewhere the card id), voted with it. */
  printId: string | null
  /** The vote says this is a card back: `cardId` is null, and it is not waiting to be named. */
  back: boolean
  /** Recognitions tried, and the scan of the last one (-1: never). */
  attempts: number
  lastTried: number
  lastSeen: number
  /** Scan of the last zoomed look (-1: never). */
  lastZoomed: number
  vote: HoverVote
  /** Where the card was, and when (ms), at its last recognition; when the next re-check is due (ms). */
  triedBox?: FrameRect
  triedAt?: number
  recheckAt?: number
  /** Under `printChoice`: the per-print scores of the reads of the track's current group (null: none yet). */
  printTally?: PrintTally | null
}

export function iou(a: FrameRect, b: FrameRect): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const union = a.width * a.height + b.width * b.height - intersection
  return union > 0 ? intersection / union : 0
}

export function containsPoint(box: FrameRect, point: Point): boolean {
  return point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height
}

export class Tracker {
  tracks: Track[] = []
  /** The loaded bank's first-name rule (embedding-bank.ts `confirm`); null: the first accepted read names a card. */
  confirm: EmbeddingConfirm | null = null
  /** Keep a print tally per track (print-choice.ts). Off: no track ever has one. */
  printChoice = false
  private scan = 0
  private nextId = 1
  private readonly recheckMs: number | undefined
  private readonly now: () => number

  constructor(options: TrackerOptions = {}) {
    this.recheckMs = options.recheckMs && options.recheckMs > 0 ? options.recheckMs : undefined
    this.now = options.now ?? (() => performance.now())
  }

  /**
   * Fold one scan's detections in. Returns, for each detection, the track it
   * now belongs to (same order).
   */
  update(detections: TrackedDetection[]): Track[] {
    this.scan++
    const pairs: Array<{ detection: number; track: Track; overlap: number }> = []
    detections.forEach((detection, index) => {
      for (const track of this.tracks) {
        const overlap = iou(detection.bbox, track.bbox)
        if (overlap >= MATCH_IOU) pairs.push({ detection: index, track, overlap })
      }
    })
    // Greedy by overlap: each detection and each track is used once.
    pairs.sort((a, b) => b.overlap - a.overlap)
    const assigned = new Array<Track | undefined>(detections.length)
    const taken = new Set<Track>()
    for (const pair of pairs) {
      if (assigned[pair.detection] || taken.has(pair.track)) continue
      assigned[pair.detection] = pair.track
      taken.add(pair.track)
    }

    const result = detections.map((detection, index) => {
      let track = assigned[index]
      if (!track) {
        track = { id: this.nextId++, bbox: detection.bbox, cardId: null, printId: null, back: false, attempts: 0, lastTried: -1, lastSeen: this.scan, lastZoomed: -1, vote: new HoverVote() }
        this.tracks.push(track)
      }
      track.bbox = detection.bbox
      track.quad = detection.quad
      track.lastSeen = this.scan
      return track
    })
    this.tracks = this.tracks.filter((track) => this.scan - track.lastSeen < MISSES_TO_DROP)
    return result
  }

  /** The tracks worth a recognition this scan, best first, at most `budget`. */
  pick(candidates: Track[], budget: number, focus?: Point): Track[] {
    const due = (track: Track): number | null => {
      const since = track.lastTried < 0 ? Infinity : this.scan - track.lastTried
      if (track.cardId === null && !track.back) {
        // A first name halfway through its run of agreeing reads (`confirm`) is read again at once.
        if (track.attempts < UNIDENTIFIED_FAST_ATTEMPTS || track.vote.pendingVotes > 0) return 0
        return since >= UNIDENTIFIED_RETRY_EVERY ? 1 : null
      }
      if (this.recheckMs === undefined) return since >= RECHECK_EVERY ? 2 : null
      // Moved since it was named (picked up, slid, swapped for a card on another spot): look again now.
      if (track.triedBox && iou(track.bbox, track.triedBox) < MOVED_IOU) return 2
      return track.recheckAt !== undefined && this.now() < track.recheckAt ? null : 2
    }
    const scored = candidates
      .map((track) => {
        const underPointer = focus !== undefined && containsPoint(track.bbox, focus)
        // The card under the pointer is always worth another look until named.
        const rank = underPointer && track.cardId === null && !track.back ? -1 : due(track)
        return { track, rank }
      })
      .filter((entry): entry is { track: Track; rank: number } => entry.rank !== null)
    scored.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.track.attempts - b.track.attempts ||
        b.track.bbox.width * b.track.bbox.height - a.track.bbox.width * a.track.bbox.height,
    )
    return scored.slice(0, budget).map((entry) => entry.track)
  }

  /**
   * Unnamed cards worth a zoomed look this scan: the one under the pointer
   * first, then whichever waited longest. Only cards the whole frame already
   * failed on (attempts > 0), so a zoom is never spent on a card that a
   * plain recognition would name.
   */
  pickZoom(budget: number, focus?: Point): Track[] {
    // Under a `confirm` rule, a first name whose run was last read by a zoom
    // keeps the zoom until the run ends: with the zoom passed round, a card
    // only the zoom can read would alternate a zoomed answer and a rejected
    // whole-frame read and never be named. (No rule: never a run.)
    const zoomRun = (track: Track) => (track.vote.pendingVotes > 0 && track.lastZoomed === track.lastTried ? 0 : 1)
    return this.tracks
      .filter((track) => track.cardId === null && !track.back && track.attempts > 0 && track.lastSeen === this.scan)
      .sort((a, b) => {
        const aFocus = focus !== undefined && containsPoint(a.bbox, focus) ? 0 : 1
        const bFocus = focus !== undefined && containsPoint(b.bbox, focus) ? 0 : 1
        return aFocus - bFocus || zoomRun(a) - zoomRun(b) || a.lastZoomed - b.lastZoomed
      })
      .slice(0, budget)
  }

  zoomed(track: Track): void {
    track.lastZoomed = this.scan
  }

  /**
   * Record a recognition attempt on a track (`printId`: the print the
   * recognizer matched, when it names one; `back`: the recognizer saw a card
   * back, and `cardId` is ignored; `details`: its score and picture group, which
   * only the `confirm` rule reads).
   */
  settle(track: Track, cardId: string | null, printId: string | null = null, back = false, details: ReadDetails = {}): void {
    track.attempts++
    track.lastTried = this.scan
    track.triedBox = { ...track.bbox }
    if (this.recheckMs !== undefined) {
      const now = this.now()
      track.triedAt = now
      track.recheckAt = now + this.recheckMs * (1 + Math.random())
    }
    const before = track.back ? BACK_KEY : track.cardId
    const read = back ? BACK_KEY : cardId
    track.cardId = track.vote.push(
      back ? { kind: 'back' } : cardId ? { kind: 'card', cardId, printId, score: details.score, group: details.group } : { kind: 'unreadable' },
      this.confirm,
    )
    track.printId = track.vote.shownPrint
    track.back = track.vote.back
    // The read counts toward the track's print tally when it is a read of the
    // track's picture: before the first name any accepted read (the confirm
    // run's), after it a read naming the shown card or another print of the
    // tallied group (without print preference ranks each read names its own
    // print, and those are the reads that tell the prints apart); never a
    // challenger of another picture.
    if (this.printChoice && !back && cardId && details.peers && typeof details.group === 'number' &&
        (track.cardId === null || track.cardId === cardId || details.group === track.printTally?.group)) {
      track.printTally = addPrintRead(track.printTally ?? null, details.group, details.peers)
    }
    const now = track.back ? BACK_KEY : track.cardId
    // A re-check that read another card, or a back (swapped or turned in
    // place): the vote needs a second read to switch, so take it on the next
    // scan, not seconds later.
    if (this.recheckMs !== undefined && before !== null && read !== null && read !== now) track.recheckAt = track.triedAt
  }

  /** Forget what a track was named (a user's retry): it is recognized from scratch on the next scans. */
  forget(id: number): void {
    const track = this.tracks.find((candidate) => candidate.id === id)
    if (!track) return
    track.vote.reset()
    track.printTally = null
    track.cardId = null
    track.printId = null
    track.back = false
    track.attempts = 0
    track.lastTried = -1
    track.lastZoomed = -1
    track.triedBox = undefined
    track.triedAt = undefined
    track.recheckAt = undefined
  }

  clear(): void {
    this.tracks = []
  }

  /** Drop every track's print tally (`printChoice` turned on or off, another rule). */
  clearPrintTallies(): void {
    for (const track of this.tracks) track.printTally = null
  }
}
