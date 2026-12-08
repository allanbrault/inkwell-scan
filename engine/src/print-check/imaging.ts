/**
 * The precise check's image primitives, a literal port of the reference
 * implementation's (the native scanners run the same port): work frame, YC1C2
 * channels, the separable [1 4 6 4 1]/16 blur, central-difference gradient
 * magnitude, 2x2 mean pyramids, box sums / box max, the bilinear homography
 * warp, gain/offset fits and the colour distance. Pixels are Float32Array
 * (numpy float32); geometry is number (float64), as in the reference. Pinned by
 * the shared fixture print-autocheck.json `primitives`.
 *
 * Dependency-free and DOM-free: a worker and a test runner import the same code.
 */

/** The work frame every image is brought to. */
export const WORK_WIDTH = 440
export const WORK_HEIGHT = 614

/** One float channel, row-major, x right, y down. */
export interface Plane {
  width: number
  height: number
  data: Float32Array
}

/** A boolean image, row-major (0 / 1). */
export interface Mask {
  width: number
  height: number
  data: Uint8Array
}

/** An 8-bit RGBA image (ImageData's layout). */
export interface RGBAImage {
  width: number
  height: number
  data: Uint8ClampedArray
}

/** A 3x3 matrix, row-major. */
export type Matrix3 = number[]

export interface Point {
  x: number
  y: number
}

export function plane(width: number, height: number, data?: Float32Array): Plane {
  return { width, height, data: data ?? new Float32Array(width * height) }
}

export function mask(width: number, height: number, value = false): Mask {
  const data = new Uint8Array(width * height)
  if (value) data.fill(1)
  return { width, height, data }
}

export function maskCount(m: Mask): number {
  let n = 0
  for (let i = 0; i < m.data.length; i++) n += m.data[i]!
  return n
}

export function maskMean(m: Mask): number {
  return m.data.length === 0 ? NaN : maskCount(m) / m.data.length
}

export function maskAnd(a: Mask, b: Mask): Mask {
  const out = mask(a.width, a.height)
  for (let i = 0; i < out.data.length; i++) out.data[i] = a.data[i]! & b.data[i]!
  return out
}

export function maskOr(a: Mask, b: Mask): Mask {
  const out = mask(a.width, a.height)
  for (let i = 0; i < out.data.length; i++) out.data[i] = a.data[i]! | b.data[i]!
  return out
}

export function maskNot(a: Mask): Mask {
  const out = mask(a.width, a.height)
  for (let i = 0; i < out.data.length; i++) out.data[i] = a.data[i]! ? 0 : 1
  return out
}

// Work frame and channels

/**
 * How `to_work` resizes an image of this size: OpenCV INTER_AREA when BOTH
 * sides shrink, INTER_LINEAR otherwise (a mixed shrink/grow too); null when it
 * is already the work frame. The caller runs the resize (cv.resize in the
 * worker, which IS cv2's) and hands `workChannels` the 440x614 result.
 */
export function workResize(width: number, height: number): 'area' | 'linear' | null {
  if (width === WORK_WIDTH && height === WORK_HEIGHT) return null
  return width > WORK_WIDTH && height > WORK_HEIGHT ? 'area' : 'linear'
}

/** `channels`: Y = 0.299 R + 0.587 G + 0.114 B, C1 = R - G, C2 = (R + G) / 2 - B. */
export function channels(image: RGBAImage): Plane[] {
  const n = image.width * image.height
  const y = new Float32Array(n)
  const c1 = new Float32Array(n)
  const c2 = new Float32Array(n)
  const px = image.data
  for (let i = 0; i < n; i++) {
    const r = px[i * 4]!
    const g = px[i * 4 + 1]!
    const b = px[i * 4 + 2]!
    y[i] = 0.299 * r + 0.587 * g + 0.114 * b
    c1[i] = r - g
    c2[i] = 0.5 * (r + g) - b
  }
  return [y, c1, c2].map((data) => plane(image.width, image.height, data))
}

/** The work frame's channels: `image` must already be 440x614 (see `workResize`). */
export function workChannels(image: RGBAImage): Plane[] {
  if (image.width !== WORK_WIDTH || image.height !== WORK_HEIGHT) {
    throw new Error(`print check: expected a ${WORK_WIDTH}x${WORK_HEIGHT} image, got ${image.width}x${image.height} (resize it first, see workResize)`)
  }
  return channels(image)
}

// Filters

const K = [1, 4, 6, 4, 1].map((v) => v / 16)

/** Separable [1 4 6 4 1] / 16, border replicate: the vertical pass, then the horizontal one. */
export function blur(x: Plane): Plane {
  const w = x.width
  const h = x.height
  if (w === 0 || h === 0) return x
  const src = x.data
  const mid = new Float32Array(w * h)
  const out = new Float32Array(w * h)
  for (let r = 0; r < h; r++) {
    const r0 = Math.max(r - 2, 0) * w
    const r1 = Math.max(r - 1, 0) * w
    const r2 = r * w
    const r3 = Math.min(r + 1, h - 1) * w
    const r4 = Math.min(r + 2, h - 1) * w
    for (let c = 0; c < w; c++) {
      mid[r2 + c] = K[0]! * src[r0 + c]! + K[1]! * src[r1 + c]! + K[2]! * src[r2 + c]! + K[3]! * src[r3 + c]! + K[4]! * src[r4 + c]!
    }
  }
  for (let r = 0; r < h; r++) {
    const o = r * w
    for (let c = 0; c < w; c++) {
      const c0 = Math.max(c - 2, 0)
      const c1 = Math.max(c - 1, 0)
      const c3 = Math.min(c + 1, w - 1)
      const c4 = Math.min(c + 2, w - 1)
      out[o + c] = K[0]! * mid[o + c0]! + K[1]! * mid[o + c1]! + K[2]! * mid[o + c]! + K[3]! * mid[o + c3]! + K[4]! * mid[o + c4]!
    }
  }
  return plane(w, h, out)
}

export function blurAll(planes: Plane[]): Plane[] {
  return planes.map(blur)
}

/** Central-difference gradient magnitude, border replicate. */
export function gradmag(y: Plane): Plane {
  const w = y.width
  const h = y.height
  const s = y.data
  const out = new Float32Array(w * h)
  for (let r = 0; r < h; r++) {
    const up = Math.max(r - 1, 0) * w
    const down = Math.min(r + 1, h - 1) * w
    const o = r * w
    for (let c = 0; c < w; c++) {
      const gx = Math.fround((s[o + Math.min(c + 1, w - 1)]! - s[o + Math.max(c - 1, 0)]!) * 0.5)
      const gy = Math.fround((s[down + c]! - s[up + c]!) * 0.5)
      out[o + c] = Math.sqrt(gx * gx + gy * gy)
    }
  }
  return plane(w, h, out)
}

/** `feat`: the gradient magnitude of the blurred luma (what the alignment matches). */
export function feat(y: Plane): Plane {
  return gradmag(blur(y))
}

/** 2x2 mean (an odd last row / column is dropped). */
export function down2(x: Plane): Plane {
  const w = Math.floor(x.width / 2)
  const h = Math.floor(x.height / 2)
  const sw = x.width
  const s = x.data
  const out = new Float32Array(w * h)
  for (let r = 0; r < h; r++) {
    const a = 2 * r * sw
    const b = (2 * r + 1) * sw
    for (let c = 0; c < w; c++) {
      out[r * w + c] = 0.25 * (s[a + 2 * c]! + s[b + 2 * c]! + s[a + 2 * c + 1]! + s[b + 2 * c + 1]!)
    }
  }
  return plane(w, h, out)
}

/** The mask's 2x2 means above 0.5 (the exclusion pyramid). */
export function down2Mask(m: Mask): Mask {
  const half = down2(plane(m.width, m.height, Float32Array.from(m.data)))
  const out = mask(half.width, half.height)
  for (let i = 0; i < out.data.length; i++) out.data[i] = half.data[i]! > 0.5 ? 1 : 0
  return out
}

/** Integral image of a mask, (w + 1) x (h + 1) with a zero row and column. */
export function integral(m: Mask): Int32Array {
  const w = m.width
  const h = m.height
  const ii = new Int32Array((w + 1) * (h + 1))
  for (let y = 0; y < h; y++) {
    let row = 0
    for (let x = 0; x < w; x++) {
      row += m.data[y * w + x]!
      ii[(y + 1) * (w + 1) + x + 1] = ii[y * (w + 1) + x + 1]! + row
    }
  }
  return ii
}

/** Set pixels over the (2r+1)^2 window, zero padding. */
export function boxsum(m: Mask, r: number): Int32Array {
  const w = m.width
  const h = m.height
  const ii = integral(m)
  const out = new Int32Array(w * h)
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(y - r, 0)
    const y1 = Math.min(y + r + 1, h)
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(x - r, 0)
      const x1 = Math.min(x + r + 1, w)
      out[y * w + x] = ii[y1 * (w + 1) + x1]! - ii[y0 * (w + 1) + x1]! - ii[y1 * (w + 1) + x0]! + ii[y0 * (w + 1) + x0]!
    }
  }
  return out
}

/** Box max (OR dilation) over the (2r+1)^2 window, zero padding; separable (rows, then columns). */
export function boxmax(m: Mask, r: number): Mask {
  const w = m.width
  const h = m.height
  const rows = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    let count = 0
    for (let x = 0; x < Math.min(r, w); x++) count += m.data[y * w + x]!
    for (let x = 0; x < w; x++) {
      const enter = x + r
      const leave = x - r - 1
      if (enter < w) count += m.data[y * w + enter]!
      if (leave >= 0) count -= m.data[y * w + leave]!
      rows[y * w + x] = count > 0 ? 1 : 0
    }
  }
  const out = mask(w, h)
  for (let x = 0; x < w; x++) {
    let count = 0
    for (let y = 0; y < Math.min(r, h); y++) count += rows[y * w + x]!
    for (let y = 0; y < h; y++) {
      const enter = y + r
      const leave = y - r - 1
      if (enter < h) count += rows[enter * w + x]!
      if (leave >= 0) count -= rows[leave * w + x]!
      out.data[y * w + x] = count > 0 ? 1 : 0
    }
  }
  return out
}

// Geometry

export const IDENTITY: Matrix3 = [1, 0, 0, 0, 1, 0, 0, 0, 1]

export function multiply(a: Matrix3, b: Matrix3): Matrix3 {
  const out = new Array<number>(9)
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!
    }
  }
  return out
}

/** `scaleH`: H at full resolution -> H at a level whose pixels are `s` times larger. */
export function scaleH(h: Matrix3, s: number): Matrix3 {
  return multiply(multiply([1 / s, 0, 0, 0, 1 / s, 0, 0, 0, 1], h), [s, 0, 0, 0, s, 0, 0, 0, 1])
}

/** `apply`: the points mapped by H (homogeneous divide). */
export function applyH(h: Matrix3, points: Point[]): Point[] {
  return points.map((p) => {
    const u = h[0]! * p.x + h[1]! * p.y + h[2]!
    const v = h[3]! * p.x + h[4]! * p.y + h[5]!
    const d = h[6]! * p.x + h[7]! * p.y + h[8]!
    return { x: u / d, y: v / d }
  })
}

/**
 * `warp`: bilinear, out(x) = img(H x) (H maps OUTPUT pixels to INPUT
 * coordinates), border replicate; `valid` = the sample point lies inside the input.
 */
export function warp(planes: Plane[], h: Matrix3, ow: number, oh: number): { planes: Plane[]; valid: Mask } {
  const valid = mask(ow, oh)
  const first = planes[0]
  if (!first) return { planes: [], valid }
  const iw = first.width
  const ih = first.height
  const maxU = iw - 1.001
  const maxV = ih - 1.001
  const n = ow * oh
  const index = new Int32Array(n)
  const fxs = new Float64Array(n)
  const fys = new Float64Array(n)
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      const d = h[6]! * x + h[7]! * y + h[8]!
      let u = (h[0]! * x + h[1]! * y + h[2]!) / d
      let v = (h[3]! * x + h[4]! * y + h[5]!) / d
      const i = y * ow + x
      valid.data[i] = u >= 0 && u <= iw - 1 && v >= 0 && v <= ih - 1 ? 1 : 0
      if (!Number.isFinite(u)) u = 0
      if (!Number.isFinite(v)) v = 0
      u = Math.min(Math.max(u, 0), maxU)
      v = Math.min(Math.max(v, 0), maxV)
      const x0 = Math.trunc(u)
      const y0 = Math.trunc(v)
      index[i] = y0 * iw + x0
      fxs[i] = u - x0
      fys[i] = v - y0
    }
  }
  const out = planes.map((p) => {
    const s = p.data
    const data = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const q = index[i]!
      const fx = fxs[i]!
      const fy = fys[i]!
      data[i] = (s[q]! * (1 - fx) + s[q + 1]! * fx) * (1 - fy) + (s[q + iw]! * (1 - fx) + s[q + iw + 1]! * fx) * fy
    }
    return plane(ow, oh, data)
  })
  return { planes: out, valid }
}

export function warpOne(p: Plane, h: Matrix3, ow: number, oh: number): { plane: Plane; valid: Mask } {
  const r = warp([p], h, ow, oh)
  return { plane: r.planes[0]!, valid: r.valid }
}

// Statistics

/** numpy's median of a small list: the middle value, or the mean of the two middle values. */
export function median(values: number[]): number {
  if (values.length === 0) return NaN
  const s = [...values].sort((a, b) => a - b)
  const n = s.length
  return n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2
}

/** The same for a large Float32Array, by selection (no full sort); `values` is reordered. */
export function medianInPlace(a: Float32Array): number {
  const n = a.length
  if (n === 0) return NaN
  const k = n >> 1
  select(a, k)
  const upper = a[k]!
  if (n % 2 === 1) return upper
  // After the selection everything left of k is <= a[k]: the other middle value is their largest.
  let lower = a[0]!
  for (let i = 1; i < k; i++) if (a[i]! > lower) lower = a[i]!
  return Math.fround((lower + upper) / 2)
}

/** Quickselect: afterwards a[k] is the k-th smallest, a[..<k] <= a[k] <= a[(k+1)...]. */
function select(a: Float32Array, k: number): void {
  let lo = 0
  let hi = a.length - 1
  const swap = (i: number, j: number) => {
    const t = a[i]!
    a[i] = a[j]!
    a[j] = t
  }
  while (hi > lo) {
    const mid = lo + ((hi - lo) >> 1)
    if (a[mid]! < a[lo]!) swap(mid, lo)
    if (a[hi]! < a[lo]!) swap(hi, lo)
    if (a[hi]! < a[mid]!) swap(hi, mid)
    const pivot = a[mid]!
    let i = lo
    let j = hi
    while (i <= j) {
      while (a[i]! < pivot) i++
      while (a[j]! > pivot) j--
      if (i <= j) {
        swap(i, j)
        i++
        j--
      }
    }
    if (k <= j) hi = j
    else if (k >= i) lo = i
    else return
  }
}

/** Mean and population standard deviation (float64 accumulation). */
export function meanStd(values: ArrayLike<number>): { mean: number; std: number } {
  let s = 0
  let s2 = 0
  const n = values.length
  for (let i = 0; i < n; i++) {
    const d = values[i]!
    s += d
    s2 += d * d
  }
  const mean = s / n
  return { mean, std: Math.sqrt(Math.max(0, s2 / n - mean * mean)) }
}

// Colour

/** `gain_fit`: per channel `dst ~ g * src + o` over `m` (least squares); `src` fitted. */
export function gainFit(src: Plane[], dst: Plane[], m: Mask): Plane[] {
  if (maskCount(m) < 50) return src
  return src.map((a, k) => {
    const b = dst[k]!
    let sa = 0
    let sb = 0
    let n = 0
    for (let i = 0; i < m.data.length; i++) {
      if (!m.data[i]) continue
      sa += a.data[i]!
      sb += b.data[i]!
      n++
    }
    const ma = sa / n
    const mb = sb / n
    let va = 0
    let cov = 0
    for (let i = 0; i < m.data.length; i++) {
      if (!m.data[i]) continue
      const da = a.data[i]! - ma
      va += da * da
      cov += da * (b.data[i]! - mb)
    }
    va /= n
    cov /= n
    const g = va > 1e-6 ? cov / va : 1
    const gf = Math.fround(g)
    const of = Math.fround(mb - g * ma)
    const out = new Float32Array(a.data.length)
    for (let i = 0; i < out.length; i++) out[i] = gf * a.data[i]! + of
    return plane(a.width, a.height, out)
  })
}

export const CHROMA_WEIGHT = 0.5

/** `dist`: sqrt(dY^2 + 0.5 (dC1^2 + dC2^2)). */
export function dist(a: Plane[], b: Plane[]): Plane {
  const n = a[0]!.data.length
  const out = new Float32Array(n)
  const [a0, a1, a2] = [a[0]!.data, a[1]!.data, a[2]!.data]
  const [b0, b1, b2] = [b[0]!.data, b[1]!.data, b[2]!.data]
  for (let i = 0; i < n; i++) {
    const d0 = a0[i]! - b0[i]!
    const d1 = a1[i]! - b1[i]!
    const d2 = a2[i]! - b2[i]!
    out[i] = Math.sqrt(d0 * d0 + CHROMA_WEIGHT * (d1 * d1 + d2 * d2))
  }
  return plane(a[0]!.width, a[0]!.height, out)
}

export const FLAT_CELL_STD = 1.5

/** `_cell_ncc`: the ZNCC of two equal cells; 0 when either is flat (population std < 1.5). */
export function cellNcc(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const A = meanStd(a)
  const B = meanStd(b)
  if (A.std < FLAT_CELL_STD || B.std < FLAT_CELL_STD) return 0
  let s = 0
  for (let i = 0; i < a.length; i++) s += (a[i]! - A.mean) * (b[i]! - B.mean)
  return s / a.length / (A.std * B.std)
}
