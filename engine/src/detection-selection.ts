/**
 * Which YOLO detection the scanner is "aiming at".
 *
 * The original scanner (its "closest detection") asked a
 * single yes/no question: does a bbox contain the exact video centre pixel? If
 * yes, the highest-scoring covering box wins; if no, nothing is recognized and
 * nothing is painted. That works when a human holds one card up to a phone
 * camera — the card swallows the centre pixel — but it is a knife edge: a card
 * whose edge stops 30px short of the centre is treated exactly like a card in
 * the far corner of the frame. Recorded gameplay footage (and any hands-free
 * setup where the card sits slightly off-axis) therefore produces a permanent
 * "detections streaming, nothing selected, nothing painted" state.
 *
 * This module keeps the legacy rule as the primary rule and adds the fallback
 * the legacy rule always implied by its own name ("closest detection"):
 *
 *   1. Boxes covering the centre point  -> highest score wins  (legacy, exact).
 *   2. Otherwise the box nearest the centre, where "near" is measured as the
 *      centre point's distance to the bbox *edge* (0 when inside) normalized by
 *      the bbox diagonal, and only boxes within NEAR_CENTER_MAX_DISTANCE of a
 *      diagonal qualify. Ties (identical distance) fall back to the higher
 *      score, so the rule degrades to the legacy one whenever both apply.
 *
 * Normalizing by the bbox diagonal — the same idiom useDetector already uses to
 * match detections across frames (`centerDist < 0.5`) — makes the threshold
 * resolution- and zoom-independent: it means "the crosshair is within half a
 * card of this card", whether the card is 100px or 1000px wide.
 */
import type { BoundingBox, Detection } from './detection-types';

/**
 * How far the frame centre may sit outside a bbox, in bbox-diagonals, before
 * the detection stops counting as "the one being aimed at". Shares the 0.5
 * value with useDetector's cross-frame centre-distance matcher.
 */
export const NEAR_CENTER_MAX_DISTANCE = 0.5;

/** Shortest distance from a point to a box; 0 when the point is inside it. */
export function pointDistanceToBox(x: number, y: number, bbox: BoundingBox): number {
  const dx = Math.max(bbox.x - x, 0, x - (bbox.x + bbox.width));
  const dy = Math.max(bbox.y - y, 0, y - (bbox.y + bbox.height));
  return Math.hypot(dx, dy);
}

export interface CenterCandidate<T extends { bbox: BoundingBox; score: number }> {
  detection: T;
  /** Pixel distance from the frame centre to the bbox (0 when it covers it). */
  distance: number;
  /** `distance` expressed in bbox diagonals. */
  normalizedDistance: number;
}

/**
 * Ranks detections by "is this what the camera is pointed at", nearest first.
 * Exported for tests and the debug panel; callers normally want
 * {@link selectCenterDetection}.
 */
export function rankDetectionsByCenter<T extends { bbox: BoundingBox; score: number }>(
  detections: readonly T[],
  frameWidth: number,
  frameHeight: number,
): CenterCandidate<T>[] {
  if (!frameWidth || !frameHeight) return [];

  const centerX = frameWidth / 2;
  const centerY = frameHeight / 2;

  return detections
    .map((detection) => {
      const { bbox } = detection;
      const diagonal = Math.hypot(bbox.width, bbox.height);
      const distance = pointDistanceToBox(centerX, centerY, bbox);
      return {
        detection,
        distance,
        normalizedDistance: diagonal > 0 ? distance / diagonal : Number.POSITIVE_INFINITY,
      };
    })
    .sort((a, b) => a.distance - b.distance || b.detection.score - a.detection.score);
}

/**
 * The single detection the scanner should recognize and outline, or null when
 * nothing is close enough to the centre to count as aimed at.
 */
export function selectCenterDetection<T extends { bbox: BoundingBox; score: number }>(
  detections: readonly T[],
  frameWidth: number,
  frameHeight: number,
  maxNormalizedDistance: number = NEAR_CENTER_MAX_DISTANCE,
): T | null {
  const ranked = rankDetectionsByCenter(detections, frameWidth, frameHeight);
  if (ranked.length === 0) return null;

  const best = ranked[0];
  if (best.distance > 0 && best.normalizedDistance > maxNormalizedDistance) return null;
  return best.detection;
}

/** Convenience wrapper returning the legacy array shape (0 or 1 detection). */
export function selectCenterDetections(
  detections: readonly Detection[],
  frameWidth: number,
  frameHeight: number,
): Detection[] {
  const selected = selectCenterDetection(detections, frameWidth, frameHeight);
  return selected ? [selected] : [];
}
