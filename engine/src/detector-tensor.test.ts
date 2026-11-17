import { describe, expect, it } from 'bun:test'
import * as tf from '@tensorflow/tfjs'
import { anchorsToCorners, decodeMasks, denormalizeAnchors, letterboxInput, nonMaxSuppression } from './detector-tensor'

function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

function expectClose(actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance: number): void {
  expect(actual.length).toBe(expected.length)
  let worst = 0
  for (let index = 0; index < actual.length; index += 1) {
    worst = Math.max(worst, Math.abs(actual[index]! - expected[index]!))
  }
  expect(worst).toBeLessThan(tolerance)
}

describe('letterboxInput', () => {
  for (const [width, height] of [
    [1920, 1080],
    [333, 777],
    [64, 64],
  ] as const) {
    it(`matches the tf resize, pad and scale for ${width}x${height}`, async () => {
      await tf.setBackend('cpu')
      const random = seeded(width + height)
      const rgba = new Uint8ClampedArray(width * height * 4)
      for (let index = 0; index < rgba.length; index += 1) rgba[index] = Math.floor(random() * 256)
      const out = letterboxInput(rgba, width, height, 64, 64)

      const rgb = new Int32Array(width * height * 3)
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        for (let channel = 0; channel < 3; channel += 1) rgb[pixel * 3 + channel] = rgba[pixel * 4 + channel]!
      }
      const scale = Math.min(64 / width, 64 / height)
      const resizedWidth = Math.max(1, Math.floor(width * scale))
      const resizedHeight = Math.max(1, Math.floor(height * scale))
      const padX = 64 - resizedWidth
      const padY = 64 - resizedHeight
      const left = Math.floor(padX / 2)
      const top = Math.floor(padY / 2)
      const expected = tf.tidy(() =>
        tf.image
          .resizeBilinear(tf.tensor3d(rgb, [height, width, 3], 'int32'), [resizedHeight, resizedWidth])
          .pad([
            [top, padY - top],
            [left, padX - left],
            [0, 0],
          ])
          .div(255)
          .transpose([2, 0, 1]),
      )
      expectClose(out.data, expected.dataSync(), 1e-3)
      expected.dispose()
      expect([out.padLeft, out.padTop]).toEqual([left, top])
      expect(out.scaleX).toBeCloseTo(resizedWidth / width)
      expect(out.scaleY).toBeCloseTo(resizedHeight / height)
    })
  }
})

describe('denormalizeAnchors', () => {
  it('scales a pose row box and keypoint coordinates, never scores or visibilities', () => {
    const row = [0.5, 0.25, 0.1, 0.2, 0.9, 0.1, 0.2, 0.8, 0.3, 0.4, 0.7, 0.5, 0.6, 0.6, 0.7, 0.8, 0.5]
    const anchors = new Float32Array(row)
    denormalizeAnchors(anchors, 17, 1, 'pose', 640, 320)
    expectClose(anchors, [320, 80, 64, 64, 0.9, 64, 64, 0.8, 192, 128, 0.7, 320, 192, 0.6, 448, 256, 0.5], 1e-3)
  })

  it('leaves a seg row mask coefficients alone', () => {
    const anchors = new Float32Array([0.5, 0.5, 0.5, 0.5, 0.9, 0.3, 0.4])
    denormalizeAnchors(anchors, 7, 1, 'seg', 640, 640)
    expectClose(anchors, [320, 320, 320, 320, 0.9, 0.3, 0.4], 1e-3)
  })
})

describe('anchorsToCorners and nonMaxSuppression', () => {
  it('matches tf.image.nonMaxSuppressionAsync on overlapping anchors', async () => {
    await tf.setBackend('cpu')
    const random = seeded(7)
    const count = 400
    const anchors = new Float32Array(count * 4)
    const scores = new Float32Array(count)
    for (let index = 0; index < count; index += 1) {
      anchors[index] = random() * 300
      anchors[count + index] = random() * 300
      anchors[2 * count + index] = 20 + random() * 80
      anchors[3 * count + index] = 20 + random() * 80
      scores[index] = random()
    }
    const corners = anchorsToCorners(anchors, count)
    const ours = nonMaxSuppression(corners, scores, 40, 0.45, 0.2)
    const theirs = await tf.image.nonMaxSuppressionAsync(tf.tensor2d(corners, [count, 4]), tf.tensor1d(scores), 40, 0.45, 0.2)
    expect(ours).toEqual(Array.from(theirs.dataSync()))
    theirs.dispose()
  })
})

describe('decodeMasks', () => {
  it('matches matMul, sigmoid and an aligned-corners resize', async () => {
    await tf.setBackend('cpu')
    const random = seeded(11)
    const [channels, height, width, count, targetHeight, targetWidth] = [8, 20, 30, 3, 60, 60] as const
    const protos = new Float32Array(channels * height * width).map(() => random() * 4 - 2)
    const coefficients = new Float32Array(count * channels).map(() => random() * 2 - 1)
    const ours = decodeMasks(coefficients, count, protos, channels, height, width, targetHeight, targetWidth)
    const expected = tf.tidy(() =>
      tf.image
        .resizeBilinear(
          tf
            .sigmoid(
              tf.tensor2d(coefficients, [count, channels]).matMul(tf.tensor2d(protos, [channels, height * width])).reshape([count, height, width]),
            )
            .expandDims(-1) as tf.Tensor4D,
          [targetHeight, targetWidth],
          true,
        )
        .squeeze(),
    )
    expectClose(ours, expected.dataSync(), 1e-3)
    expected.dispose()
  })
})
