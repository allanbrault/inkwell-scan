/**
 * Dedupe heuristics are intentionally CONTENT-based (hash similarity, movement,
 * cooldowns) and never tracking-ID-based — a swapped card under occlusion keeps
 * the same track but must re-recognize. These tests pin the movement and hash
 * similarity primitives used by useCardRecognizer.
 */
import { describe, expect, test } from 'bun:test';
import {
  RECOGNITION_SUCCESS_COOLDOWN_MS,
  calculateHashSimilarity,
  hasDetectionMoved,
  hasDetectionMovedSimple,
} from './useCardRecognizer';

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

describe('hasDetectionMoved — 15% position / 20% size with 8px/12px pixel floors', () => {
  const last = box(100, 100, 200, 100);

  test('identical bbox has not moved', () => {
    expect(hasDetectionMoved(box(100, 100, 200, 100), last).hasMoved).toBe(false);
  });

  test('x shift below 15% of width (30px) is jitter', () => {
    expect(hasDetectionMoved(box(129, 100, 200, 100), last).hasMoved).toBe(false);
  });

  test('x shift above 15% of width is movement', () => {
    expect(hasDetectionMoved(box(131, 100, 200, 100), last).hasMoved).toBe(true);
  });

  test('y threshold uses height (15% of 100 = 15px)', () => {
    expect(hasDetectionMoved(box(100, 114, 200, 100), last).hasMoved).toBe(false);
    expect(hasDetectionMoved(box(100, 116, 200, 100), last).hasMoved).toBe(true);
  });

  test('size change below 20% is jitter, above is movement', () => {
    // width threshold: 20% of 200 = 40px
    expect(hasDetectionMoved(box(100, 100, 239, 100), last).hasMoved).toBe(false);
    expect(hasDetectionMoved(box(100, 100, 241, 100), last).hasMoved).toBe(true);
  });

  test('tiny boxes fall back to the 8px position floor', () => {
    const small = box(50, 50, 40, 40); // 15% = 6px < 8px floor
    expect(hasDetectionMoved(box(57, 50, 40, 40), small).hasMoved).toBe(false); // 7px <= 8
    expect(hasDetectionMoved(box(59, 50, 40, 40), small).hasMoved).toBe(true); // 9px > 8
  });

  test('tiny boxes fall back to the 12px size floor', () => {
    const small = box(50, 50, 40, 40); // 20% = 8px < 12px floor
    expect(hasDetectionMoved(box(50, 50, 51, 40), small).hasMoved).toBe(false); // 11px <= 12
    expect(hasDetectionMoved(box(50, 50, 63, 40), small).hasMoved).toBe(true); // 13px > 12
  });

  test('simple wrapper matches detailed result', () => {
    expect(hasDetectionMovedSimple(box(131, 100, 200, 100), last)).toBe(true);
    expect(hasDetectionMovedSimple(box(100, 100, 200, 100), last)).toBe(false);
  });

  test('movementDetails reports per-dimension analysis', () => {
    const { hasMoved, movementDetails } = hasDetectionMoved(box(131, 100, 200, 100), last);
    expect(hasMoved).toBe(true);
    expect(movementDetails.xMoved).toBe(true);
    expect(movementDetails.yMoved).toBe(false);
    expect(movementDetails.xThreshold).toBe(30);
  });
});

describe('calculateHashSimilarity — content-based dedupe primitive', () => {
  test('identical hashes are 1.0', () => {
    expect(calculateHashSimilarity('abcdef', 'abcdef')).toBe(1);
  });

  test('fully different hashes are 0.0', () => {
    expect(calculateHashSimilarity('aaaa', 'bbbb')).toBe(0);
  });

  test('partial character overlap is fractional', () => {
    expect(calculateHashSimilarity('aabb', 'aacc')).toBe(0.5);
  });

  test('missing or length-mismatched hashes score 0 (never match)', () => {
    expect(calculateHashSimilarity('', 'aa')).toBe(0);
    expect(calculateHashSimilarity('aaa', 'aaaa')).toBe(0);
  });
});

describe('recognition cooldown constant', () => {
  test('success cooldown between queue items is 300ms', () => {
    expect(RECOGNITION_SUCCESS_COOLDOWN_MS).toBe(300);
  });
});
