/**
 * The precise check's alignment (`align` / `global_search` / `zncc_search` /
 * `fit_homography` of the reference): a coarse similarity search at 1/16
 * resolution, then four pyramid levels of tile ZNCC on the gradient feature
 * with a robust weighted DLT homography, every candidate homography scored by
 * one whole-card ZNCC at half resolution (the guard) and the best one kept.
 */
import {
  IDENTITY,
  applyH,
  blur,
  down2,
  down2Mask,
  feat,
  mask,
  maskAnd,
  maskMean,
  maskNot,
  meanStd,
  median,
  multiply,
  scaleH,
  warpOne,
  type Mask,
  type Matrix3,
  type Plane,
  type Point,
} from './imaging'

/** How well one image was aligned to reference 0 (`align`'s `q` plus the guard). */
export interface PrintCheckQuality {
  /** Tiles kept by the robust fit of the winning level (0: no level won, the global search's similarity was kept). */
  tiles: number
  /** Median tile ZNCC of the winning level (0 when none won). */
  zncc: number
  /** RMS tile residual of the winning level, work-frame pixels. */
  rms: number
  /** Whole-card ZNCC of the gradient feature at half resolution for the homography kept. */
  guardScore: number
}

/** The reference's `C`: the constants the alignment and the scorer use. */
export const PRINT_CHECK_CONSTANTS = {
  /** (level, tile size, search radius, columns, rows) at that level's resolution. */
  levels: [
    [3, 16, 10, 4, 6],
    [2, 20, 5, 5, 7],
    [1, 32, 3, 5, 7],
    [0, 48, 2, 5, 7],
  ] as const,
  tileX: [0.1, 0.9] as const,
  tileY: [0.07, 0.93] as const,
  znccMin: 0.25,
  flatStd: 2.0,
  exclMax: 0.3,
  minTiles: 8,
  irls: 3,
  resPx: 2.0,
  margin: 0.03,
  tc: 18,
  tg: 10,
  kmad: 6,
  cleanMin: 5,
  dilate: 2,
  texWin: 41,
  texDens: 0.35,
  minMask: 40,
  guardLevel: 1,
  refGuardMin: 0.6,
  globalLevel: 4,
  globalAngles: [-10, -7.5, -5, -2.5, 0, 2.5, 5, 7.5, 10],
  globalScales: [0.84, 0.9, 0.95, 1.0, 1.05, 1.11, 1.18],
  globalRadius: 5,
  nccCell: 24,
  nccStride: 12,
  nccShift: 2,
  nccMinFrac: 0.08,
  nccValid: 0.95,
} as const

const C = PRINT_CHECK_CONSTANTS

/** Python's `round` (half to even). */
export function roundHalfEven(v: number): number {
  const f = Math.floor(v)
  const d = v - f
  if (d > 0.5) return f + 1
  if (d < 0.5) return f
  return f % 2 === 0 ? f : f + 1
}

/**
 * ZNCC of the template f[y0..<y0+th, x0..<x0+tw] (normalised by its population
 * std) against every window of `m` shifted by (-r...r)^2, rows of dy; null when
 * the template's std < `flat`.
 */
function znccGrid(f: Plane, m: Plane, x0: number, y0: number, tw: number, th: number, r: number, flat: number): Float64Array | null {
  const n = tw * th
  const t = new Float64Array(n)
  let s = 0
  let s2 = 0
  const fd = f.data
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const v = fd[(y0 + y) * f.width + x0 + x]!
      t[y * tw + x] = v
      s += v
      s2 += v * v
    }
  }
  const mean = s / n
  const std = Math.sqrt(Math.max(0, s2 / n - mean * mean))
  if (std < flat) return null
  for (let i = 0; i < n; i++) t[i] = (t[i]! - mean) / std
  const side = 2 * r + 1
  const out = new Float64Array(side * side)
  const md = m.data
  const mw = m.width
  for (let oy = 0; oy < side; oy++) {
    for (let ox = 0; ox < side; ox++) {
      const bx = x0 - r + ox
      const by = y0 - r + oy
      let dot = 0
      let ws = 0
      let ws2 = 0
      for (let y = 0; y < th; y++) {
        const row = (by + y) * mw + bx
        const trow = y * tw
        for (let x = 0; x < tw; x++) {
          const v = md[row + x]!
          dot += v * t[trow + x]!
          ws += v
          ws2 += v * v
        }
      }
      const wm = ws / n
      const wsd = Math.sqrt(Math.max(0, ws2 / n - wm * wm)) + 1e-6
      out[oy * side + ox] = dot / n / wsd
    }
  }
  return out
}

function firstMax(values: Float64Array): number {
  let bi = 0
  for (let i = 1; i < values.length; i++) if (values[i]! > values[bi]!) bi = i
  return bi
}

/**
 * `zncc_search`: the best offset (dx, dy) of the T x T tile of `f` centred at
 * (cx, cy) inside `m`, |d| <= R, by ZNCC, with a per-axis parabola (clamped to
 * +-0.5) around the integer best. Null when the window leaves the image or the
 * tile is flat (std < 2).
 */
export function znccSearch(f: Plane, m: Plane, cx: number, cy: number, t: number, r: number): { dx: number; dy: number; score: number } | null {
  const w = f.width
  const h = f.height
  const x0 = roundHalfEven(cx - t / 2)
  const y0 = roundHalfEven(cy - t / 2)
  if (x0 - r < 0 || y0 - r < 0 || x0 + t + r > w || y0 + t + r > h) return null
  const scores = znccGrid(f, m, x0, y0, t, t, r, C.flatStd)
  if (!scores) return null
  const side = 2 * r + 1
  const bi = firstMax(scores)
  const iy = Math.floor(bi / side)
  const ix = bi % side
  const sub = (a: number, b: number, c: number) => {
    const d = a - 2 * b + c
    return d >= 0 ? 0 : Math.min(Math.max((0.5 * (a - c)) / d, -0.5), 0.5)
  }
  const ox = ix > 0 && ix < 2 * r ? sub(scores[iy * side + ix - 1]!, scores[bi]!, scores[iy * side + ix + 1]!) : 0
  const oy = iy > 0 && iy < 2 * r ? sub(scores[(iy - 1) * side + ix]!, scores[bi]!, scores[(iy + 1) * side + ix]!) : 0
  return { dx: ix - r + ox, dy: iy - r + oy, score: scores[bi]! }
}

/** `zncc_search_rect`: the same for a tw x th rectangle at (x0, y0), integer offsets only, the radius clamped to the image. */
export function znccSearchRect(f: Plane, m: Plane, x0: number, y0: number, tw: number, th: number, radius: number): { dx: number; dy: number; score: number } | null {
  const r = Math.max(0, Math.min(radius, x0, y0, f.width - x0 - tw, f.height - y0 - th))
  const scores = znccGrid(f, m, x0, y0, tw, th, r, 1e-3)
  if (!scores) return null
  const side = 2 * r + 1
  const bi = firstMax(scores)
  return { dx: (bi % side) - r, dy: Math.floor(bi / side) - r, score: scores[bi]! }
}

/** An 8x8 linear solve, Gaussian elimination with partial pivoting. */
export function solve8(matrix: ArrayLike<number>, rhs: ArrayLike<number>): number[] {
  const n = 8
  const m = Array.from(matrix)
  const b = Array.from(rhs)
  for (let col = 0; col < n; col++) {
    let pivot = col
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r * n + col]!) > Math.abs(m[pivot * n + col]!)) pivot = r
    if (pivot !== col) {
      for (let c = 0; c < n; c++) {
        const t = m[col * n + c]!
        m[col * n + c] = m[pivot * n + c]!
        m[pivot * n + c] = t
      }
      const t = b[col]!
      b[col] = b[pivot]!
      b[pivot] = t
    }
    const p = m[col * n + col]!
    if (p === 0) continue
    for (let r = col + 1; r < n; r++) {
      const f = m[r * n + col]! / p
      if (f === 0) continue
      for (let c = col; c < n; c++) m[r * n + c] = m[r * n + c]! - f * m[col * n + c]!
      b[r] = b[r]! - f * b[col]!
    }
  }
  const x = new Array<number>(n).fill(0)
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r]!
    for (let c = r + 1; c < n; c++) s -= m[r * n + c]! * x[c]!
    x[r] = m[r * n + r] !== 0 ? s / m[r * n + r]! : 0
  }
  return x
}

/** `fit_homography`: weighted DLT with h33 = 1 and Hartley normalisation, dst ~ H src. */
export function fitHomography(src: Point[], dst: Point[], weights: number[]): Matrix3 {
  const normalise = (p: Point[]) => {
    const n = p.length
    let mx = 0
    let my = 0
    for (const q of p) {
      mx += q.x
      my += q.y
    }
    mx /= n
    my /= n
    let spread = 0
    for (const q of p) spread += Math.sqrt((q.x - mx) * (q.x - mx) + (q.y - my) * (q.y - my))
    spread /= n
    const s = Math.SQRT2 / (spread + 1e-9)
    return { points: p.map((q) => ({ x: (q.x - mx) * s, y: (q.y - my) * s })), s, mx, my }
  }
  const a = normalise(src)
  const b = normalise(dst)
  const mat = new Float64Array(64)
  const q = new Float64Array(8)
  const r1 = new Float64Array(8)
  const r2 = new Float64Array(8)
  for (let i = 0; i < src.length; i++) {
    const x = a.points[i]!.x
    const y = a.points[i]!.y
    const u = b.points[i]!.x
    const v = b.points[i]!.y
    const w = weights[i]!
    r1.set([x, y, 1, 0, 0, 0, -u * x, -u * y])
    r2.set([0, 0, 0, x, y, 1, -v * x, -v * y])
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) mat[r * 8 + c] = mat[r * 8 + c]! + w * (r1[r]! * r1[c]! + r2[r]! * r2[c]!)
      q[r] = q[r]! + w * (r1[r]! * u + r2[r]! * v)
    }
  }
  for (let i = 0; i < 8; i++) mat[i * 8 + i] = mat[i * 8 + i]! + 1e-9
  const h = solve8(mat, q)
  const hn: Matrix3 = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!, 1]
  const ta: Matrix3 = [a.s, 0, -a.s * a.mx, 0, a.s, -a.s * a.my, 0, 0, 1]
  const tbInv: Matrix3 = [1 / b.s, 0, b.mx, 0, 1 / b.s, b.my, 0, 0, 1]
  const out = multiply(multiply(tbInv, hn), ta)
  return out.map((v) => v / out[8]!)
}

/** numpy `linspace(a, b, n)`: `arange(n) * step + a`, the last value exactly `b`. */
export function linspace(a: number, b: number, n: number): number[] {
  if (n <= 1) return [a]
  const step = (b - a) / (n - 1)
  const out = Array.from({ length: n }, (_, i) => i * step + a)
  out[n - 1] = b
  return out
}

/**
 * `global_search`: the similarity (angle, scale about the centre, translation)
 * maximising the ZNCC of the blurred luma at 1/16 resolution, as H (fixed ->
 * moving) at full resolution. `fixedCoarse` / `movingCoarse`: the level-4
 * pyramid images (before the blur).
 */
export function globalSearchCoarse(fixedCoarse: Plane, movingCoarse: Plane): Matrix3 {
  const f = blur(fixedCoarse)
  const mv = blur(movingCoarse)
  const w = f.width
  const h = f.height
  const cx = w / 2
  const cy = h / 2
  const tw = Math.floor(Math.trunc(w * 0.8) / 2) * 2
  const th = Math.floor(Math.trunc(h * 0.8) / 2) * 2
  const x0 = Math.floor((w - tw) / 2)
  const y0 = Math.floor((h - th) / 2)
  const rr = x0 - C.globalRadius < 0 || y0 - C.globalRadius < 0 ? Math.min(x0, y0) : C.globalRadius
  let bestScore = -2
  let bestH: Matrix3 = IDENTITY
  for (const angle of C.globalAngles) {
    const t = (angle * Math.PI) / 180
    for (const sc of C.globalScales) {
      const a: Matrix3 = [sc * Math.cos(t), -sc * Math.sin(t), 0, sc * Math.sin(t), sc * Math.cos(t), 0, 0, 0, 1]
      const hs = multiply(multiply([1, 0, cx, 0, 1, cy, 0, 0, 1], a), [1, 0, -cx, 0, 1, -cy, 0, 0, 1])
      const warped = warpOne(mv, hs, w, h).plane
      const r = znccSearchRect(f, warped, x0, y0, tw, th, rr)
      if (r && r.score > bestScore) {
        bestScore = r.score
        bestH = multiply(hs, [1, 0, r.dx, 0, 1, r.dy, 0, 0, 1])
      }
    }
  }
  return scaleH(bestH, 1 / (1 << C.globalLevel))
}

/** `global_search` from two work-frame lumas. */
export function globalSearch(fixed: Plane, moving: Plane): Matrix3 {
  let f = fixed
  let m = moving
  for (let i = 0; i < C.globalLevel; i++) {
    f = down2(f)
    m = down2(m)
  }
  return globalSearchCoarse(f, m)
}

/**
 * `align`: the homography H (fixed coords -> moving coords) at full work
 * resolution and its quality. `fixed`, `moving`: work-frame lumas. `exclude`: a
 * mask in fixed coords (tiles more than 30 % inside it are dropped, and the
 * guard ignores it).
 */
export function align(fixed: Plane, moving: Plane, exclude: Mask | null = null): { h: Matrix3; quality: PrintCheckQuality } {
  const pyrF = [fixed]
  const pyrM = [moving]
  const pyrE: (Mask | null)[] = [exclude]
  for (let i = 0; i < 4; i++) {
    pyrF.push(down2(pyrF[pyrF.length - 1]!))
    pyrM.push(down2(pyrM[pyrM.length - 1]!))
    const e = pyrE[pyrE.length - 1]!
    pyrE.push(e ? down2Mask(e) : null)
  }
  let h = globalSearchCoarse(pyrF[C.globalLevel]!, pyrM[C.globalLevel]!)
  let q: PrintCheckQuality = { tiles: 0, zncc: 0, rms: 0, guardScore: 0 }

  // The guard: one whole-card ZNCC of the gradient feature at level 1, inner 90 %, outside the exclusion.
  const gl = C.guardLevel
  const fg = feat(pyrF[gl]!)
  const hg = fg.height
  const wg = fg.width
  let inner = mask(wg, hg)
  const iy0 = Math.trunc(0.05 * hg)
  const iy1 = Math.trunc(0.95 * hg)
  const ix0 = Math.trunc(0.05 * wg)
  const ix1 = Math.trunc(0.95 * wg)
  for (let y = iy0; y < iy1; y++) for (let x = ix0; x < ix1; x++) inner.data[y * wg + x] = 1
  const eg = pyrE[gl]
  if (eg) inner = maskAnd(inner, maskNot(eg))
  const guardScore = (hc: Matrix3): number => {
    const { plane: mw, valid } = warpOne(pyrM[gl]!, scaleH(hc, 1 << gl), wg, hg)
    const m = maskAnd(inner, valid)
    if (maskMean(m) < 0.3) return -1
    const fm = feat(mw)
    const a: number[] = []
    const b: number[] = []
    for (let i = 0; i < m.data.length; i++) {
      if (!m.data[i]) continue
      a.push(fg.data[i]!)
      b.push(fm.data[i]!)
    }
    const A = meanStd(a)
    const B = meanStd(b)
    let cov = 0
    for (let i = 0; i < a.length; i++) cov += (a[i]! - A.mean) * (b[i]! - B.mean)
    cov /= a.length
    return cov / (A.std * B.std + 1e-6)
  }
  let best = { score: guardScore(h), h, q }
  for (const [lev, t, r, cols, rows] of C.levels) {
    h = best.h
    const f = feat(pyrF[lev]!)
    const s = 1 << lev
    const hl = scaleH(h, s)
    const mf = feat(warpOne(pyrM[lev]!, hl, f.width, f.height).plane)
    const w = f.width
    const hh = f.height
    const src: Point[] = []
    let dst: Point[] = []
    const wt: number[] = []
    const e = pyrE[lev]
    for (const fy of linspace(C.tileY[0], C.tileY[1], rows)) {
      for (const fx of linspace(C.tileX[0], C.tileX[1], cols)) {
        const cx = fx * w
        const cy = fy * hh
        if (e) {
          // int() truncates toward zero; the slice is clamped like numpy's.
          const x0 = Math.trunc(cx - t / 2)
          const y0 = Math.trunc(cy - t / 2)
          const ya = Math.max(0, y0)
          const yb = Math.min(e.height, y0 + t)
          const xa = Math.max(0, x0)
          const xb = Math.min(e.width, x0 + t)
          if (yb > ya && xb > xa) {
            let set = 0
            for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) set += e.data[y * e.width + x]!
            if (set / ((yb - ya) * (xb - xa)) > C.exclMax) continue
          }
        }
        const found = znccSearch(f, mf, cx, cy, t, r)
        if (!found || found.score < C.znccMin) continue
        src.push({ x: cx, y: cy })
        dst.push({ x: cx + found.dx, y: cy + found.dy })
        wt.push(found.score)
      }
    }
    if (src.length < C.minTiles) continue
    dst = applyH(hl, dst)
    let keep = src.map(() => true)
    const picked = <T>(xs: T[]): T[] => xs.filter((_, i) => keep[i])
    let kept = src.length
    for (let it = 0; it < C.irls; it++) {
      const hn = fitHomography(picked(src), picked(dst), picked(wt))
      const mapped = applyH(hn, src)
      const res = mapped.map((p, i) => Math.sqrt((p.x - dst[i]!.x) ** 2 + (p.y - dst[i]!.y) ** 2))
      const cut = Math.max(C.resPx, 3 * median(picked(res)))
      keep = res.map((v) => v <= cut)
      kept = keep.filter(Boolean).length
      if (kept < C.minTiles) break
    }
    if (kept >= C.minTiles) {
      const ks = picked(src)
      const kd = picked(dst)
      const hn = fitHomography(ks, kd, picked(wt))
      h = scaleH(hn, 1 / s)
      const mapped = applyH(hn, ks)
      let sq = 0
      for (let i = 0; i < mapped.length; i++) sq += (mapped[i]!.x - kd[i]!.x) ** 2 + (mapped[i]!.y - kd[i]!.y) ** 2
      q = { tiles: kept, zncc: median(picked(wt)), rms: Math.sqrt(sq / mapped.length) * s, guardScore: 0 }
      const gq = guardScore(h)
      if (gq >= best.score) best = { score: gq, h, q }
    }
  }
  return { h: best.h, quality: { ...best.q, guardScore: best.score } }
}
