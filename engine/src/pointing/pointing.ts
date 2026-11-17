/**
 * "Assign on point": which card is a finger pointing at?
 *
 * Pure geometry, no model and no DOM. Every hand backend (pointer-models.ts)
 * normalizes its output to 21 MediaPipe-ordered landmarks in frame pixels, so
 * the pose check, the card picking and the hold timer below are the same
 * whatever model produced the hand — which is what makes the models
 * comparable against the same footage.
 *
 * Landmark order (MediaPipe Hands): 0 wrist; thumb 1-4; index 5 MCP, 6 PIP,
 * 7 DIP, 8 TIP; middle 9-12; ring 13-16; pinky 17-20.
 */
import type { OrientedBox, Point } from '../detection-types';

export const INDEX_MCP = 5;
export const INDEX_PIP = 6;
export const INDEX_TIP = 8;

/** MediaPipe Hands' skeleton, for the overlays. */
export const HAND_CONNECTIONS: readonly (readonly [number, number])[] = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
];

export interface TrackedHand {
  /** 21 landmarks in frame pixels (the capture's native resolution). */
  landmarks: Point[];
  score: number;
  /** Set only by the Gesture Recognizer backend (its canned classifier). */
  gesture?: { name: string; score: number };
}

/** A card on the table the finger can point at. */
export interface PointableCard {
  /** The detection id: stable across frames, unlike the recognized card id. */
  key: string;
  outline: OrientedBox;
}

export type PointerLogicId = 'tip' | 'ray' | 'nearest';

export interface PointerLogic {
  id: PointerLogicId;
  label: string;
  description: string;
}

export const POINTER_LOGICS: readonly PointerLogic[] = [
  {
    id: 'ray',
    label: 'Finger ray',
    description: 'Extends the index finger and takes the first card it crosses, up to three cards away.',
  },
  {
    id: 'tip',
    label: 'Fingertip on card',
    description: 'The card under the index fingertip. Touch or hover the card.',
  },
  {
    id: 'nearest',
    label: 'Nearest to fingertip',
    description: 'The card whose center is closest to the fingertip, within one card length.',
  },
];

export const DEFAULT_POINTER_LOGIC: PointerLogicId = 'ray';

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Chord over path: 1 for a straight finger, lower as it curls. */
function straightness(lm: Point[], base: number): number {
  const path = dist(lm[base], lm[base + 1]) + dist(lm[base + 1], lm[base + 2]) + dist(lm[base + 2], lm[base + 3]);
  return path > 0 ? dist(lm[base], lm[base + 3]) / path : 0;
}

/**
 * Index extended, middle folded, and the ring or pinky folded. 2D only, so
 * it works from a top-down camera where the palm faces the table: a folded
 * finger's tip comes back toward the wrist, an extended one keeps its chord.
 * A finger pointing straight down at the table foreshortens and reads as
 * folded, which is the right answer for the other three fingers anyway.
 */
export function isPointingPose(hand: TrackedHand): boolean {
  const lm = hand.landmarks;
  if (lm.length < 21) return false;
  const wrist = lm[0];
  const indexStraight = straightness(lm, INDEX_MCP) > 0.85;
  const indexOut = dist(wrist, lm[INDEX_TIP]) > dist(wrist, lm[INDEX_PIP]) * 1.15;
  if (!indexStraight || !indexOut) return false;
  const indexLength = dist(lm[INDEX_MCP], lm[INDEX_TIP]);
  const folded: boolean[] = [];
  for (const base of [9, 13, 17]) {
    const tip = lm[base + 3];
    const pip = lm[base + 1];
    const curled = dist(wrist, tip) < dist(wrist, pip) * 1.1 || straightness(lm, base) < 0.75;
    // A finger much shorter on screen than the index is folded under the
    // palm, whatever its own joints say.
    folded.push(curled || dist(lm[base], tip) < indexLength * 0.55);
  }
  // The middle finger must be down (that is what tells a point from a V); the
  // ring and pinky are often half-open in a relaxed point, so one is enough.
  return folded[0] && (folded[1] || folded[2]);
}

export type FingerState = 'up' | 'down' | 'unsure';

/**
 * Index, middle, ring and pinky, each read as up, down or unsure (the thumb is
 * ignored: it is the finger a top-down camera reads worst). The gap between
 * the two thresholds is deliberate: a half-bent finger matches no gesture
 * rather than flickering between two.
 */
export function fingerStates(hand: TrackedHand): FingerState[] {
  const lm = hand.landmarks;
  if (lm.length < 21) return ['unsure', 'unsure', 'unsure', 'unsure'];
  const wrist = lm[0];
  // Wrist to middle knuckle: a straight finger is about this long on screen.
  const palm = dist(wrist, lm[9]);
  return [INDEX_MCP, 9, 13, 17].map((base) => {
    const tip = lm[base + 3];
    const pip = lm[base + 1];
    const reach = dist(wrist, tip) / Math.max(dist(wrist, pip), 1e-6);
    const bend = straightness(lm, base);
    if (bend > 0.8 && reach > 1.15 && dist(lm[base], tip) > palm * 0.5) return 'up';
    if (reach < 1.1 || bend < 0.75 || dist(lm[base], tip) < palm * 0.45) return 'down';
    return 'unsure';
  });
}

export type ClearGestureId = 'off' | 'open' | 'two' | 'three' | 'fist';

export interface ClearGesture {
  id: ClearGestureId;
  label: string;
  description: string;
  /** Index, middle, ring, pinky; null for 'off'. */
  fingers: readonly ['up' | 'down', 'up' | 'down', 'up' | 'down', 'up' | 'down'] | null;
  /** The Gesture Recognizer class that means the same thing, when it has one. */
  classifier?: string;
}

export const CLEAR_GESTURES: readonly ClearGesture[] = [
  {
    id: 'open',
    label: 'Open hand',
    description: 'All four fingers straight.',
    fingers: ['up', 'up', 'up', 'up'],
    classifier: 'Open_Palm',
  },
  {
    id: 'two',
    label: 'Two fingers',
    description: 'Index and middle up, the others folded.',
    fingers: ['up', 'up', 'down', 'down'],
    classifier: 'Victory',
  },
  {
    id: 'three',
    label: 'Three fingers',
    description: 'Index, middle and ring up, the pinky folded.',
    fingers: ['up', 'up', 'up', 'down'],
  },
  {
    id: 'fist',
    label: 'Fist',
    description: 'Every finger folded. A hand grabbing a card looks like this too, so it misfires more.',
    fingers: ['down', 'down', 'down', 'down'],
    classifier: 'Closed_Fist',
  },
  {
    id: 'off',
    label: 'Off',
    description: 'No gesture clears the destination.',
    fingers: null,
  },
];

export const DEFAULT_CLEAR_GESTURE: ClearGestureId = 'open';

export function resolveClearGesture(id: string | null | undefined): ClearGestureId {
  return CLEAR_GESTURES.some((gesture) => gesture.id === id) ? (id as ClearGestureId) : DEFAULT_CLEAR_GESTURE;
}

/**
 * Whether a hand shows the given clear gesture. With the Gesture Recognizer,
 * its trained class decides when one exists; otherwise every finger must be
 * clearly in the expected state.
 */
export function matchesClearGesture(hand: TrackedHand, id: ClearGestureId): boolean {
  const gesture = CLEAR_GESTURES.find((item) => item.id === id);
  if (!gesture?.fingers) return false;
  if (hand.gesture && gesture.classifier) {
    return hand.gesture.name === gesture.classifier && hand.gesture.score >= 0.5;
  }
  const states = fingerStates(hand);
  return gesture.fingers.every((expected, index) => states[index] === expected);
}

/** The pose gate. The Gesture Recognizer brings its own classifier. */
export function handIsPointing(hand: TrackedHand): boolean {
  if (hand.gesture) return hand.gesture.name === 'Pointing_Up' && hand.gesture.score >= 0.5;
  return isPointingPose(hand);
}

/** Point in the box's local frame (x along width, y along height). */
function toLocal(box: OrientedBox, point: Point): Point {
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const dx = point.x - box.centerX;
  const dy = point.y - box.centerY;
  return { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
}

export function pointInBox(box: OrientedBox, point: Point, margin = 0): boolean {
  const local = toLocal(box, point);
  return Math.abs(local.x) <= box.width / 2 + margin && Math.abs(local.y) <= box.height / 2 + margin;
}

/**
 * Distance along the ray (origin + t * unit direction, t >= 0) to where it
 * enters the box, 0 when the origin is already inside; null when it misses.
 * Slab test in the box's local frame.
 */
export function rayHitBox(box: OrientedBox, origin: Point, direction: Point): number | null {
  const o = toLocal(box, origin);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const d = { x: direction.x * cos + direction.y * sin, y: -direction.x * sin + direction.y * cos };
  let tMin = 0;
  let tMax = Infinity;
  for (const [p, v, half] of [
    [o.x, d.x, box.width / 2],
    [o.y, d.y, box.height / 2],
  ] as const) {
    if (Math.abs(v) < 1e-9) {
      if (Math.abs(p) > half) return null;
      continue;
    }
    let t1 = (-half - p) / v;
    let t2 = (half - p) / v;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) return null;
  }
  return tMin;
}

export interface PointingResult {
  key: string;
  /** Where the finger is, and (for the ray) where it lands; frame pixels. */
  tip: Point;
  aim?: Point;
}

const medianCardLength = (cards: PointableCard[]) => {
  const lengths = cards.map((card) => Math.max(card.outline.width, card.outline.height)).sort((a, b) => a - b);
  return lengths[Math.floor(lengths.length / 2)] ?? 0;
};

/** The card one hand points at under the given logic, or null. */
export function pickPointedCard(
  hand: TrackedHand,
  cards: PointableCard[],
  logic: PointerLogicId,
): PointingResult | null {
  const lm = hand.landmarks;
  if (lm.length < 21 || cards.length === 0) return null;
  const tip = lm[INDEX_TIP];
  const cardLength = medianCardLength(cards);

  if (logic === 'tip') {
    // A small margin: the fingertip landmark sits on the pad, and a finger
    // resting on a card's edge is pointing at that card.
    const margin = cardLength * 0.04;
    let best: PointableCard | null = null;
    let bestArea = Infinity;
    for (const card of cards) {
      if (!pointInBox(card.outline, tip, margin)) continue;
      // Overlapping cards: the smaller one is the one on top more often than not.
      const area = card.outline.width * card.outline.height;
      if (area < bestArea) {
        best = card;
        bestArea = area;
      }
    }
    return best ? { key: best.key, tip } : null;
  }

  if (logic === 'nearest') {
    let best: PointableCard | null = null;
    let bestDistance = cardLength;
    for (const card of cards) {
      const d = dist(tip, { x: card.outline.centerX, y: card.outline.centerY });
      if (d < bestDistance) {
        best = card;
        bestDistance = d;
      }
    }
    return best ? { key: best.key, tip } : null;
  }

  // Ray: from the PIP joint (so a fingertip already on a card counts) along
  // the finger's MCP->TIP direction, the most stable axis the model gives.
  const base = lm[INDEX_MCP];
  const length = dist(base, tip);
  if (length < 1) return null;
  const direction = { x: (tip.x - base.x) / length, y: (tip.y - base.y) / length };
  const origin = lm[INDEX_PIP];
  const maxDistance = dist(origin, tip) + cardLength * 3;
  let best: PointableCard | null = null;
  let bestT = maxDistance;
  for (const card of cards) {
    const t = rayHitBox(card.outline, origin, direction);
    if (t !== null && t <= bestT) {
      best = card;
      bestT = t;
    }
  }
  if (!best) return null;
  const aim = { x: origin.x + direction.x * bestT, y: origin.y + direction.y * bestT };
  return { key: best.key, tip, aim };
}

/**
 * Hold-to-assign. A card fires once the same card has been pointed at for
 * `holdMs`; it then stays latched (no repeat) until the finger moves to a
 * different card or away for longer than `graceMs`. The grace also bridges
 * single frames where the model loses the hand, which happen constantly with
 * a hand over a busy table.
 */
export class PointHold {
  private key: string | null = null;
  private since = 0;
  private lastSeen = 0;
  private fired = false;

  constructor(
    public holdMs: number,
    private readonly graceMs = 300,
  ) {}

  /** Feed one observation. Returns the key the moment its hold completes. */
  update(key: string | null, now: number): string | null {
    if (key === null) {
      if (this.key !== null && now - this.lastSeen > this.graceMs) this.reset();
      return null;
    }
    if (key !== this.key) {
      this.key = key;
      this.since = now;
      this.fired = false;
    }
    this.lastSeen = now;
    if (!this.fired && now - this.since >= this.holdMs) {
      this.fired = true;
      return key;
    }
    return null;
  }

  /** The card being held and how far along it is (0..1), for the overlay. */
  progress(now: number): { key: string; progress: number; fired: boolean } | null {
    if (this.key === null) return null;
    const progress = this.holdMs <= 0 ? 1 : Math.min(1, (now - this.since) / this.holdMs);
    return { key: this.key, progress, fired: this.fired };
  }

  /** Allow the held card to fire again (e.g. it was pointed at but not yet recognized). */
  rearm(): void {
    this.fired = false;
  }

  reset(): void {
    this.key = null;
    this.fired = false;
  }
}
