/**
 * The learned recognizer's 'box' crop (embedding-bank.ts `cropMode`): the
 * detection's axis-aligned box cut out of the frame, turned portrait, and
 * squashed to the 240x334 card -- no corners, no perspective warp.
 *
 * It replicates riftsight-vision's `box_crop` + `to_card`
 * (https://github.com/ryangswe/riftsight-vision, Apache-2.0) step for step:
 *
 *   1. the box, truncated to whole pixels and clamped to the frame:
 *      x0 = trunc(max(0, x)), x1 = trunc(min(W, x + w)), at least 1 px wide
 *      (same for y);
 *   2. a landscape cut (wider than tall) turned 90 degrees counter-clockwise
 *      (numpy `rot90(k=1)`);
 *   3. resized to 240x334 with INTER_LINEAR (the worker, OpenCV), then to the
 *      model input exactly as the quad warp is.
 *
 * The quarter-turn retry looks at the portrait cut turned once more
 * (`rotate90ccw` of step 2's output) and at both their 180s: perspective makes
 * an upright card on a table look wider than tall, and step 2 then turns it
 * sideways.
 *
 * Pure pixel copies, so this file is DOM- and OpenCV-free and tested as is;
 * the native ports are the same arithmetic.
 */
import type { BoundingBox } from './detection-types'

export interface RGBAImage {
  data: Uint8ClampedArray
  width: number
  height: number
}

/** A rectangle in whole pixels, inside the image it was computed for. */
export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Top-left of a detection's crop (`Detection.imageData`) in frame pixels:
 * detectorWorker.ts `cropPaddedRegion`, 10% of the box per side, clamped at
 * the frame edge.
 */
export function detectionCropOrigin(bbox: BoundingBox): { x: number; y: number } {
  return {
    x: Math.max(0, bbox.x - Math.floor(bbox.width * 0.1)),
    y: Math.max(0, bbox.y - Math.floor(bbox.height * 0.1)),
  }
}

/** riftsight-vision `box_crop`'s rectangle: `box` truncated and clamped to a `width` x `height` image. */
export function truncatedBox(box: BoundingBox, width: number, height: number): PixelRect {
  const x0 = Math.trunc(Math.max(0, box.x))
  const y0 = Math.trunc(Math.max(0, box.y))
  const x1 = Math.trunc(Math.min(width, box.x + box.width))
  const y1 = Math.trunc(Math.min(height, box.y + box.height))
  // numpy slicing clamps an end past the array; the start is already inside unless the box is.
  const sx = Math.min(x0, Math.max(0, width - 1))
  const sy = Math.min(y0, Math.max(0, height - 1))
  return {
    x: sx,
    y: sy,
    width: Math.min(width, Math.max(sx + 1, x1)) - sx,
    height: Math.min(height, Math.max(sy + 1, y1)) - sy,
  }
}

/**
 * The detection's box in its own crop's pixels. The detector cut `imageData`
 * around `bbox` (frame pixels), so the box is `bbox` minus the crop origin;
 * truncating in frame pixels first keeps the rounding `box_crop`'s (the
 * origin is whole pixels). A `skipCleaning` detection (a scanner's fixed
 * capture box) IS its box: the whole image.
 */
export function detectionBoxInCrop(detection: {
  bbox: BoundingBox
  imageData: { width: number; height: number }
  skipCleaning?: boolean
}): PixelRect {
  const { width, height } = detection.imageData
  if (detection.skipCleaning) return { x: 0, y: 0, width, height }
  const origin = detectionCropOrigin(detection.bbox)
  const x0 = Math.trunc(Math.max(0, detection.bbox.x))
  const y0 = Math.trunc(Math.max(0, detection.bbox.y))
  const x1 = Math.trunc(detection.bbox.x + detection.bbox.width)
  const y1 = Math.trunc(detection.bbox.y + detection.bbox.height)
  return truncatedBox({ x: x0 - origin.x, y: y0 - origin.y, width: x1 - x0, height: y1 - y0 }, width, height)
}

/** Copy of `rect` out of `image` (RGBA). */
export function cutRect(image: RGBAImage, rect: PixelRect): RGBAImage {
  const data = new Uint8ClampedArray(rect.width * rect.height * 4)
  for (let row = 0; row < rect.height; row++) {
    const from = ((rect.y + row) * image.width + rect.x) * 4
    data.set(image.data.subarray(from, from + rect.width * 4), row * rect.width * 4)
  }
  return { data, width: rect.width, height: rect.height }
}

/** 90 degrees counter-clockwise (numpy `rot90(k=1)`, OpenCV `ROTATE_90_COUNTERCLOCKWISE`). */
export function rotate90ccw(image: RGBAImage): RGBAImage {
  const { width: w, height: h } = image
  const data = new Uint8ClampedArray(w * h * 4)
  // out is h wide and w tall; out[r][c] = in[c][w - 1 - r].
  for (let r = 0; r < w; r++) {
    for (let c = 0; c < h; c++) {
      const from = (c * w + (w - 1 - r)) * 4
      const to = (r * h + c) * 4
      data[to] = image.data[from]!
      data[to + 1] = image.data[from + 1]!
      data[to + 2] = image.data[from + 2]!
      data[to + 3] = image.data[from + 3]!
    }
  }
  return { data, width: h, height: w }
}

/** Step 2: a landscape cut turned portrait (counter-clockwise); a portrait or square one as is. */
export function portrait(image: RGBAImage): RGBAImage {
  return image.width > image.height ? rotate90ccw(image) : image
}

/** Steps 1 and 2 for a detection: its box, cut from its crop and turned portrait. */
export function boxCrop(detection: {
  bbox: BoundingBox
  imageData: RGBAImage
  skipCleaning?: boolean
}): RGBAImage {
  return portrait(cutRect(detection.imageData, detectionBoxInCrop(detection)))
}
