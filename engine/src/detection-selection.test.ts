import { describe, expect, test } from 'bun:test';
import {
  NEAR_CENTER_MAX_DISTANCE,
  pointDistanceToBox,
  rankDetectionsByCenter,
  selectCenterDetection,
} from './detection-selection';

const FRAME_W = 1440;
const FRAME_H = 810;
const CENTER_X = FRAME_W / 2; // 720
const CENTER_Y = FRAME_H / 2; // 405

function det(id: string, x: number, y: number, width: number, height: number, score = 0.9) {
  return { id, bbox: { x, y, width, height }, score, timestamp: 0 };
}

describe('pointDistanceToBox', () => {
  test('is 0 inside the box (and on its edges)', () => {
    const bbox = { x: 10, y: 10, width: 100, height: 100 };
    expect(pointDistanceToBox(50, 50, bbox)).toBe(0);
    expect(pointDistanceToBox(10, 10, bbox)).toBe(0);
    expect(pointDistanceToBox(110, 110, bbox)).toBe(0);
  });

  test('measures to the nearest edge, not the box centre', () => {
    const bbox = { x: 100, y: 0, width: 100, height: 1000 };
    expect(pointDistanceToBox(70, 500, bbox)).toBe(30);
  });

  test('measures to the nearest corner diagonally', () => {
    const bbox = { x: 100, y: 100, width: 10, height: 10 };
    expect(pointDistanceToBox(96, 97, bbox)).toBeCloseTo(5, 6);
  });
});

describe('selectCenterDetection — legacy parity', () => {
  test('picks the covering box, highest score wins (legacy rule)', () => {
    const low = det('low', CENTER_X - 100, CENTER_Y - 100, 200, 200, 0.6);
    const high = det('high', CENTER_X - 50, CENTER_Y - 50, 200, 200, 0.95);
    expect(selectCenterDetection([low, high], FRAME_W, FRAME_H)?.id).toBe('high');
    expect(selectCenterDetection([high, low], FRAME_W, FRAME_H)?.id).toBe('high');
  });

  test('a covering box always beats a nearer-scoring non-covering one', () => {
    const covering = det('covering', CENTER_X - 10, CENTER_Y - 10, 40, 40, 0.5);
    const outside = det('outside', CENTER_X + 60, CENTER_Y, 200, 200, 0.99);
    expect(selectCenterDetection([outside, covering], FRAME_W, FRAME_H)?.id).toBe('covering');
  });

  test('returns null with no detections or an unmeasured frame', () => {
    expect(selectCenterDetection([], FRAME_W, FRAME_H)).toBeNull();
    expect(selectCenterDetection([det('a', 0, 0, 10, 10)], 0, 0)).toBeNull();
  });
});

describe('selectCenterDetection — near-centre fallback', () => {
  // Real geometry from a debug-video regression (clip 4): 8 boxes per frame,
  // the nearest stopping 29px short of the centre pixel, which the legacy
  // covering-only rule discarded (=> nothing painted, nothing recognized).
  const nearMiss = det('near', 749, 383, 137, 99, 0.936);
  const faraway = det('far', 1200, 700, 130, 95, 0.94);

  test('selects the near miss the covering-only rule threw away', () => {
    expect(pointDistanceToBox(CENTER_X, CENTER_Y, nearMiss.bbox)).toBe(29);
    expect(selectCenterDetection([faraway, nearMiss], FRAME_W, FRAME_H)?.id).toBe('near');
  });

  test('ignores boxes further than half a diagonal from the centre', () => {
    expect(selectCenterDetection([faraway], FRAME_W, FRAME_H)).toBeNull();
  });

  test('the threshold scales with box size, not frame size', () => {
    // 100x100 box (diagonal ~141) 60px away -> 0.42 diagonals: accepted.
    const small = det('small', CENTER_X + 60, CENTER_Y - 50, 100, 100);
    expect(selectCenterDetection([small], FRAME_W, FRAME_H)?.id).toBe('small');
    // Same 60px gap but a 40x40 box (diagonal ~57) -> 1.06 diagonals: rejected.
    const tiny = det('tiny', CENTER_X + 60, CENTER_Y - 20, 40, 40);
    expect(selectCenterDetection([tiny], FRAME_W, FRAME_H)).toBeNull();
  });

  test('honours an explicit threshold override', () => {
    expect(selectCenterDetection([faraway], FRAME_W, FRAME_H, 100)?.id).toBe('far');
    expect(selectCenterDetection([nearMiss], FRAME_W, FRAME_H, 0)).toBeNull();
  });

  test('nearest wins over higher score when neither covers the centre', () => {
    const nearer = det('nearer', CENTER_X + 20, CENTER_Y - 60, 120, 120, 0.5);
    const farther = det('farther', CENTER_X + 40, CENTER_Y - 60, 120, 120, 0.99);
    expect(selectCenterDetection([farther, nearer], FRAME_W, FRAME_H)?.id).toBe('nearer');
  });
});

describe('rankDetectionsByCenter', () => {
  test('orders nearest first and reports normalized distances', () => {
    const a = det('a', CENTER_X + 10, CENTER_Y, 100, 100);
    const b = det('b', CENTER_X + 200, CENTER_Y, 100, 100);
    const ranked = rankDetectionsByCenter([b, a], FRAME_W, FRAME_H);
    expect(ranked.map((entry) => entry.detection.id)).toEqual(['a', 'b']);
    expect(ranked[0].distance).toBe(10);
    expect(ranked[0].normalizedDistance).toBeCloseTo(10 / Math.hypot(100, 100), 6);
    expect(ranked[1].normalizedDistance).toBeGreaterThan(NEAR_CENTER_MAX_DISTANCE);
  });

  test('degenerate zero-size boxes never win the near-centre fallback', () => {
    const zero = det('zero', CENTER_X + 5, CENTER_Y + 5, 0, 0);
    expect(rankDetectionsByCenter([zero], FRAME_W, FRAME_H)[0].normalizedDistance).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(selectCenterDetection([zero], FRAME_W, FRAME_H)).toBeNull();
  });
});
