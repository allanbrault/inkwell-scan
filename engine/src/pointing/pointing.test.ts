import { describe, expect, test } from 'bun:test';
import type { OrientedBox, Point } from '../detection-types';
import {
  PointHold,
  CLEAR_GESTURES,
  handIsPointing,
  isPointingPose,
  matchesClearGesture,
  resolveClearGesture,
  pickPointedCard,
  pointInBox,
  rayHitBox,
  type PointableCard,
  type TrackedHand,
} from './pointing';

/**
 * A right hand seen from above, wrist at the bottom, fingers toward -y.
 * `extended` lists the fingers (1 thumb .. 4 pinky) that are straight; the
 * others fold back toward the wrist.
 */
function hand(extended: number[], at: Point = { x: 500, y: 800 }, angle = 0): TrackedHand {
  const local: Point[] = [{ x: 0, y: 0 }];
  // thumb
  for (let j = 1; j <= 4; j++) local.push({ x: -20 - j * 12, y: -10 - j * 10 });
  for (let finger = 1; finger <= 4; finger++) {
    const x = -15 + (finger - 1) * 12;
    const straight = extended.includes(finger);
    local.push({ x, y: -60 }); // MCP
    local.push(straight ? { x, y: -90 } : { x, y: -80 }); // PIP
    local.push(straight ? { x, y: -115 } : { x, y: -62 }); // DIP folds back
    local.push(straight ? { x, y: -138 } : { x, y: -50 }); // TIP under the palm
  }
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    score: 1,
    landmarks: local.map((p) => ({ x: at.x + p.x * cos - p.y * sin, y: at.y + p.x * sin + p.y * cos })),
  };
}

const card = (key: string, centerX: number, centerY: number, angle = 0): PointableCard => ({
  key,
  outline: { centerX, centerY, width: 100, height: 140, angle },
});

describe('pointing pose', () => {
  test('index alone is pointing, in any orientation', () => {
    for (const angle of [0, Math.PI / 2, Math.PI, -Math.PI / 3]) {
      expect(isPointingPose(hand([1], undefined, angle))).toBe(true);
    }
  });

  test('open hand and fist are not', () => {
    expect(isPointingPose(hand([1, 2, 3, 4]))).toBe(false);
    expect(isPointingPose(hand([]))).toBe(false);
  });

  test('index + middle (a V) is not', () => {
    expect(isPointingPose(hand([1, 2]))).toBe(false);
  });

  test('the gesture classifier replaces the heuristic when present', () => {
    const open = hand([1, 2, 3, 4]);
    expect(handIsPointing({ ...open, gesture: { name: 'Pointing_Up', score: 0.8 } })).toBe(true);
    expect(handIsPointing({ ...hand([1]), gesture: { name: 'None', score: 0.9 } })).toBe(false);
    expect(handIsPointing(open)).toBe(false);
  });
});

describe('clear gestures', () => {
  const poses = {
    open: [1, 2, 3, 4],
    two: [1, 2],
    three: [1, 2, 3],
    fist: [] as number[],
    point: [1],
  };

  test('each pose matches its own gesture and no other, in any orientation', () => {
    for (const angle of [0, Math.PI / 2, Math.PI, -Math.PI / 4]) {
      for (const [pose, extended] of Object.entries(poses)) {
        const shown = hand(extended, undefined, angle);
        for (const gesture of CLEAR_GESTURES) {
          expect([pose, gesture.id, matchesClearGesture(shown, gesture.id)]).toEqual([
            pose,
            gesture.id,
            gesture.id === pose,
          ]);
        }
      }
    }
  });

  test('no clear gesture is also a point', () => {
    for (const [pose, extended] of Object.entries(poses)) {
      if (pose !== 'point') expect(isPointingPose(hand(extended))).toBe(false);
    }
  });

  test('the classifier decides when it has a class, the heuristic otherwise', () => {
    expect(matchesClearGesture({ ...hand([]), gesture: { name: 'Open_Palm', score: 0.9 } }, 'open')).toBe(true);
    expect(matchesClearGesture({ ...hand([1, 2, 3, 4]), gesture: { name: 'None', score: 0.9 } }, 'open')).toBe(false);
    // No 'three' class: the landmarks decide even under the Gesture Recognizer.
    expect(matchesClearGesture({ ...hand([1, 2, 3]), gesture: { name: 'None', score: 0.9 } }, 'three')).toBe(true);
  });

  test('unknown stored ids fall back to the open hand', () => {
    expect(resolveClearGesture('nope')).toBe('open');
    expect(resolveClearGesture('fist')).toBe('fist');
  });
});

describe('box geometry', () => {
  const box: OrientedBox = { centerX: 0, centerY: 0, width: 100, height: 200, angle: Math.PI / 2 };

  test('point in a rotated box', () => {
    expect(pointInBox(box, { x: 90, y: 0 })).toBe(true);
    expect(pointInBox(box, { x: 0, y: 90 })).toBe(false);
  });

  test('ray entry distance, inside origin, miss', () => {
    expect(rayHitBox(box, { x: -300, y: 0 }, { x: 1, y: 0 })).toBeCloseTo(200);
    expect(rayHitBox(box, { x: 0, y: 0 }, { x: 1, y: 0 })).toBe(0);
    expect(rayHitBox(box, { x: -300, y: 0 }, { x: -1, y: 0 })).toBeNull();
    expect(rayHitBox(box, { x: -300, y: 80 }, { x: 1, y: 0 })).toBeNull();
  });
});

describe('pickPointedCard', () => {
  // The fingertip of hand([1]) at the default origin lands at (485, 662).
  const pointing = hand([1]);

  test('tip: only the card under the fingertip', () => {
    expect(pickPointedCard(pointing, [card('under', 490, 640), card('far', 800, 300)], 'tip')?.key).toBe('under');
    expect(pickPointedCard(pointing, [card('far', 800, 300)], 'tip')).toBeNull();
  });

  test('tip: the smaller of two overlapping cards wins', () => {
    const big: PointableCard = { key: 'big', outline: { centerX: 485, centerY: 640, width: 300, height: 400, angle: 0 } };
    expect(pickPointedCard(pointing, [big, card('small', 485, 640)], 'tip')?.key).toBe('small');
  });

  test('ray: the first card along the finger, not one behind the hand', () => {
    const cards = [card('behind', 485, 950), card('second', 485, 260), card('first', 485, 470)];
    const result = pickPointedCard(pointing, cards, 'ray');
    expect(result?.key).toBe('first');
    expect(result?.aim?.y).toBeCloseTo(540);
  });

  test('ray: stops at three card lengths', () => {
    expect(pickPointedCard(pointing, [card('too-far', 485, -200)], 'ray')).toBeNull();
  });

  test('nearest: within one card length only', () => {
    expect(pickPointedCard(pointing, [card('a', 485, 560), card('b', 700, 662)], 'nearest')?.key).toBe('a');
    expect(pickPointedCard(pointing, [card('b', 800, 662)], 'nearest')).toBeNull();
  });
});

describe('PointHold', () => {
  test('fires once after the hold, latched until the finger moves on', () => {
    const hold = new PointHold(600, 300);
    expect(hold.update('a', 0)).toBeNull();
    expect(hold.update('a', 500)).toBeNull();
    expect(hold.update('a', 600)).toBe('a');
    expect(hold.update('a', 900)).toBeNull();
    expect(hold.update('b', 1000)).toBeNull();
    expect(hold.update('b', 1600)).toBe('b');
  });

  test('a short dropout keeps the hold, a long one resets it', () => {
    const hold = new PointHold(600, 300);
    hold.update('a', 0);
    hold.update(null, 200);
    expect(hold.update('a', 650)).toBe('a');
    hold.update(null, 900);
    expect(hold.progress(900)?.key).toBe('a');
    hold.update(null, 1400);
    expect(hold.progress(1400)).toBeNull();
  });

  test('rearm lets a fired card fire again on the next frame', () => {
    const hold = new PointHold(100);
    hold.update('a', 0);
    expect(hold.update('a', 100)).toBe('a');
    hold.rearm();
    expect(hold.update('a', 120)).toBe('a');
  });
});
