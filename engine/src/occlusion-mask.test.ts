/**
 * Painting over what covering cards hide (occlusion-mask.ts).
 */
import { describe, expect, test } from 'bun:test'
import { coveredShare, paintOccluded } from './occlusion-mask'

// Bun has no ImageData; the module only needs the constructor and the fields.
globalThis.ImageData ??= class {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
} as unknown as typeof ImageData

/** A 20x20 image: the left half red, the right half blue. */
function halves(): ImageData {
  const data = new Uint8ClampedArray(20 * 20 * 4)
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 20; x++) {
      const i = (y * 20 + x) * 4
      data.set(x < 10 ? [200, 0, 0, 255] : [0, 0, 200, 255], i)
    }
  }
  return new ImageData(data, 20, 20)
}

const pixel = (image: ImageData, x: number, y: number) => [...image.data.subarray((y * 20 + x) * 4, (y * 20 + x) * 4 + 3)]
const card = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }]
const rightHalf = [{ x: 10, y: -5 }, { x: 25, y: -5 }, { x: 25, y: 25 }, { x: 10, y: 25 }]

describe('paintOccluded', () => {
  test('paints the covered part in the mean colour of what shows', () => {
    const out = paintOccluded(halves(), card, [rightHalf], 0)
    expect(pixel(out, 15, 10)).toEqual([200, 0, 0])   // was blue, covered: now the red that shows
    expect(pixel(out, 5, 10)).toEqual([200, 0, 0])    // uncovered: untouched
  })

  test('never modifies its input', () => {
    const image = halves()
    paintOccluded(image, card, [rightHalf], 0)
    expect(pixel(image, 15, 10)).toEqual([0, 0, 200])
  })

  test('returns the image itself when nothing covers it', () => {
    const image = halves()
    expect(paintOccluded(image, card, [])).toBe(image)
    expect(paintOccluded(image, card, [[{ x: 40, y: 40 }, { x: 50, y: 40 }, { x: 50, y: 50 }]])).toBe(image)
  })

  test('grows each occluder so a few pixels of corner error do not leave a sliver', () => {
    // Shifted one pixel right, the occluder misses column 9 unless it grows.
    const shifted = rightHalf.map((p) => ({ x: p.x + 1, y: p.y }))
    const image = halves()
    image.data.set([0, 200, 0, 255], (10 * 20 + 10) * 4)   // a green pixel of "the card on top"
    expect(pixel(paintOccluded(image, card, [shifted], 0), 10, 10)).toEqual([0, 200, 0])
    expect(pixel(paintOccluded(image, card, [shifted], 2), 10, 10)).not.toEqual([0, 200, 0])
  })
})

describe('coveredShare', () => {
  test('measures how much of a quad another one covers', () => {
    expect(coveredShare(card, rightHalf)).toBeCloseTo(0.5, 1)
    expect(coveredShare(card, card)).toBe(1)
    expect(coveredShare(card, [{ x: 30, y: 30 }, { x: 40, y: 30 }, { x: 40, y: 40 }, { x: 30, y: 40 }])).toBe(0)
  })
})
