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
 * first recognition names the card, a different answer needs two in a row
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
 */
import type { BoundingBox as FrameRect, Point } from '../detection-types'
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
        if (track.attempts < UNIDENTIFIED_FAST_ATTEMPTS) return 0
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
    return this.tracks
      .filter((track) => track.cardId === null && !track.back && track.attempts > 0 && track.lastSeen === this.scan)
      .sort((a, b) => {
        const aFocus = focus !== undefined && containsPoint(a.bbox, focus) ? 0 : 1
        const bFocus = focus !== undefined && containsPoint(b.bbox, focus) ? 0 : 1
        return aFocus - bFocus || a.lastZoomed - b.lastZoomed
      })
      .slice(0, budget)
  }

  zoomed(track: Track): void {
    track.lastZoomed = this.scan
  }

  /**
   * Record a recognition attempt on a track (`printId`: the print the
   * recognizer matched, when it names one; `back`: the recognizer saw a card
   * back, and `cardId` is ignored).
   */
  settle(track: Track, cardId: string | null, printId: string | null = null, back = false): void {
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
    track.cardId = track.vote.push(back ? { kind: 'back' } : cardId ? { kind: 'card', cardId, printId } : { kind: 'unreadable' })
    track.printId = track.vote.shownPrint
    track.back = track.vote.back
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
}
