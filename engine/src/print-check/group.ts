/**
 * The precise check's candidates and evidence (`Group`, `diff_mask` and
 * `check_ncc` of the reference: the shipped scorer, cells x ZNCC on luma).
 */
import { align, PRINT_CHECK_CONSTANTS as C, type PrintCheckQuality } from './align'
import {
  WORK_HEIGHT,
  WORK_WIDTH,
  blur,
  blurAll,
  boxmax,
  boxsum,
  dist,
  FLAT_CELL_STD,
  gainFit,
  gradmag,
  integral,
  mask,
  maskAnd,
  maskCount,
  maskNot,
  maskOr,
  meanStd,
  medianInPlace,
  plane,
  warp,
  type Mask,
  type Matrix3,
  type Plane,
} from './imaging'

/** A card-fraction rect of the upright card (x, y, w, h; origin top-left), named. */
export interface PrintCheckZone {
  name: string
  x: number
  y: number
  w: number
  h: number
}

/**
 * The candidates' references in reference 0's frame: each other reference
 * aligned to it, and per pair the mask of where the two printings differ. Build
 * it once per candidate set; `printCheckEvidence` then reads a photo against it.
 */
export interface ReferenceGroup {
  count: number
  /** The reference aligned well enough to reference 0 (guard >= 0.6) to take part in a pair; reference 0 is always true. */
  refOk: boolean[]
  /** How each reference aligned to reference 0 (null for reference 0). */
  refQuality: (PrintCheckQuality | null)[]
  /** Pixels of each pair's difference mask, keyed "i,j" (i < j). */
  maskPixels: Record<string, number>
  /** The blurred YC1C2 references in reference 0's frame. */
  refs: Plane[][]
  valid: Mask[]
  /** The pairs (i < j, in order) and their masks. */
  pairs: { i: number; j: number; mask: Mask }[]
  /** Every pair mask together (excluded from the photo's alignment). */
  union: Mask
}

/** What the photo says about each candidate (`check_ncc`'s result). */
export interface PrintCheckEvidence {
  /** Per candidate, the mean pairwise advantage over every masked cell. */
  z: number[]
  /** The same restricted to the cells whose centre lies in each zone (first zone wins), and to the other cells ("rest"). */
  zPart: Record<string, number[]>
  /** Mask pixels of the cells each pair scored, keyed "i,j", and "i,j,<zone>" / "i,j,rest". */
  pairPixels: Record<string, number>
  /** The photo's alignment: 9 values, row-major, reference 0 work coordinates -> photo work coordinates. */
  homography: Matrix3
  quality: PrintCheckQuality
}

/** `margin()`: the work frame without its 3 % border band. */
export function marginMask(f: number = C.margin): Mask {
  const w = WORK_WIDTH
  const h = WORK_HEIGHT
  const m = mask(w, h)
  const dy = Math.trunc(f * h)
  const dx = Math.trunc(f * w)
  for (let y = dy; y < h - dy; y++) for (let x = dx; x < w - dx; x++) m.data[y * w + x] = 1
  return m
}

/** `thr`: median + 6 MAD (x 1.4826) of the values under `v`. */
export function threshold(d: Plane, v: Mask): number {
  const x = new Float32Array(maskCount(v))
  let k = 0
  for (let i = 0; i < v.data.length; i++) if (v.data[i]) x[k++] = d.data[i]!
  const med = medianInPlace(x)
  for (let i = 0; i < x.length; i++) x[i] = Math.abs(x[i]! - med)
  const mad = Math.fround(medianInPlace(x) * 1.4826)
  return Math.fround(med + C.kmad * mad)
}

/**
 * `diff_mask`: where two references (blurred YC1C2, one frame) differ after a
 * per-channel gain/offset fit, cleaned, dilated, and without dense texture.
 */
export function diffMask(a: Plane[], b: Plane[], va: Mask, vb: Mask, texture = true): { mask: Mask; texture: Mask } {
  const w = a[0]!.width
  const h = a[0]!.height
  const v = maskAnd(maskAnd(va, vb), marginMask())
  const b2 = gainFit(b, a, v)
  const dc = dist(a, b2)
  const ga = gradmag(a[0]!)
  const gb = gradmag(b2[0]!)
  const absd = new Float32Array(w * h)
  for (let i = 0; i < absd.length; i++) absd[i] = Math.abs(ga.data[i]! - gb.data[i]!)
  const dg = blur(plane(w, h, absd))
  const tcol = Math.max(C.tc, threshold(dc, v))
  const tgrad = Math.max(C.tg, threshold(dg, v))
  let m = mask(w, h)
  for (let i = 0; i < m.data.length; i++) m.data[i] = (dc.data[i]! > tcol || dg.data[i]! > tgrad) && v.data[i] ? 1 : 0
  const clean = boxsum(m, 1)
  m = mask(w, h)
  for (let i = 0; i < m.data.length; i++) m.data[i] = clean[i]! >= C.cleanMin ? 1 : 0
  m = maskAnd(boxmax(m, C.dilate), v)
  let tex = mask(w, h)
  if (texture) {
    const r = Math.floor(C.texWin / 2)
    const area = C.texWin * C.texWin
    const density = boxsum(m, r)
    for (let i = 0; i < tex.data.length; i++) tex.data[i] = Math.fround(density[i]! / area) > C.texDens ? 1 : 0
    tex = maskAnd(boxmax(tex, r), m)
    m = maskAnd(m, maskNot(tex))
  }
  return { mask: m, texture: tex }
}

/** `zone_masks`: a card-fraction rect at the work resolution. */
export function zoneMask(z: PrintCheckZone): Mask {
  const w = WORK_WIDTH
  const h = WORK_HEIGHT
  const m = mask(w, h)
  const y0 = Math.trunc(z.y * h)
  const y1 = Math.min(h, Math.ceil((z.y + z.h) * h))
  const x0 = Math.trunc(z.x * w)
  const x1 = Math.min(w, Math.ceil((z.x + z.w) * w))
  if (y1 <= y0 || x1 <= x0) return m
  for (let y = Math.max(0, y0); y < y1; y++) for (let x = Math.max(0, x0); x < x1; x++) m.data[y * w + x] = 1
  return m
}

/** The group from the references' work-frame channels (`workChannels`), candidate order; reference 0 is the frame. */
export function buildReferenceGroup(x: Plane[][], texture = true): ReferenceGroup {
  const w = WORK_WIDTH
  const h = WORK_HEIGHT
  const refs: Plane[][] = []
  const valid: Mask[] = []
  const refQuality: (PrintCheckQuality | null)[] = []
  if (x[0]) {
    refs.push(blurAll(x[0]))
    valid.push(mask(w, h, true))
    refQuality.push(null)
  }
  for (let j = 1; j < x.length; j++) {
    const { h: hm, quality } = align(x[0]![0]!, x[j]![0]!)
    const warped = warp(x[j]!, hm, w, h)
    refs.push(blurAll(warped.planes))
    valid.push(warped.valid)
    refQuality.push(quality)
  }
  const pairs: ReferenceGroup['pairs'] = []
  let union = mask(w, h)
  const maskPixels: Record<string, number> = {}
  for (let i = 0; i < refs.length; i++) {
    for (let j = i + 1; j < refs.length; j++) {
      const m = diffMask(refs[i]!, refs[j]!, valid[i]!, valid[j]!, texture).mask
      pairs.push({ i, j, mask: m })
      union = maskOr(union, m)
      maskPixels[`${i},${j}`] = maskCount(m)
    }
  }
  const refOk = refQuality.map((q, i) => i === 0 || (q?.guardScore ?? -1) >= C.refGuardMin)
  return { count: x.length, refOk, refQuality, maskPixels, refs, valid, pairs, union }
}

/**
 * Per reference cell, the best `cellNcc` of the photo's cell at (x0, y0)
 * shifted by up to `shift` px against it (-1 when no shift scored; a flat cell scores 0).
 */
export function bestCellNcc(photo: Plane, refs: Float32Array[], x0: number, y0: number, cs: number, sh: number): number[] {
  const n = cs * cs
  // The references centred once: sum(a * (b - mean b)) = sum((a - mean a)(b - mean b)).
  const centred = refs.map((r) => {
    const { mean, std } = meanStd(r)
    if (std < FLAT_CELL_STD) return null
    const values = new Float64Array(r.length)
    for (let i = 0; i < r.length; i++) values[i] = r[i]! - mean
    return { values, std }
  })
  const best = refs.map(() => -1)
  const w = photo.width
  const p = photo.data
  for (let dy = -sh; dy <= sh; dy++) {
    for (let dx = -sh; dx <= sh; dx++) {
      const bx = x0 + dx
      const by = y0 + dy
      let s = 0
      let s2 = 0
      for (let y = 0; y < cs; y++) {
        const row = (by + y) * w + bx
        for (let x = 0; x < cs; x++) {
          const v = p[row + x]!
          s += v
          s2 += v * v
        }
      }
      const mean = s / n
      const sd = Math.sqrt(Math.max(0, s2 / n - mean * mean))
      for (let k = 0; k < centred.length; k++) {
        const c = centred[k]
        if (sd < FLAT_CELL_STD || !c) {
          best[k] = Math.max(best[k]!, 0)
          continue
        }
        let dot = 0
        for (let y = 0; y < cs; y++) {
          const row = (by + y) * w + bx
          const crow = y * cs
          for (let x = 0; x < cs; x++) dot += p[row + x]! * c.values[crow + x]!
        }
        best[k] = Math.max(best[k]!, dot / n / (sd * c.std))
      }
    }
  }
  return best
}

/**
 * `check_ncc`: the photo (an upright card, its work-frame channels) against the
 * group. Per pair, the 24 px cells (stride 12) the pair mask covers >= 8 % of
 * where the photo is >= 95 % valid; per cell and candidate the best ZNCC
 * (luma, shifts +-2 px) of the photo against that candidate; evidence = ncc_i -
 * ncc_j weighted by mask pixels; a pair with a badly aligned reference gives
 * none. `zones`: named rects (the set number); the first zone holding a cell's
 * centre takes it, the others are "rest".
 */
export function printCheckEvidence(g: ReferenceGroup, p: Plane[], zones: PrintCheckZone[]): PrintCheckEvidence {
  const w = WORK_WIDTH
  const h = WORK_HEIGHT
  const { h: hm, quality } = align(g.refs[0]![0]!, p[0]!, g.union)
  const { planes: warped, valid: pv } = warp(p, hm, w, h)
  const fp = blur(warped[0]!)
  const fr = g.refs.map((r) => r[0]!)
  const zm = zones.map(zoneMask)
  const cs = C.nccCell
  const sh = C.nccShift
  const st = C.nccStride
  const parts = [...zones.map((z) => z.name), 'rest']
  const adv: Record<string, number> = {}
  const npx: Record<string, number> = {}
  const validII = integral(pv)
  const cell = (pl: Plane, x0: number, y0: number) => {
    const out = new Float32Array(cs * cs)
    for (let y = 0; y < cs; y++) for (let x = 0; x < cs; x++) out[y * cs + x] = pl.data[(y0 + y) * w + x0 + x]!
    return out
  }
  for (const pair of g.pairs) {
    const { i, j } = pair
    const usable = g.refOk[i] && g.refOk[j]
    const acc: Record<string, { sum: number; weight: number }> = { all: { sum: 0, weight: 0 } }
    for (const part of parts) acc[part] = { sum: 0, weight: 0 }
    if (usable) {
      for (let y0 = sh; y0 <= h - cs - sh; y0 += st) {
        for (let x0 = sh; x0 <= w - cs - sh; x0 += st) {
          let n = 0
          for (let y = y0; y < y0 + cs; y++) for (let x = x0; x < x0 + cs; x++) n += pair.mask.data[y * w + x]! & pv.data[y * w + x]!
          if (n < C.nccMinFrac * cs * cs) continue
          const ya = y0 - sh
          const yb = y0 + cs + sh
          const xa = x0 - sh
          const xb = x0 + cs + sh
          const validCount = validII[yb * (w + 1) + xb]! - validII[ya * (w + 1) + xb]! - validII[yb * (w + 1) + xa]! + validII[ya * (w + 1) + xa]!
          if (validCount / ((yb - ya) * (xb - xa)) < C.nccValid) continue
          const best = bestCellNcc(fp, [cell(fr[i]!, x0, y0), cell(fr[j]!, x0, y0)], x0, y0, cs, sh)
          const e = best[0]! - best[1]!
          const cy = y0 + cs / 2
          const cx = x0 + cs / 2
          const zi = zm.findIndex((z) => z.data[cy * w + cx])
          const part = zi >= 0 ? zones[zi]!.name : 'rest'
          for (const key of ['all', part]) {
            acc[key]!.sum += n * e
            acc[key]!.weight += n
          }
        }
      }
    }
    for (const key of ['all', ...parts]) {
      const { sum, weight } = acc[key]!
      const name = key === 'all' ? `${i},${j}` : `${i},${j},${key}`
      npx[name] = Math.trunc(weight)
      if (weight >= C.minMask) adv[name] = sum / weight
    }
    if (adv[`${i},${j}`] === undefined) adv[`${i},${j}`] = 0
  }
  const zs = (part: string | null) => {
    const z = new Array<number>(g.count).fill(0)
    for (const pair of g.pairs) {
      const name = part === null ? `${pair.i},${pair.j}` : `${pair.i},${pair.j},${part}`
      const a = adv[name]
      if (a !== undefined) {
        z[pair.i] = z[pair.i]! + a
        z[pair.j] = z[pair.j]! - a
      }
    }
    return z.map((v) => v / Math.max(1, g.count - 1))
  }
  const zPart: Record<string, number[]> = {}
  for (const part of parts) zPart[part] = zs(part)
  return { z: zs(null), zPart, pairPixels: npx, homography: hm, quality }
}
