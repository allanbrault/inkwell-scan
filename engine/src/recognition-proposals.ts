/**
 * Recognition proposals — the identity contract between recognition and
 * whatever wants the *pixels* that produced a card id (OCR language detection
 * today).
 *
 * The problem it solves: by the time `recognized_card` comes back, the frame
 * that produced it is gone and the detection queue has been re-sorted, so
 * "the detection for this card" cannot be re-derived — any later lookup can
 * hand back a different card's crop. So identity is captured at **dispatch
 * time** instead: `recordDispatch` remembers the very `Detection` object the
 * hook posted to the worker (a structured clone, so the main thread still owns
 * this one, `imageData` included), keyed by `detection.id`. When the reply
 * arrives, `resolve(detectionId, cardId)` looks that exact object up by id and
 * turns it into a `RecognitionProposal`.
 *
 * Everything is bounded, because every retained snapshot pins a full detection
 * crop:
 * - in-flight dispatches expire after `inflightTtlMs` and are capped at
 *   `maxInflight` (oldest dropped first) — a worker that never answers, or a
 *   reply that raced a reset, must not leak a frame;
 * - resolved proposals keep only the LATEST per cardId, at most
 *   `maxProposals` cards, oldest evicted.
 *
 * Pure and framework-free: no React, no DOM, no timers. `now` is always passed
 * in so the tests are deterministic.
 */

import type { Detection } from './detection-types';

/**
 * A card id, the detection that produced it, and the pixels that were sent to
 * the recognizer for it. `snapshot` is the same object reference that was
 * dispatched — consumers (OCR) read `imageData`, `quad`, `bbox`, `mask` and
 * `skipCleaning` off it to rectify the card a second time at their own
 * resolution.
 */
export interface RecognitionProposal {
  /** Monotonic within a store instance; never reused, not even after clear(). */
  proposalId: number;
  cardId: string;
  detectionId: string;
  snapshot: Detection;
  recognizedAt: number;
  /** The learned recognizer's look that named it (quarter turns counter-clockwise from the upright crop), when it said. */
  quarterTurns?: number;
}

interface InflightDispatch {
  detection: Detection;
  dispatchedAt: number;
}

export interface RecognitionProposalStoreOptions {
  /** How long a dispatch stays claimable before it is assumed lost. */
  inflightTtlMs?: number;
  /** Hard cap on concurrently remembered dispatches (oldest dropped first). */
  maxInflight?: number;
  /** Hard cap on resolved proposals, one per cardId (oldest evicted). */
  maxProposals?: number;
}

export const DEFAULT_INFLIGHT_TTL_MS = 5000;
export const DEFAULT_MAX_INFLIGHT = 8;
export const DEFAULT_MAX_PROPOSALS = 3;

export class RecognitionProposalStore {
  private readonly inflightTtlMs: number;
  private readonly maxInflight: number;
  private readonly maxProposals: number;

  /** Insertion-ordered: the first key is always the oldest dispatch. */
  private readonly inflight = new Map<string, InflightDispatch>();
  /** Insertion-ordered, keyed by cardId; re-inserted on resolve so the first key is the oldest. */
  private readonly proposals = new Map<string, RecognitionProposal>();

  private nextProposalId = 1;

  constructor(options: RecognitionProposalStoreOptions = {}) {
    this.inflightTtlMs = options.inflightTtlMs ?? DEFAULT_INFLIGHT_TTL_MS;
    this.maxInflight = options.maxInflight ?? DEFAULT_MAX_INFLIGHT;
    this.maxProposals = options.maxProposals ?? DEFAULT_MAX_PROPOSALS;
  }

  /**
   * Remember a detection at the moment it is posted to the recognition worker.
   * MUST be called with the object that is about to be cloned into the worker,
   * before the post, so the snapshot can never be a later frame's detection.
   */
  recordDispatch(detection: Detection, now: number): void {
    this.pruneInflight(now);
    // Re-insert so a re-dispatch of the same detection id refreshes its age.
    this.inflight.delete(detection.id);
    this.inflight.set(detection.id, { detection, dispatchedAt: now });
    this.evictOldest(this.inflight, this.maxInflight);
  }

  /**
   * Claim the in-flight dispatch for `detectionId` and turn it into the latest
   * proposal for `cardId`. Returns null when there is no such dispatch — the
   * reply raced a reset (or a second reply arrived for one dispatch), and
   * inventing a snapshot from anywhere else would be exactly the
   * wrong-card-crop bug this module exists to prevent.
   *
   * An unresolvable reply also **invalidates** whatever proposal `cardId`
   * already had. That is not tidiness, it is the same bug in slow motion: the
   * recognizer has just told us this card is on camera *again*, from pixels we
   * no longer hold, while the store still holds the crop of a previous
   * physical copy — possibly a different printing in a different language. A
   * registration that fires now would pin the old copy's pixels to the new
   * one and read the wrong language off them with full confidence. No OCR at
   * all is the correct answer; `get()` returning null is how that is said.
   */
  resolve(detectionId: string, cardId: string, now: number, quarterTurns?: number): RecognitionProposal | null {
    // Prune first so expiry is a property of the clock, not of whether anyone
    // happened to call pruneInflight: a reply that arrives after the TTL is
    // carrying pixels too old to be worth re-reading.
    this.pruneInflight(now);
    const entry = this.inflight.get(detectionId);
    if (!entry) {
      this.proposals.delete(cardId);
      return null;
    }
    this.inflight.delete(detectionId);

    const proposal: RecognitionProposal = {
      proposalId: this.nextProposalId++,
      cardId,
      detectionId,
      snapshot: entry.detection,
      recognizedAt: now,
      ...(quarterTurns !== undefined ? { quarterTurns } : {}),
    };

    // Delete before set so the Map's insertion order stays "oldest first".
    this.proposals.delete(cardId);
    this.proposals.set(cardId, proposal);
    this.evictOldest(this.proposals, this.maxProposals);

    return proposal;
  }

  /** The latest proposal for `cardId`, or null when there is none or it is older than `maxAgeMs`. */
  get(cardId: string, maxAgeMs: number, now: number): RecognitionProposal | null {
    const proposal = this.proposals.get(cardId);
    if (!proposal) return null;
    if (now - proposal.recognizedAt > maxAgeMs) return null;
    return proposal;
  }

  /** Drop dispatches whose reply never came. Cheap; call it opportunistically. */
  pruneInflight(now: number): void {
    for (const [id, entry] of this.inflight) {
      if (now - entry.dispatchedAt > this.inflightTtlMs) this.inflight.delete(id);
    }
  }

  /** Forget everything. The proposal id counter deliberately keeps counting. */
  clear(): void {
    this.inflight.clear();
    this.proposals.clear();
  }

  /** Diagnostics / tests. */
  get inflightSize(): number {
    return this.inflight.size;
  }

  /** Diagnostics / tests. */
  get proposalCount(): number {
    return this.proposals.size;
  }

  private evictOldest(map: Map<string, unknown>, max: number): void {
    while (map.size > max) {
      const oldest = map.keys().next();
      if (oldest.done) return;
      map.delete(oldest.value);
    }
  }
}
