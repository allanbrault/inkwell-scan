/**
 * The precise check's OpenCV steps with the real OpenCV.js, run as a script
 * (print-check.test.ts spawns it: importing OpenCV.js ends a `bun test`
 * process silently). Prints one `ok ...` line per check, exits 1 on a failure.
 *
 *   bun src/print-check/opencv-check.ts
 *
 * 1. A synthetic card placed in a larger frame, upright and upside down, is
 *    rectified from its quad with the look's quarter turns (rectifyForPrintCheck),
 *    brought to the work frame (toPrintCheckWork) and checked: printing 1 is
 *    filed "Auto" when the turn is given, and not when an upside-down card is
 *    checked as if upright.
 * 2. When the shared fixtures are present (the monorepo's ios/ tree), two end-to-end
 *    cases at app size (references 600x825, the photo 733x1024, so the area
 *    resize runs) file the printing the fixture files.
 */
import cv from '@techstark/opencv-js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { printCheckRule, runPrintCheck, type RGBAImage } from '../print-check'
import { rectifyForPrintCheck, toPrintCheckWork } from './opencv'
import { readPng, syntheticCard, SYNTHETIC_H as H, SYNTHETIC_W as W } from './test-support'

const failures: string[] = []
function check(name: string, ok: boolean, detail: unknown): void {
  if (ok) console.log(`ok ${name}`)
  else {
    failures.push(name)
    console.log(`FAIL ${name}: ${JSON.stringify(detail)}`)
  }
}

const started = Date.now()
while (!(cv as { getBuildInformation?: unknown }).getBuildInformation) {
  if (Date.now() - started > 20_000) {
    console.log('FAIL OpenCV.js did not load')
    process.exit(1)
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
}

function fromMat(mat: InstanceType<typeof cv.Mat>, width: number, height: number): RGBAImage {
  return { width, height, data: new Uint8ClampedArray(mat.data) }
}

// 1. Synthetic, rectified from a quad.
const rule = printCheckRule({
  alpha: 25.8, bSet: 27.2, qmin: 0.6, gmin: 0.5, autoGuard: 0.5, pStar: 0.97, autoLayouts: ['band', 'left', 'right'],
  tempered: { alpha: 5.8, bSet: 25.2, alphaEmbed: 7.5, guardLow: 0.5, guardHigh: 0.9 }, pAuto: 0.8, autoMargin: 0.5,
})
const refs = [syntheticCard(0), syntheticCard(1)]
const frameW = 900
const frameH = 1100
const quad = [{ x: 180, y: 160 }, { x: 760, y: 190 }, { x: 740, y: 990 }, { x: 150, y: 960 }]
function place(upsideDown: boolean): RGBAImage {
  const corners = upsideDown ? [quad[2]!, quad[3]!, quad[0]!, quad[1]!] : quad
  const src = new cv.Mat(H, W, cv.CV_8UC4)
  src.data.set(refs[1]!.data)
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W, 0, W, H, 0, H])
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, corners.flatMap((p) => [p.x, p.y]))
  const m = cv.getPerspectiveTransform(from, to)
  const out = new cv.Mat()
  cv.warpPerspective(src, out, m, new cv.Size(frameW, frameH), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(40, 60, 40, 255))
  const image = fromMat(out, frameW, frameH)
  for (const mat of [src, from, to, m, out]) mat.delete()
  return image
}
const zone = { x: 0, y: 0.9, w: 0.5, h: 0.09 }
for (const [name, upsideDown, turns, filed] of [
  ['synthetic upright', false, 0, 1],
  ['synthetic upside down', true, 2, 1],
  ['synthetic upside down, turn not given', true, 0, null],
] as const) {
  const photo = rectifyForPrintCheck(cv, place(upsideDown), quad, turns)
  const portrait = photo !== null && photo.height > photo.width && Math.max(photo.width, photo.height) <= 1024
  const o = photo && runPrintCheck({ references: refs, photo: toPrintCheckWork(cv, photo), scores: [0.62, 0.6], setNumber: zone, layout: 'left' }, rule)
  check(name, portrait && o?.autoIndex === filed, { size: photo && [photo.width, photo.height], auto: o?.autoIndex, p: o?.probabilities })
}

// 2. The shared fixtures at app size.
const fixtures = join(import.meta.dir, '..', '..', '..', '..', 'ios', 'ScanKit', 'Tests', 'ScanKitTests', 'Fixtures')
if (existsSync(join(fixtures, 'print-autocheck.json'))) {
  const f = JSON.parse(readFileSync(join(fixtures, 'print-autocheck.json'), 'utf8'))
  const resize = (image: RGBAImage, w: number, h: number): RGBAImage => {
    const src = new cv.Mat(image.height, image.width, cv.CV_8UC4)
    src.data.set(image.data)
    const out = new cv.Mat()
    cv.resize(src, out, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR)
    const result = fromMat(out, w, h)
    src.delete()
    out.delete()
    return result
  }
  const fixtureRule = printCheckRule({
    alpha: f.model.weights[0], bSet: f.model.weights[1], qmin: 0.6, gmin: 0.5,
    autoGuard: f.model.autoGuard, pStar: f.model.pStar, autoLayouts: f.model.autoLayouts,
  })
  for (const c of f.endToEnd.filter((e: { name: string }) => e.name === 'sm1-24' || e.name === 'bw10-85')) {
    const dir = join(fixtures, 'print-autocheck-cases', String(c.dir).replace('cases/', ''))
    const references = c.candidates.map((_: string, i: number) => toPrintCheckWork(cv, resize(readPng(join(dir, `ref${i}.png`)), 600, 825)))
    const photo = toPrintCheckWork(cv, resize(readPng(join(dir, 'photo.png')), 733, 1024))
    const [x, y, w, h] = c.zones.setNumber as number[]
    const o = runPrintCheck({ references, photo, scores: c.scores, setNumber: { x: x!, y: y!, w: w!, h: h! }, layout: c.layout }, fixtureRule)
    const auto = o.autoIndex === null ? null : c.candidates[o.autoIndex]
    check(`app-sized ${c.name}`, auto === (c.expect.auto ?? null), { auto, expected: c.expect.auto, p: o.rawProbabilities })
  }
}

process.exit(failures.length ? 1 : 0)
