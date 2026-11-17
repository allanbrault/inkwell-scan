/**
 * Pose-head quad geometry, on plain arrays: no TFJS, no OpenCV, no workers.
 * Pinned here: the row layout of the TFJS artifact the worker loads (`[1, 17, 8400]`, xywh box, score,
 * four keypoints, no class column -- not the ONNX export's `[1, 300, 18]`),
 * the two measured traps of the real export -- the per-instance cyclic shift
 * of the keypoint order, and the zeroed coordinates of a keypoint under 0.5
 * confidence -- and the letterbox inverse the detector applies to every box
 * and corner.
 */
import { describe, expect, test } from 'bun:test'
import {
  POSE_KEYPOINT_COUNT,
  POSE_KEYPOINT_MIN_CONFIDENCE,
  POSE_KEYPOINT_OFFSET,
  POSE_ROW_STRIDE,
  letterboxToOriginal,
  orderRectanglePoints,
  quadFromPoseKeypoints,
  readPoseRow,
  toOrderedQuad,
  type LetterboxGeometry,
  type Point2D,
  type PoseKeypoint,
} from './pose-quad'
import { orderRectanglePoints as orderFromOpenCvModule } from './opencv-card-processing'

/**
 * The exact letterbox `preprocess` in detectorWorker.ts computes for a frame:
 * uniform scale to fit, floor'd size, centred padding. Reproduced here so the
 * inverse is tested against the forward transform and not against itself.
 */
const letterboxFor = (sourceWidth: number, sourceHeight: number, model = 640): LetterboxGeometry => {
  const scale = Math.min(model / sourceWidth, model / sourceHeight)
  const resizedWidth = Math.max(1, Math.floor(sourceWidth * scale))
  const resizedHeight = Math.max(1, Math.floor(sourceHeight * scale))
  return {
    scaleX: resizedWidth / sourceWidth,
    scaleY: resizedHeight / sourceHeight,
    padLeft: Math.floor(Math.max(0, model - resizedWidth) / 2),
    padTop: Math.floor(Math.max(0, model - resizedHeight) / 2),
  }
}

const forward = (p: Point2D, g: LetterboxGeometry): Point2D => ({
  x: p.x * g.scaleX + g.padLeft,
  y: p.y * g.scaleY + g.padTop,
})

const identity: LetterboxGeometry = { scaleX: 1, scaleY: 1, padLeft: 0, padTop: 0 }
const origin: Point2D = { x: 0, y: 0 }

const kp = (x: number, y: number, confidence = 0.9): PoseKeypoint => ({ x, y, confidence })

// A card-shaped quad, slightly perspective-skewed, as the model would see it.
const TL = kp(100, 50)
const TR = kp(300, 60)
const BR = kp(310, 340)
const BL = kp(95, 330)

const expectCanonical = (quad: ReturnType<typeof quadFromPoseKeypoints>) => {
  expect(quad).not.toBeNull()
  expect(quad!.map(({ x, y }) => ({ x, y }))).toEqual([
    { x: TL.x, y: TL.y },
    { x: TR.x, y: TR.y },
    { x: BR.x, y: BR.y },
    { x: BL.x, y: BL.y },
  ])
}

/**
 * The best anchor of a real frame through assets/models/set-e-pose-640, as
 * one transposed row: xywh (366.1, 63.6, 20.9, 35.7), score 0.889, then the
 * four (x, y, conf) triples. Keypoint confidences were not part of the
 * measurement and are filled in above the cut.
 */
const MEASURED_ROW = [
  366.1, 63.6, 20.9, 35.7, 0.889,
  354.0, 47.7, 0.97,
  377.3, 47.4, 0.96,
  377.7, 79.9, 0.95,
  355.0, 80.6, 0.94,
]

describe('output layout constants', () => {
  test('one row is 4 box + score + 4 keypoints x 3 = 17 floats, keypoints from column 5', () => {
    expect(POSE_KEYPOINT_COUNT).toBe(4)
    expect(POSE_KEYPOINT_OFFSET).toBe(5)
    expect(POSE_ROW_STRIDE).toBe(17)
    expect(MEASURED_ROW).toHaveLength(POSE_ROW_STRIDE)
    // Ultralytics zeroes keypoint xy below 0.5; the cut must match theirs.
    expect(POSE_KEYPOINT_MIN_CONFIDENCE).toBe(0.5)
  })
})

describe('readPoseRow', () => {
  test('reads the xywh box, the score and the four (x, y, conf) triples of any row', () => {
    const rows = new Float32Array(3 * POSE_ROW_STRIDE)
    // Row 1 (rows 0 and 2 stay zero, like an anchor that saw nothing).
    rows.set([110, 170, 200, 300, 0.87, 210, 320, 0.99, 10, 320, 0.98, 10, 20, 0.97, 210, 20, 0.4], POSE_ROW_STRIDE)
    const row = readPoseRow(rows, 1, POSE_ROW_STRIDE)
    expect(row.box).toEqual([110, 170, 200, 300])
    expect(row.score).toBeCloseTo(0.87, 5)
    expect(row).not.toHaveProperty('classIndex')
    expect(row.keypoints).toHaveLength(4)
    expect(row.keypoints[0]).toEqual({ x: 210, y: 320, confidence: expect.closeTo(0.99, 5) })
    expect(row.keypoints[3]).toEqual({ x: 210, y: 20, confidence: expect.closeTo(0.4, 5) })
    const empty = readPoseRow(rows, 2, POSE_ROW_STRIDE)
    expect(empty.score).toBe(0)
    expect(empty.keypoints.every((k) => k.confidence === 0)).toBe(true)
  })

  test('on the measured row, the box centre is the centroid of the keypoints', () => {
    const row = readPoseRow(new Float32Array(MEASURED_ROW), 0, POSE_ROW_STRIDE)
    const [cx, cy, w, h] = row.box
    expect(row.score).toBeCloseTo(0.889, 5)
    const centroidX = row.keypoints.reduce((sum, k) => sum + k.x, 0) / 4
    const centroidY = row.keypoints.reduce((sum, k) => sum + k.y, 0) / 4
    expect(Math.abs(centroidX - cx)).toBeLessThan(0.5)
    expect(Math.abs(centroidY - cy)).toBeLessThan(0.5)
    // And the box is sized like the quad, which a corner-form reading would not be.
    expect(w).toBeCloseTo(20.9, 5)
    expect(h).toBeCloseTo(35.7, 5)
    expect(Math.abs(w - (377.7 - 354.0))).toBeLessThan(3)
    expect(Math.abs(h - (80.6 - 47.4))).toBeLessThan(3)
  })

  test('refuses a stride that is not the TFJS layout', () => {
    // The ONNX export's end-to-end layout (box, conf, class, keypoints) is 18 wide.
    expect(() => readPoseRow(new Float32Array(18), 0, 18)).toThrow(/stride is 18, expected 17/)
    // The seg head (box, score, 32 mask coefficients) is 37 wide.
    expect(() => readPoseRow(new Float32Array(37), 0, 37)).toThrow(/expected 17/)
  })
})

describe('letterboxToOriginal (the inverse of preprocess)', () => {
  test('16:9 frame: scale 0.5, no side padding, 140px top band', () => {
    const g = letterboxFor(1280, 720)
    expect(g).toEqual({ scaleX: 0.5, scaleY: 0.5, padLeft: 0, padTop: 140 })
    expect(letterboxToOriginal(320, 320, g)).toEqual({ x: 640, y: 360 })
    expect(letterboxToOriginal(0, 140, g)).toEqual({ x: 0, y: 0 })
    expect(letterboxToOriginal(640, 500, g)).toEqual({ x: 1280, y: 720 })
  })

  test('portrait frame: side padding, and the padded band maps to negative x', () => {
    const g = letterboxFor(720, 1280)
    expect(g).toEqual({ scaleX: 0.5, scaleY: 0.5, padLeft: 140, padTop: 0 })
    expect(letterboxToOriginal(140, 0, g)).toEqual({ x: 0, y: 0 })
    // A corner the model places in the grey band (card clipped by the frame)
    // comes back outside the frame, unclamped: that is the caller's decision.
    expect(letterboxToOriginal(100, 10, g)).toEqual({ x: -80, y: 20 })
  })

  test('round-trips through the forward transform for odd sizes (floor rounding)', () => {
    for (const [w, h] of [[1919, 1079], [333, 777], [640, 640], [4032, 3024]] as const) {
      const g = letterboxFor(w, h)
      for (const p of [{ x: 0, y: 0 }, { x: w, y: h }, { x: w * 0.37, y: h * 0.81 }]) {
        const back = letterboxToOriginal(forward(p, g).x, forward(p, g).y, g)
        expect(back.x).toBeCloseTo(p.x, 6)
        expect(back.y).toBeCloseTo(p.y, 6)
      }
    }
  })
})

describe('orderRectanglePoints', () => {
  test('is the one routine the mask path uses (re-exported, same reference)', () => {
    expect(orderFromOpenCvModule).toBe(orderRectanglePoints)
  })

  test('orders TL, TR, BR, BL from geometry whatever the input order', () => {
    const canonical = [TL, TR, BR, BL]
    const rotations = [0, 1, 2, 3].map((s) => [...canonical.slice(s), ...canonical.slice(0, s)])
    const reversed = rotations.map((r) => r.slice().reverse())
    for (const input of [...rotations, ...reversed]) {
      expect(orderRectanglePoints(input)).toEqual(canonical)
    }
  })

  test('returns the input untouched when it is not four points', () => {
    const three = [TL, TR, BR]
    expect(orderRectanglePoints(three)).toBe(three)
  })
})

describe('quadFromPoseKeypoints: keypoint order (measured trap 1)', () => {
  test('the measured row (already TL, TR, BR, BL) comes out unchanged', () => {
    const row = readPoseRow(new Float32Array(MEASURED_ROW), 0, POSE_ROW_STRIDE)
    const quad = quadFromPoseKeypoints(row.keypoints, identity, origin)
    expect(quad).not.toBeNull()
    quad!.forEach((p, i) => {
      expect(p.x).toBeCloseTo(row.keypoints[i].x, 4)
      expect(p.y).toBeCloseTo(row.keypoints[i].y, 4)
    })
  })

  test('the measured order BR, BL, TL, TR comes out canonical', () => {
    expectCanonical(quadFromPoseKeypoints([BR, BL, TL, TR], identity, origin))
  })

  test('every cyclic shift of the traversal comes out canonical', () => {
    const cycle = [TL, TR, BR, BL]
    for (let shift = 0; shift < 4; shift++) {
      const shifted = [...cycle.slice(shift), ...cycle.slice(0, shift)]
      expectCanonical(quadFromPoseKeypoints(shifted, identity, origin))
    }
  })

  test('a reversed (mirrored) traversal comes out canonical too', () => {
    expectCanonical(quadFromPoseKeypoints([TL, BL, BR, TR], identity, origin))
    expectCanonical(quadFromPoseKeypoints([BL, BR, TR, TL], identity, origin))
  })

  test('a card rotated ~30 degrees still yields four distinct corners in TL, TR, BR, BL', () => {
    const cx = 200
    const cy = 200
    const halfW = 60
    const halfH = 83.5
    const angle = (30 * Math.PI) / 180
    const rot = (x: number, y: number): PoseKeypoint => ({
      x: cx + x * Math.cos(angle) - y * Math.sin(angle),
      y: cy + x * Math.sin(angle) + y * Math.cos(angle),
      confidence: 0.9,
    })
    const corners = [rot(halfW, -halfH), rot(-halfW, -halfH), rot(-halfW, halfH), rot(halfW, halfH)]
    const quad = quadFromPoseKeypoints(corners, identity, origin)
    expect(quad).not.toBeNull()
    expect(new Set(quad!.map((p) => `${p.x},${p.y}`)).size).toBe(4)
    // Top-left has the smallest x+y, bottom-right the largest; TR is right of TL and BL is left of BR.
    const sum = (p: Point2D) => p.x + p.y
    expect(sum(quad![0])).toBeLessThan(sum(quad![1]))
    expect(sum(quad![0])).toBeLessThan(sum(quad![3]))
    expect(sum(quad![2])).toBeGreaterThan(sum(quad![1]))
    expect(sum(quad![2])).toBeGreaterThan(sum(quad![3]))
    expect(quad![1].x).toBeGreaterThan(quad![0].x)
    expect(quad![3].x).toBeLessThan(quad![2].x)
  })
})

describe('quadFromPoseKeypoints: low-confidence corners (measured trap 2)', () => {
  test('a corner under 0.5 with zeroed xy yields no quad, not a quad through (0, 0)', () => {
    const zeroed = kp(0, 0, 0.49) // what the export emits for an unseen corner
    expect(quadFromPoseKeypoints([TL, TR, BR, zeroed], identity, origin)).toBeNull()
    expect(quadFromPoseKeypoints([zeroed, BL, TL, TR], identity, origin)).toBeNull()
  })

  test('a corner under 0.5 is rejected even when its xy looks plausible', () => {
    expect(quadFromPoseKeypoints([TL, TR, BR, kp(BL.x, BL.y, 0.3)], identity, origin)).toBeNull()
  })

  test('exactly 0.5 is accepted; NaN or missing confidence is not', () => {
    expectCanonical(quadFromPoseKeypoints([TL, TR, BR, kp(BL.x, BL.y, 0.5)], identity, origin))
    expect(quadFromPoseKeypoints([TL, TR, BR, kp(BL.x, BL.y, Number.NaN)], identity, origin)).toBeNull()
  })

  test('the cut is a parameter, defaulting to the export cut', () => {
    const low = kp(BL.x, BL.y, 0.3)
    expect(quadFromPoseKeypoints([TL, TR, BR, low], identity, origin, 0.25)).not.toBeNull()
    expect(quadFromPoseKeypoints([TL, TR, BR, low], identity, origin)).toBeNull()
  })

  test('inferHiddenCorner completes one hidden corner as the parallelogram of the other three', () => {
    const zeroed = kp(0, 0, 0.1)
    const quad = quadFromPoseKeypoints([TR, BR, zeroed, TL], identity, origin, undefined, true)
    expect(quad).not.toBeNull()
    expect(quad![3]).toEqual({ x: TL.x + BR.x - TR.x, y: TL.y + BR.y - TR.y })
    expect(quad![0]).toEqual({ x: TL.x, y: TL.y })
  })

  test('inferHiddenCorner still gives up on two hidden corners', () => {
    const zeroed = kp(0, 0, 0.1)
    expect(quadFromPoseKeypoints([TL, zeroed, BR, zeroed], identity, origin, undefined, true)).toBeNull()
  })

  test('fewer or more than four keypoints yields no quad', () => {
    expect(quadFromPoseKeypoints([TL, TR, BR], identity, origin)).toBeNull()
    expect(quadFromPoseKeypoints([TL, TR, BR, BL, TL], identity, origin)).toBeNull()
  })
})

describe('quadFromPoseKeypoints: model space to crop space', () => {
  test('applies the letterbox inverse, then the crop offset, unclamped', () => {
    const g = letterboxFor(1280, 720) // scale 0.5, padTop 140
    const cropOrigin = { x: 50, y: 30 }
    // Corners in original-frame pixels, pushed through the forward letterbox.
    const frameCorners = [
      { x: 100, y: 80 },
      { x: 300, y: 84 },
      { x: 304, y: 400 },
      { x: 98, y: 396 },
    ]
    const modelCorners = frameCorners.map((p) => ({ ...forward(p, g), confidence: 0.9 }))
    // Hand the model's order shifted, as it really does.
    const quad = quadFromPoseKeypoints([modelCorners[2], modelCorners[3], modelCorners[0], modelCorners[1]], g, cropOrigin)
    expect(quad).not.toBeNull()
    const expected = frameCorners.map((p) => ({ x: p.x - cropOrigin.x, y: p.y - cropOrigin.y }))
    quad!.forEach((p, i) => {
      expect(p.x).toBeCloseTo(expected[i].x, 6)
      expect(p.y).toBeCloseTo(expected[i].y, 6)
    })
  })

  test('a corner outside the crop (card clipped by the frame) is kept, not clamped', () => {
    const quad = quadFromPoseKeypoints([TL, TR, BR, BL], identity, { x: 150, y: 100 })
    expect(quad).not.toBeNull()
    expect(quad![0]).toEqual({ x: -50, y: -50 })
  })
})

describe('toOrderedQuad', () => {
  test('rejects a repeated corner (singular warp) and non-finite coordinates', () => {
    expect(toOrderedQuad([TL, TR, BR, BR])).toBeNull()
    expect(toOrderedQuad([TL, TR, BR, { x: BR.x, y: BR.y }])).toBeNull()
    expect(toOrderedQuad([TL, TR, BR, { x: Number.NaN, y: 1 }])).toBeNull()
    expect(toOrderedQuad([TL, TR, BR, { x: 1, y: Number.POSITIVE_INFINITY }])).toBeNull()
  })

  test('rejects a 45-degree square, where the sum/diff rules pick one point twice', () => {
    // A diamond: TL and TR rules both land on the topmost point.
    expect(toOrderedQuad([{ x: 100, y: 0 }, { x: 200, y: 100 }, { x: 100, y: 200 }, { x: 0, y: 100 }])).toBeNull()
  })

  test('returns a fresh 4-tuple in canonical order', () => {
    const quad = toOrderedQuad([BL, TL, TR, BR])
    expect(quad).toEqual([TL, TR, BR, BL])
    expect(quad).toHaveLength(4)
  })
})
