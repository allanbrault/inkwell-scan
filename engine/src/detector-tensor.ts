/**
 * The detector's tensor work around the model: letterboxing a frame into the
 * input, and turning the anchors into NMS survivors and masks. Pure typed-array
 * code, so a worker needs no tensor library for it. detector-tensor.test.ts
 * holds each function to TensorFlow.js's output, the code this replaced.
 */

export interface LetterboxedInput {
  /** `[3, height, width]`, RGB in [0, 1], zero padded. */
  data: Float32Array
  scaleX: number
  scaleY: number
  padLeft: number
  padTop: number
}

/** Fit an RGBA frame inside the model input, bilinear, centred. */
export function letterboxInput(
  rgba: ArrayLike<number>,
  sourceWidth: number,
  sourceHeight: number,
  modelWidth: number,
  modelHeight: number,
): LetterboxedInput {
  const scale = Math.min(modelWidth / sourceWidth, modelHeight / sourceHeight)
  const width = Math.max(1, Math.floor(sourceWidth * scale))
  const height = Math.max(1, Math.floor(sourceHeight * scale))
  const padLeft = Math.floor(Math.max(0, modelWidth - width) / 2)
  const padTop = Math.floor(Math.max(0, modelHeight - height) / 2)

  const pixels = modelWidth * modelHeight
  const data = new Float32Array(pixels * 3)
  const stepX = sourceWidth / width
  const stepY = sourceHeight / height

  for (let row = 0; row < height; row += 1) {
    const sampleY = row * stepY
    const y0 = Math.floor(sampleY)
    const y1 = Math.min(sourceHeight - 1, y0 + 1)
    const yLerp = sampleY - y0
    const target = (row + padTop) * modelWidth + padLeft
    for (let column = 0; column < width; column += 1) {
      const sampleX = column * stepX
      const x0 = Math.floor(sampleX)
      const x1 = Math.min(sourceWidth - 1, x0 + 1)
      const xLerp = sampleX - x0
      const topLeft = (y0 * sourceWidth + x0) * 4
      const topRight = (y0 * sourceWidth + x1) * 4
      const bottomLeft = (y1 * sourceWidth + x0) * 4
      const bottomRight = (y1 * sourceWidth + x1) * 4
      for (let channel = 0; channel < 3; channel += 1) {
        const top = rgba[topLeft + channel]! + (rgba[topRight + channel]! - rgba[topLeft + channel]!) * xLerp
        const bottom = rgba[bottomLeft + channel]! + (rgba[bottomRight + channel]! - rgba[bottomLeft + channel]!) * xLerp
        data[channel * pixels + target + column] = (top + (bottom - top) * yLerp) / 255
      }
    }
  }

  return { data, scaleX: width / sourceWidth, scaleY: height / sourceHeight, padLeft, padTop }
}

/** Channels of a pose row holding a keypoint's x and y (after box and score, in x, y, confidence triples). */
function isKeypointCoordinate(channel: number): boolean {
  return channel >= 5 && (channel - 5) % 3 !== 2
}

/**
 * The LiteRT export's geometry is normalized to the input; everything
 * downstream works in input pixels. Mutates `anchors` (`[channels, count]`).
 */
export function denormalizeAnchors(
  anchors: Float32Array,
  channels: number,
  count: number,
  head: 'seg' | 'pose',
  modelWidth: number,
  modelHeight: number,
): void {
  for (let channel = 0; channel < channels; channel += 1) {
    const isBoxX = channel === 0 || channel === 2
    const isBoxY = channel === 1 || channel === 3
    const isKeypoint = head === 'pose' && isKeypointCoordinate(channel)
    if (!isBoxX && !isBoxY && !isKeypoint) continue
    const isY = isBoxY || (isKeypoint && (channel - 5) % 3 === 1)
    const factor = isY ? modelHeight : modelWidth
    const start = channel * count
    for (let anchor = 0; anchor < count; anchor += 1) anchors[start + anchor]! *= factor
  }
}

/** Anchor boxes as `[y1, x1, y2, x2]` rows, from `[channels, count]` xywh anchors. */
export function anchorsToCorners(anchors: Float32Array, count: number): Float32Array {
  const corners = new Float32Array(count * 4)
  for (let anchor = 0; anchor < count; anchor += 1) {
    const width = anchors[2 * count + anchor]!
    const height = anchors[3 * count + anchor]!
    const x1 = anchors[anchor]! - width / 2
    const y1 = anchors[count + anchor]! - height / 2
    corners[anchor * 4] = y1
    corners[anchor * 4 + 1] = x1
    corners[anchor * 4 + 2] = y1 + height
    corners[anchor * 4 + 3] = x1 + width
  }
  return corners
}

function intersectionOverUnion(boxes: Float32Array, a: number, b: number): number {
  const top = Math.max(Math.min(boxes[a * 4]!, boxes[a * 4 + 2]!), Math.min(boxes[b * 4]!, boxes[b * 4 + 2]!))
  const left = Math.max(Math.min(boxes[a * 4 + 1]!, boxes[a * 4 + 3]!), Math.min(boxes[b * 4 + 1]!, boxes[b * 4 + 3]!))
  const bottom = Math.min(Math.max(boxes[a * 4]!, boxes[a * 4 + 2]!), Math.max(boxes[b * 4]!, boxes[b * 4 + 2]!))
  const right = Math.min(Math.max(boxes[a * 4 + 1]!, boxes[a * 4 + 3]!), Math.max(boxes[b * 4 + 1]!, boxes[b * 4 + 3]!))
  const intersection = Math.max(0, bottom - top) * Math.max(0, right - left)
  const areaA = Math.abs(boxes[a * 4 + 2]! - boxes[a * 4]!) * Math.abs(boxes[a * 4 + 3]! - boxes[a * 4 + 1]!)
  const areaB = Math.abs(boxes[b * 4 + 2]! - boxes[b * 4]!) * Math.abs(boxes[b * 4 + 3]! - boxes[b * 4 + 1]!)
  return intersection / (areaA + areaB - intersection)
}

/** Greedy NMS: the surviving indices, best score first. */
export function nonMaxSuppression(
  boxes: Float32Array,
  scores: ArrayLike<number>,
  maxOutput: number,
  iouThreshold: number,
  scoreThreshold: number,
): number[] {
  const candidates: number[] = []
  for (let index = 0; index < scores.length; index += 1) {
    if (scores[index]! > scoreThreshold) candidates.push(index)
  }
  candidates.sort((a, b) => scores[b]! - scores[a]! || a - b)

  const selected: number[] = []
  for (const candidate of candidates) {
    if (selected.length >= maxOutput) break
    if (selected.every((kept) => intersectionOverUnion(boxes, candidate, kept) <= iouThreshold)) selected.push(candidate)
  }
  return selected
}

/**
 * The selected detections' masks, `[count, targetHeight, targetWidth]`, sigmoid
 * applied: each row's coefficients over the `[channels, height, width]` protos,
 * resized with aligned corners. `coefficients` is `[count, channels]`.
 */
export function decodeMasks(
  coefficients: Float32Array,
  count: number,
  protos: Float32Array,
  channels: number,
  height: number,
  width: number,
  targetHeight: number,
  targetWidth: number,
): Float32Array {
  const output = new Float32Array(count * targetHeight * targetWidth)
  const pixels = height * width
  const mask = new Float32Array(pixels)
  const stepX = targetWidth > 1 ? (width - 1) / (targetWidth - 1) : 0
  const stepY = targetHeight > 1 ? (height - 1) / (targetHeight - 1) : 0

  for (let detection = 0; detection < count; detection += 1) {
    mask.fill(0)
    for (let channel = 0; channel < channels; channel += 1) {
      const weight = coefficients[detection * channels + channel]!
      const start = channel * pixels
      for (let pixel = 0; pixel < pixels; pixel += 1) mask[pixel]! += weight * protos[start + pixel]!
    }
    for (let pixel = 0; pixel < pixels; pixel += 1) mask[pixel] = 1 / (1 + Math.exp(-mask[pixel]!))

    const base = detection * targetHeight * targetWidth
    for (let row = 0; row < targetHeight; row += 1) {
      const sampleY = row * stepY
      const y0 = Math.floor(sampleY)
      const y1 = Math.min(height - 1, y0 + 1)
      const yLerp = sampleY - y0
      for (let column = 0; column < targetWidth; column += 1) {
        const sampleX = column * stepX
        const x0 = Math.floor(sampleX)
        const x1 = Math.min(width - 1, x0 + 1)
        const xLerp = sampleX - x0
        const top = mask[y0 * width + x0]! + (mask[y0 * width + x1]! - mask[y0 * width + x0]!) * xLerp
        const bottom = mask[y1 * width + x0]! + (mask[y1 * width + x1]! - mask[y1 * width + x0]!) * xLerp
        output[base + row * targetWidth + column] = top + (bottom - top) * yLerp
      }
    }
  }
  return output
}
