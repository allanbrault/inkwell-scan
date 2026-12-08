/**
 * The precise check's two OpenCV steps, which the reference runs with cv2 and
 * the embedding worker with OpenCV.js (the same library, so the same pixels):
 * bringing an image to the 440x614 work frame, and rectifying a detection's
 * card upright. `cv` is passed in, so a test runs these with the real library
 * and the worker with the instance it already loaded.
 */
import type CV from '@techstark/opencv-js'
import { toOrderedQuad } from '../pose-quad'
import { WORK_HEIGHT, WORK_WIDTH, workResize, type RGBAImage } from './imaging'

type OpenCV = typeof CV

function toMat(cv: OpenCV, image: RGBAImage): CV.Mat {
  const mat = new cv.Mat(image.height, image.width, cv.CV_8UC4)
  mat.data.set(image.data)
  return mat
}

/** `to_work`: cv.resize to 440x614, INTER_AREA when both sides shrink, else INTER_LINEAR; a work-sized image as is. */
export function toPrintCheckWork(cv: OpenCV, image: RGBAImage): RGBAImage {
  const mode = workResize(image.width, image.height)
  if (mode === null) return image
  const source = toMat(cv, image)
  const resized = new cv.Mat()
  try {
    cv.resize(source, resized, new cv.Size(WORK_WIDTH, WORK_HEIGHT), 0, 0, mode === 'area' ? cv.INTER_AREA : cv.INTER_LINEAR)
    return { data: new Uint8ClampedArray(resized.data), width: WORK_WIDTH, height: WORK_HEIGHT }
  } finally {
    resized.delete()
    source.delete()
  }
}

/** The longest side a rectified photo keeps before the work-frame resize (the native scanners' saved crop). */
export const PRINT_CHECK_PHOTO_MAX = 1024

/**
 * A detection's card warped upright at its own resolution (long side at most
 * PRINT_CHECK_PHOTO_MAX): the corners of the recognizer's upright crop
 * (warpQuadToCard: a landscape quad starts at its second corner), `turns` more
 * quarter turns counter-clockwise (the look that named the card). Plain
 * perspective warp, INTER_LINEAR, BORDER_REPLICATE. Null for a degenerate quad.
 */
export function rectifyForPrintCheck(cv: OpenCV, source: RGBAImage, quad: { x: number; y: number }[], turns = 0): RGBAImage | null {
  const c = toOrderedQuad(quad.map((p) => ({ x: p.x, y: p.y })))
  if (!c) return null
  const landscape = Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y) > Math.hypot(c[3].x - c[0].x, c[3].y - c[0].y)
  const start = (landscape ? 1 : 0) + (((turns % 4) + 4) % 4)
  const k = [0, 1, 2, 3].map((i) => c[(start + i) % 4]!)
  const len = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(b.x - a.x, b.y - a.y)
  const across = (len(k[0]!, k[1]!) + len(k[3]!, k[2]!)) / 2
  const down = (len(k[0]!, k[3]!) + len(k[1]!, k[2]!)) / 2
  const scale = Math.min(1, PRINT_CHECK_PHOTO_MAX / Math.max(across, down, 1))
  const width = Math.max(8, Math.round(across * scale))
  const height = Math.max(8, Math.round(down * scale))
  const sourceMat = toMat(cv, source)
  const srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, k.flatMap((p) => [p.x, p.y]))
  const dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, width, 0, width, height, 0, height])
  const transform = cv.getPerspectiveTransform(srcPoints, dstPoints)
  const warped = new cv.Mat()
  try {
    cv.warpPerspective(sourceMat, warped, transform, new cv.Size(width, height), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar())
    return { data: new Uint8ClampedArray(warped.data), width, height }
  } finally {
    warped.delete()
    transform.delete()
    dstPoints.delete()
    srcPoints.delete()
    sourceMat.delete()
  }
}
