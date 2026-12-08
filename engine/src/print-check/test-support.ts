/**
 * Test support for the precise check, shared by print-check.test.ts and
 * opencv-check.ts (Bun only: node:fs and node:zlib; never imported by the
 * engine itself).
 */
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import type { RGBAImage } from './imaging'

/** An 8-bit RGB / RGBA, non-interlaced PNG (what the fixtures are) as RGBA. */
export function readPng(path: string): RGBAImage {
  const buf = readFileSync(path)
  let pos = 8
  let width = 0
  let height = 0
  let colorType = 0
  const idat: Buffer[] = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const body = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      if (body[8] !== 8 || body[12] !== 0) throw new Error(`${path}: only 8-bit non-interlaced PNGs`)
      colorType = body[9]!
    } else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0
  if (!bpp) throw new Error(`${path}: colour type ${colorType}`)
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * bpp
  const cur = new Uint8Array(stride)
  const prev = new Uint8Array(stride)
  const out = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp]! : 0
      const b = prev[i]!
      const c = i >= bpp ? prev[i - bpp]! : 0
      let v = row[i]!
      if (f === 1) v += a
      else if (f === 2) v += b
      else if (f === 3) v += (a + b) >> 1
      else if (f === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      cur[i] = v & 255
    }
    for (let x = 0; x < width; x++) {
      out[(y * width + x) * 4] = cur[x * bpp]!
      out[(y * width + x) * 4 + 1] = cur[x * bpp + 1]!
      out[(y * width + x) * 4 + 2] = cur[x * bpp + 2]!
      out[(y * width + x) * 4 + 3] = bpp === 4 ? cur[x * bpp + 3]! : 255
    }
    prev.set(cur)
  }
  return { width, height, data: out }
}

export const SYNTHETIC_W = 440
export const SYNTHETIC_H = 614
const W = SYNTHETIC_W
const H = SYNTHETIC_H
/** A synthetic card in two printings that differ only in sparse glyph-like marks in the set-number corner. */
export function syntheticCard(variant: number): RGBAImage {
  const data = new Uint8ClampedArray(W * H * 4)
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      // A textured "artwork" and frame, identical in both printings.
      const v = 128 + 60 * Math.sin(x / 9) * Math.cos(y / 13) + 40 * Math.sin((x + 2 * y) / 23)
      let r = v
      let g = 255 - v
      let b = (x * y) % 200
      if (y > 40 && y < 300 && x > 30 && x < 410) {
        r = 200 * (((x >> 4) + (y >> 4)) & 1)
        g = 90
        b = 255 - r
      }
      // The set-number corner (bottom left): a different code per printing.
      // Sparse glyph-like marks, every other one differing (dense differences are dropped as texture).
      if (y > 560 && y < 600 && x > 20 && x < 200) {
        const slot = Math.floor((x - 24) / 30)
        const digits = variant === 0 ? [0, 3, 1, 4, 2] : [2, 3, 4, 4, 0]
        const top = 565 + 6 * (digits[slot] ?? 0)
        const inMark = slot >= 0 && slot < 5 && (x - 24) % 30 < 7 && y >= top && y < top + 3
        r = g = b = inMark ? 20 : 235
      }
      data.set([r, g, b, 255], i)
    }
  return { width: W, height: H, data }
}
