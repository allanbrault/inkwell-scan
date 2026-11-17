import { describe, expect, test } from 'bun:test'
import {
  boxCrop,
  cutRect,
  detectionBoxInCrop,
  detectionCropOrigin,
  portrait,
  rotate90ccw,
  truncatedBox,
  type RGBAImage,
} from './embedding-crop'
import type { BoundingBox } from './detection-types'

/** A frame whose red/green channels encode each pixel's own x / y. */
function codedFrame(width: number, height: number): RGBAImage {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      data[i] = x
      data[i + 1] = y
      data[i + 2] = (x * 7 + y * 13) & 0xff
      data[i + 3] = 255
    }
  }
  return { data, width, height }
}

/** detectorWorker.ts `cropPaddedRegion`, as it cuts `Detection.imageData`. */
function paddedCrop(frame: RGBAImage, bbox: BoundingBox): RGBAImage {
  const px = Math.floor(bbox.width * 0.1)
  const py = Math.floor(bbox.height * 0.1)
  const x = Math.max(0, bbox.x - px)
  const y = Math.max(0, bbox.y - py)
  return cutRect(frame, {
    x,
    y,
    width: Math.min(bbox.width + px * 2, frame.width - x),
    height: Math.min(bbox.height + py * 2, frame.height - y),
  })
}

const pixel = (image: RGBAImage, x: number, y: number) => {
  const i = (y * image.width + x) * 4
  return [image.data[i], image.data[i + 1], image.data[i + 2]]
}

describe('box crop geometry', () => {
  const frame = codedFrame(200, 150)

  test('the box comes back out of the padded crop exactly, inside the frame and at its edges', () => {
    const boxes: BoundingBox[] = [
      { x: 40, y: 30, width: 50, height: 70 }, // interior
      { x: 0, y: 0, width: 33, height: 41 }, // top-left edge: padding clamped
      { x: 3, y: 2, width: 40, height: 60 }, // padding partly clamped
      { x: 151, y: 99, width: 49, height: 51 }, // bottom-right edge
      { x: 120, y: 10, width: 70, height: 45 }, // landscape
    ]
    for (const bbox of boxes) {
      const detection = { bbox, imageData: paddedCrop(frame, bbox) }
      const rect = detectionBoxInCrop(detection)
      const origin = detectionCropOrigin(bbox)
      expect(rect).toEqual({ x: bbox.x - origin.x, y: bbox.y - origin.y, width: bbox.width, height: bbox.height })
      const cut = cutRect(detection.imageData, rect)
      // Every pixel is the frame's own pixel of the box.
      for (const [x, y] of [[0, 0], [bbox.width - 1, 0], [0, bbox.height - 1], [bbox.width - 1, bbox.height - 1], [7, 5]]) {
        expect(pixel(cut, x!, y!)).toEqual(pixel(frame, bbox.x + x!, bbox.y + y!))
      }
    }
  })

  test("truncation and clamping follow riftsight-vision's box_crop", () => {
    // x0 = int(max(0, x)), x1 = int(min(W, x + w)), slice [x0 : max(x0 + 1, x1)]
    expect(truncatedBox({ x: 10.7, y: 3.2, width: 20.6, height: 8.9 }, 100, 100)).toEqual({ x: 10, y: 3, width: 21, height: 9 })
    expect(truncatedBox({ x: -4.5, y: -1, width: 20, height: 10 }, 100, 100)).toEqual({ x: 0, y: 0, width: 15, height: 9 })
    expect(truncatedBox({ x: 90, y: 95, width: 30, height: 30 }, 100, 100)).toEqual({ x: 90, y: 95, width: 10, height: 5 })
    expect(truncatedBox({ x: 50.2, y: 50, width: 0.5, height: 0.1 }, 100, 100)).toEqual({ x: 50, y: 50, width: 1, height: 1 })
  })

  test('a skipCleaning detection is its own box', () => {
    const imageData = codedFrame(30, 40)
    expect(detectionBoxInCrop({ bbox: { x: 5, y: 5, width: 10, height: 10 }, imageData, skipCleaning: true }))
      .toEqual({ x: 0, y: 0, width: 30, height: 40 })
  })
})

describe('rotation', () => {
  // numpy: np.rot90([[1, 2, 3], [4, 5, 6]], 1) == [[3, 6], [2, 5], [1, 4]]
  const image: RGBAImage = {
    data: new Uint8ClampedArray([1, 2, 3, 4, 5, 6].flatMap((v) => [v, 0, 0, 255])),
    width: 3,
    height: 2,
  }

  test('rotate90ccw is numpy rot90(k=1)', () => {
    const r = rotate90ccw(image)
    expect([r.width, r.height]).toEqual([2, 3])
    expect(Array.from({ length: 6 }, (_, p) => r.data[p * 4])).toEqual([3, 6, 2, 5, 1, 4])
  })

  test('four turns are the identity', () => {
    const frame = codedFrame(17, 9)
    expect(rotate90ccw(rotate90ccw(rotate90ccw(rotate90ccw(frame))))).toEqual(frame)
  })

  test('portrait turns a landscape cut counter-clockwise and leaves the others', () => {
    expect(portrait(image)).toEqual(rotate90ccw(image))
    const tall = rotate90ccw(image)
    expect(portrait(tall)).toBe(tall)
    const square = codedFrame(4, 4)
    expect(portrait(square)).toBe(square)
  })

  test('boxCrop of a landscape box: the frame box turned, its top-right corner first', () => {
    const frame = codedFrame(200, 150)
    const bbox = { x: 100, y: 20, width: 60, height: 40 }
    const crop = boxCrop({ bbox, imageData: paddedCrop(frame, bbox) })
    expect([crop.width, crop.height]).toEqual([40, 60])
    expect(pixel(crop, 0, 0)).toEqual(pixel(frame, bbox.x + bbox.width - 1, bbox.y))
    expect(pixel(crop, 0, 59)).toEqual(pixel(frame, bbox.x, bbox.y))
    expect(pixel(crop, 39, 59)).toEqual(pixel(frame, bbox.x, bbox.y + bbox.height - 1))
  })
})
