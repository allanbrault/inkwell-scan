/**
 * Pose-head decode and card-quad geometry: the pure half of the quad-warp
 * pipeline.
 *
 * Everything here works on plain numbers and typed arrays, with no TFJS and
 * no OpenCV, for two reasons. The detector worker imports it and must never
 * pull opencv-js into its bundle; and the workers cannot be imported by bun
 * tests (they register `self.onmessage` at module scope), so the geometry
 * that decides whether a card warps correctly has to live where a test can
 * reach it. `orderRectanglePoints` moved here verbatim from
 * opencv-card-processing.ts (which re-exports it) so the mask path and the
 * quad path share one ordering routine.
 *
 * Output layout of the TFJS artifact the worker actually loads (measured on
 * assets/models/set-e-pose-640, `kpt_shape: [4, 3]`, one class): a single
 * `output_0` of shape `[1, 17, 8400]` -- raw, pre-NMS, channels-first, the
 * same graph shape as the seg head's detection output. The ONNX export of
 * the same weights reports `[1, 300, 18]` with end-to-end NMS, but onnx2tf
 * does not preserve that, so the ONNX shape must not be trusted. After the
 * worker's transpose to `(8400, 17)` a row is: columns 0..3 box as
 * centre-form `cx, cy, w, h`; 4 the class score; 5..16 four keypoints as
 * `(x, y, confidence)`. There is no class-index column. Box and keypoint
 * x/y are in model-input pixels (0..imgsz), not normalised, and may fall
 * slightly outside the input for a card clipped by the frame. Because there
 * are 8400 anchors, NMS is required; the worker runs the seg branch's
 * transpose / xywh-to-corners / NMS on the pose output unchanged and only
 * reads keypoints out of the rows that survive, with `readPoseRow`.
 *
 * Verified on a real frame: the best anchor was xywh (366.1, 63.6, 20.9,
 * 35.7) at score 0.889 with keypoints (354.0, 47.7), (377.3, 47.4),
 * (377.7, 79.9), (355.0, 80.6); the box centre is that quad's centroid,
 * which is the sanity check that the column mapping is right.
 *
 * Two measured traps this module exists to absorb:
 *
 * 1. The first keypoint is not always the top-left corner. The four keypoints
 *    traverse the rectangle consistently, but the starting corner varies per
 *    instance (23 of 120 matched detections in the offline eval had a
 *    non-zero cyclic shift). The order is therefore recovered from geometry
 *    and the model's order is never trusted.
 * 2. Ultralytics zeroes the `xy` of any keypoint whose confidence is below
 *    0.5. After a coordinate shift that zero looks like a legitimate point,
 *    so a corner under that confidence makes the whole quad unusable: no
 *    quad is emitted, and the recognizer falls through instead of warping
 *    from a corner the model never saw.
 */

export interface Point2D {
  x: number;
  y: number;
}

/** Four corners ordered top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Point2D, Point2D, Point2D, Point2D];

/** Number of keypoints per detection (`kpt_shape: [4, 3]`). */
export const POSE_KEYPOINT_COUNT = 4;

/** Column of the first keypoint's x within a row: after box (4) and score (1). */
export const POSE_KEYPOINT_OFFSET = 5;

/**
 * Floats per output row (the channel dimension of `[1, 17, 8400]`): box (4)
 * + score (1) + 4 x (x, y, conf). No class-index column: the seg head's
 * layout with its 32 mask coefficients replaced by 12 keypoint values.
 */
export const POSE_ROW_STRIDE = POSE_KEYPOINT_OFFSET + POSE_KEYPOINT_COUNT * 3;

/**
 * Ultralytics' own visibility cut. Its Python post-processing zeroes the
 * coordinates of keypoints below it; the exported raw head (TFJS/ONNX
 * `[1, 17, 8400]`) does not, so a keypoint under it still has its predicted
 * position. The default corner cut; a profile can lower it
 * (`ScannerProfile.cornerMinConfidence`).
 */
export const POSE_KEYPOINT_MIN_CONFIDENCE = 0.5;

/**
 * The letterbox `preprocess` applied to a frame: the frame is scaled by
 * `scale*` and offset by `pad*` inside the model input. Inverting it maps a
 * model-input coordinate back onto the original frame.
 */
export interface LetterboxGeometry {
  scaleX: number;
  scaleY: number;
  padLeft: number;
  padTop: number;
}

/**
 * Inverse of the letterbox for one point: model-input pixels to original
 * frame pixels. Unclamped and unrounded; callers decide what to do with a
 * point outside the frame. This is the same arithmetic the seg path's
 * `mapBoxToOriginal` applies to each box edge.
 */
export function letterboxToOriginal(x: number, y: number, geometry: LetterboxGeometry): Point2D {
  return {
    x: (x - geometry.padLeft) / geometry.scaleX,
    y: (y - geometry.padTop) / geometry.scaleY,
  };
}

export interface PoseKeypoint extends Point2D {
  confidence: number;
}

export interface PoseRow {
  /**
   * Centre-form `cx, cy, w, h` in model-input pixels, exactly as the row
   * carries it. The worker never reads this field -- its bbox comes from the
   * tensor-side xywh-to-corners conversion shared with the seg head -- but
   * it is decoded so a test can check the box centre against the quad
   * centroid, which is what proves the column mapping.
   */
  box: [number, number, number, number];
  score: number;
  keypoints: PoseKeypoint[];
}

/**
 * Read one row out of a row-major `(N, POSE_ROW_STRIDE)` buffer: the
 * transposed output, or the NMS-surviving rows gathered out of it. `stride`
 * is the row width the caller observed on the tensor and must equal
 * `POSE_ROW_STRIDE`; anything else is a different export (the ONNX layout is
 * 18 wide, the seg head 37) and is refused rather than decoded into nonsense.
 */
export function readPoseRow(buffer: ArrayLike<number>, rowIndex: number, stride: number): PoseRow {
  if (stride !== POSE_ROW_STRIDE) {
    throw new Error(`Pose output row stride is ${stride}, expected ${POSE_ROW_STRIDE} (4 box + score + 4 keypoints x 3)`);
  }
  const base = rowIndex * stride;
  const keypoints: PoseKeypoint[] = [];
  for (let k = 0; k < POSE_KEYPOINT_COUNT; k++) {
    const at = base + POSE_KEYPOINT_OFFSET + k * 3;
    keypoints.push({ x: buffer[at], y: buffer[at + 1], confidence: buffer[at + 2] });
  }
  return {
    box: [buffer[base], buffer[base + 1], buffer[base + 2], buffer[base + 3]],
    score: buffer[base + 4],
    keypoints,
  };
}

/**
 * Order four corners as top-left, top-right, bottom-right, bottom-left from
 * their geometry alone (smallest x+y is top-left, largest is bottom-right,
 * smallest y-x is top-right, largest is bottom-left). Independent of the
 * input order, so any cyclic shift or reversal of the same four points
 * yields the same result. Returns the input unchanged when it is not four
 * points. For a strongly rotated rectangle two rules can pick the same
 * point; `quadFromPoseKeypoints` rejects that case, the mask path tolerates
 * it as it always has.
 */
export const orderRectanglePoints = (points: Point2D[]): Point2D[] => {
  if (points.length !== 4) {
    return points;
  }

  const sorted = points.slice();
  const sums = sorted.map((point) => point.x + point.y);
  const diffs = sorted.map((point) => point.y - point.x);

  const topLeftIndex = sums.indexOf(Math.min(...sums));
  const bottomRightIndex = sums.indexOf(Math.max(...sums));
  const topRightIndex = diffs.indexOf(Math.min(...diffs));
  const bottomLeftIndex = diffs.indexOf(Math.max(...diffs));

  return [
    sorted[topLeftIndex],
    sorted[topRightIndex],
    sorted[bottomRightIndex],
    sorted[bottomLeftIndex],
  ];
};

/**
 * Four finite, ordered, pairwise-distinct corners, or null. Distinctness is
 * checked on the ordered result: `orderRectanglePoints` can select the same
 * input point twice for a degenerate or heavily rotated quad, and a warp
 * from a repeated corner is a singular transform.
 */
export function toOrderedQuad(points: Point2D[]): Quad | null {
  if (points.length !== 4) return null;
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  }
  const ordered = orderRectanglePoints(points);
  if (new Set(ordered).size !== 4) return null;
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      if (ordered[i].x === ordered[j].x && ordered[i].y === ordered[j].y) return null;
    }
  }
  return [ordered[0], ordered[1], ordered[2], ordered[3]];
}

/**
 * Turn a detection's keypoints into a card quad in crop coordinates, or
 * null when the model did not actually see all four corners.
 *
 * - `geometry` is the letterbox that produced the model input; each corner
 *   is mapped back onto the original frame with `letterboxToOriginal`.
 * - `cropOrigin` is the top-left of the padded crop the detection's
 *   `imageData` was cut from, in original-frame pixels; the result is
 *   relative to it. Corners are not clamped to the crop: a card clipped by
 *   the frame has a real corner outside it, and a warp from the true corner
 *   (with the border replicated) beats a warp from a squashed one.
 * - Any keypoint under `minConfidence` (default `POSE_KEYPOINT_MIN_CONFIDENCE`)
 *   makes the quad null: the model is not sure it saw that corner.
 * - Order comes from `orderRectanglePoints`, never from keypoint index.
 * - `inferHiddenCorner` (an opt-in experiment) completes a quad with
 *   exactly ONE corner under the cut as the parallelogram of the other
 *   three: the keypoints traverse the card in a consistent cyclic order
 *   (trap 1 is only the starting corner), so the hidden one is
 *   `prev + next - opposite`. That is the usual case of a card partly under
 *   another one. Two hidden corners still give null.
 */
export function quadFromPoseKeypoints(
  keypoints: readonly PoseKeypoint[],
  geometry: LetterboxGeometry,
  cropOrigin: Point2D,
  minConfidence: number = POSE_KEYPOINT_MIN_CONFIDENCE,
  inferHiddenCorner = false,
): Quad | null {
  if (keypoints.length !== POSE_KEYPOINT_COUNT) return null;
  const cropPoints: Array<Point2D | null> = [];
  for (const keypoint of keypoints) {
    if (!(keypoint.confidence >= minConfidence)) {
      cropPoints.push(null);
      continue;
    }
    const original = letterboxToOriginal(keypoint.x, keypoint.y, geometry);
    cropPoints.push({ x: original.x - cropOrigin.x, y: original.y - cropOrigin.y });
  }
  const hidden = cropPoints.flatMap((point, index) => (point ? [] : [index]));
  if (hidden.length === 1 && inferHiddenCorner) {
    const k = hidden[0];
    const prev = cropPoints[(k + 3) % 4]!;
    const next = cropPoints[(k + 1) % 4]!;
    const opposite = cropPoints[(k + 2) % 4]!;
    cropPoints[k] = { x: prev.x + next.x - opposite.x, y: prev.y + next.y - opposite.y };
  } else if (hidden.length > 0) {
    return null;
  }
  return toOrderedQuad(cropPoints as Point2D[]);
}
