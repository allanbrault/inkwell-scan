import { describe, expect, test } from 'bun:test';
import type { Detection } from './detection-types';
import {
  DEFAULT_INFLIGHT_TTL_MS,
  DEFAULT_MAX_INFLIGHT,
  DEFAULT_MAX_PROPOSALS,
  RecognitionProposalStore,
} from './recognition-proposals';

/**
 * A detection with a distinguishable, cheap stand-in for ImageData: the tests
 * assert object IDENTITY, never pixel contents, so a plain object cast is
 * enough (bun has no ImageData).
 */
const makeDetection = (id: string): Detection =>
  ({
    id,
    bbox: { x: 1, y: 2, width: 3, height: 4 },
    score: 0.9,
    quad: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 14 },
      { x: 0, y: 14 },
    ],
    imageData: { width: 2, height: 2, data: new Uint8ClampedArray(16) } as unknown as ImageData,
    timestamp: 1000,
    skipCleaning: false,
  }) satisfies Detection;

describe('RecognitionProposalStore', () => {
  test('the look that named the card (quarterTurns) is kept on the proposal', () => {
    const store = new RecognitionProposalStore();
    store.recordDispatch(makeDetection('det-1'), 0);
    expect(store.resolve('det-1', 'card-a', 10, 2)!.quarterTurns).toBe(2);
    expect(store.get('card-a', 5000, 20)!.quarterTurns).toBe(2);
    store.recordDispatch(makeDetection('det-2'), 30);
    expect('quarterTurns' in store.resolve('det-2', 'card-b', 40)!).toBe(false);
  });

  test('dispatch → resolve → get returns the SAME detection object reference', () => {
    const store = new RecognitionProposalStore();
    const detection = makeDetection('det-1');

    store.recordDispatch(detection, 1_000);
    const proposal = store.resolve('det-1', 'card-a', 1_200);

    expect(proposal).not.toBeNull();
    expect(proposal!.cardId).toBe('card-a');
    expect(proposal!.detectionId).toBe('det-1');
    expect(proposal!.recognizedAt).toBe(1_200);
    expect(proposal!.snapshot).toBe(detection);
    expect(proposal!.snapshot.imageData).toBe(detection.imageData);

    const fetched = store.get('card-a', 5_000, 1_300);
    expect(fetched).toBe(proposal);
    expect(fetched!.snapshot).toBe(detection);
  });

  test('proposalId is monotonic and survives clear()', () => {
    const store = new RecognitionProposalStore();
    store.recordDispatch(makeDetection('a'), 0);
    const first = store.resolve('a', 'card-a', 0)!;
    store.clear();
    store.recordDispatch(makeDetection('b'), 0);
    const second = store.resolve('b', 'card-b', 0)!;

    expect(second.proposalId).toBeGreaterThan(first.proposalId);
  });

  test('resolving an unknown detectionId returns null (the reply raced a reset)', () => {
    const store = new RecognitionProposalStore();
    expect(store.resolve('never-dispatched', 'card-a', 0)).toBeNull();
    expect(store.proposalCount).toBe(0);
  });

  test('an unresolvable reply INVALIDATES the older proposal for that card', () => {
    // The recognizer has just said "card-a is on camera" from pixels we no
    // longer hold. Keeping the previous copy's crop would let a registration
    // read the wrong physical card's language with full confidence.
    const store = new RecognitionProposalStore();
    store.recordDispatch(makeDetection('det-1'), 0);
    expect(store.resolve('det-1', 'card-a', 10)).not.toBeNull();
    expect(store.get('card-a', 10_000, 10)).not.toBeNull();

    expect(store.resolve('det-2-never-dispatched', 'card-a', 20)).toBeNull();
    expect(store.get('card-a', 10_000, 20)).toBeNull();
    expect(store.proposalCount).toBe(0);
  });

  test('an expired dispatch invalidates its card too, and leaves other cards alone', () => {
    const store = new RecognitionProposalStore({ inflightTtlMs: 100 });
    store.recordDispatch(makeDetection('a1'), 0);
    store.resolve('a1', 'card-a', 0);
    store.recordDispatch(makeDetection('b1'), 0);
    store.resolve('b1', 'card-b', 0);

    // A dispatch whose reply arrives past the TTL: same unresolvable case.
    store.recordDispatch(makeDetection('a2'), 0);
    expect(store.resolve('a2', 'card-a', 101)).toBeNull();

    expect(store.get('card-a', 10_000, 101)).toBeNull();
    expect(store.get('card-b', 10_000, 101)).not.toBeNull();
  });

  test('a dispatch can only be claimed once — the second reply gets null', () => {
    const store = new RecognitionProposalStore();
    store.recordDispatch(makeDetection('det-1'), 0);

    expect(store.resolve('det-1', 'card-a', 10)).not.toBeNull();
    expect(store.inflightSize).toBe(0);
    expect(store.resolve('det-1', 'card-a', 20)).toBeNull();
    // ...and, like every unresolvable reply, it invalidates the card's
    // proposal. The store cannot tell a duplicate from a reply whose pixels
    // were evicted, and "no OCR" is the cheaper of the two mistakes.
    expect(store.get('card-a', 10_000, 20)).toBeNull();
  });

  test('in-flight entries expire after the TTL', () => {
    const store = new RecognitionProposalStore();
    store.recordDispatch(makeDetection('det-1'), 0);

    // Still claimable right at the TTL boundary.
    expect(store.resolve('det-1', 'card-a', DEFAULT_INFLIGHT_TTL_MS)).not.toBeNull();

    store.recordDispatch(makeDetection('det-2'), 0);
    expect(store.resolve('det-2', 'card-b', DEFAULT_INFLIGHT_TTL_MS + 1)).toBeNull();
  });

  test('pruneInflight drops only the entries past the TTL', () => {
    const store = new RecognitionProposalStore({ inflightTtlMs: 100 });
    store.recordDispatch(makeDetection('old'), 0);
    store.recordDispatch(makeDetection('new'), 80);
    expect(store.inflightSize).toBe(2);

    store.pruneInflight(150);
    expect(store.inflightSize).toBe(1);
    expect(store.resolve('old', 'card-a', 150)).toBeNull();
    expect(store.resolve('new', 'card-b', 150)).not.toBeNull();
  });

  test('in-flight dispatches are capped, oldest dropped first', () => {
    const store = new RecognitionProposalStore();
    for (let i = 0; i < DEFAULT_MAX_INFLIGHT + 2; i++) {
      store.recordDispatch(makeDetection(`det-${i}`), i);
    }

    expect(store.inflightSize).toBe(DEFAULT_MAX_INFLIGHT);
    expect(store.resolve('det-0', 'card-x', 20)).toBeNull();
    expect(store.resolve('det-1', 'card-x', 20)).toBeNull();
    expect(store.resolve(`det-${DEFAULT_MAX_INFLIGHT + 1}`, 'card-x', 20)).not.toBeNull();
  });

  test('re-dispatching the same detection id refreshes it instead of duplicating', () => {
    const store = new RecognitionProposalStore({ inflightTtlMs: 100 });
    const first = makeDetection('det-1');
    const second = makeDetection('det-1');

    store.recordDispatch(first, 0);
    store.recordDispatch(second, 90);
    expect(store.inflightSize).toBe(1);

    // 150 would have expired the original dispatch; the refresh keeps it alive
    // and the snapshot is the newer crop.
    const proposal = store.resolve('det-1', 'card-a', 150);
    expect(proposal!.snapshot).toBe(second);
  });

  test('only the latest proposal per cardId is kept', () => {
    const store = new RecognitionProposalStore();
    const older = makeDetection('det-1');
    const newer = makeDetection('det-2');

    store.recordDispatch(older, 0);
    store.resolve('det-1', 'card-a', 10);
    store.recordDispatch(newer, 20);
    const latest = store.resolve('det-2', 'card-a', 30);

    expect(store.proposalCount).toBe(1);
    expect(store.get('card-a', 5_000, 30)!.snapshot).toBe(newer);
    expect(store.get('card-a', 5_000, 30)).toBe(latest);
  });

  test('proposals are capped per card, oldest card evicted', () => {
    const store = new RecognitionProposalStore();
    for (let i = 0; i < DEFAULT_MAX_PROPOSALS + 1; i++) {
      store.recordDispatch(makeDetection(`det-${i}`), i);
      store.resolve(`det-${i}`, `card-${i}`, i);
    }

    expect(store.proposalCount).toBe(DEFAULT_MAX_PROPOSALS);
    expect(store.get('card-0', 5_000, 10)).toBeNull();
    expect(store.get(`card-${DEFAULT_MAX_PROPOSALS}`, 5_000, 10)).not.toBeNull();
  });

  test('re-resolving a card refreshes its eviction order', () => {
    const store = new RecognitionProposalStore({ maxProposals: 2 });
    store.recordDispatch(makeDetection('d1'), 0);
    store.resolve('d1', 'card-a', 0);
    store.recordDispatch(makeDetection('d2'), 1);
    store.resolve('d2', 'card-b', 1);
    // card-a becomes the most recent again…
    store.recordDispatch(makeDetection('d3'), 2);
    store.resolve('d3', 'card-a', 2);
    // …so card-b is the one evicted by the third card.
    store.recordDispatch(makeDetection('d4'), 3);
    store.resolve('d4', 'card-c', 3);

    expect(store.get('card-a', 5_000, 3)).not.toBeNull();
    expect(store.get('card-b', 5_000, 3)).toBeNull();
    expect(store.get('card-c', 5_000, 3)).not.toBeNull();
  });

  test('get honours maxAgeMs', () => {
    const store = new RecognitionProposalStore();
    store.recordDispatch(makeDetection('det-1'), 0);
    store.resolve('det-1', 'card-a', 1_000);

    expect(store.get('card-a', 5_000, 6_000)).not.toBeNull();
    expect(store.get('card-a', 5_000, 6_001)).toBeNull();
    expect(store.get('card-a', 0, 1_000)).not.toBeNull();
  });

  test('get on an unknown cardId returns null', () => {
    const store = new RecognitionProposalStore();
    expect(store.get('card-missing', 5_000, 0)).toBeNull();
  });

  test('clear() drops both in-flight dispatches and proposals', () => {
    const store = new RecognitionProposalStore();
    store.recordDispatch(makeDetection('det-1'), 0);
    store.resolve('det-1', 'card-a', 0);
    store.recordDispatch(makeDetection('det-2'), 0);

    store.clear();

    expect(store.inflightSize).toBe(0);
    expect(store.proposalCount).toBe(0);
    expect(store.get('card-a', 5_000, 0)).toBeNull();
    expect(store.resolve('det-2', 'card-b', 0)).toBeNull();
  });
});
