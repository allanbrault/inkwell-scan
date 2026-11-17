/**
 * The benchmark's harness page (bench.html): the engine over still images,
 * for the card benchmark's engine runner (detector/bench/score/run_engine.ts)
 * to drive from Playwright. Nothing to click; it loads the same files from
 * public/ as the demo page:
 *
 *   await bench.setGame('riftbound')                  // the learned recognizer, the trained bank if present
 *   await bench.setGame('riftbound', 'hash')          // the perceptual-hash database
 *   await bench.setGame('mtg', 'embedding', 'zeroshot')
 *   bench.reset()                                     // a fresh engine state (a new frame sequence)
 *   await bench.scan('/frame.jpg')                    // one scan of a whole frame: { tracks, timings }
 *   await bench.describe('riftbound')                 // which files it runs: SHA-256s, the bank's fingerprint
 *
 * `?profile=<scanner profile id>` runs another detector than the default.
 * Frames are scanned at their own size.
 */
import { getCardEmbeddingBankPath, getCardHashPath, type EmbeddingBankVariant } from '@inkwell/scan-core/game-assets'
import type { RecognizerEngine } from '@inkwell/scan-core/recognizer-engine'
import { ScanEngine, type ScanEngineStatus } from '@inkwell/scan-core/scan-engine/engine'
import { SCAN_CORE_WORKERS } from '@inkwell/scan-core/scan-engine/workers'
import { DEFAULT_SCANNER_PROFILE_ID, modelBasePath, resolveScannerProfile } from '@inkwell/scan-core/scanner-profiles'
import { bankMeta, preflight } from './runtime-files'

const log = document.getElementById('log')!
const say = (line: string) => {
  log.textContent += `${line}\n`
}

const profileId = new URLSearchParams(location.search).get('profile') ?? DEFAULT_SCANNER_PROFILE_ID
let lastStatus: ScanEngineStatus | null = null
const engine = new ScanEngine({
  workers: SCAN_CORE_WORKERS,
  profileId,
  onStatus: (status) => {
    lastStatus = status
    say(JSON.stringify(status))
  },
})

async function pixelsOf(url: string) {
  const image = await createImageBitmap(await (await fetch(url)).blob())
  const canvas = new OffscreenCanvas(image.width, image.height)
  const context = canvas.getContext('2d')!
  context.drawImage(image, 0, 0)
  return context.getImageData(0, 0, image.width, image.height)
}

async function fileSha256(path: string): Promise<{ path: string; sha256: string; bytes: Uint8Array } | null> {
  const response = await fetch(path, { cache: 'no-store' })
  if (!response.ok) return null
  const buffer = await response.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))
  return { path, sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''), bytes }
}

const bench = {
  /** Switch game; resolves once the detector and the recognizer are loaded. Throws on a missing file. */
  async setGame(game: string, recognizer: RecognizerEngine | 'phash' = 'embedding', bankVariant?: EmbeddingBankVariant | null) {
    const engineKind: RecognizerEngine = recognizer === 'embedding' ? 'embedding' : 'hash'
    const files = await preflight({ game, recognizer: engineKind, profileId })
    if (!files.ok) {
      const missing = files.checks.filter((check) => check.required && !check.found).map((check) => `${check.label}: ${check.path} (${check.source})`)
      throw new Error(`missing in demo/public: ${missing.join('; ')}`)
    }
    say(`game ${game}, recognizer ${engineKind}${engineKind === 'embedding' ? `, bank ${bankVariant ?? files.bankVariant}` : ''}, detector ${profileId}`)
    await engine.setGame(game, { recognizer: engineKind, bankVariant: bankVariant ?? files.bankVariant })
    if (lastStatus?.phase === 'error') throw new Error(lastStatus.message)
  },
  /**
   * What a run of this game measures: the detector and recognizer files by
   * SHA-256, and the bank's model, accept rule, crop and fingerprint (written
   * by recognizer/recog/bank.py --release; absent from banks built otherwise).
   * The benchmark runner stores it in run.json, so two runs, or a run and the
   * README, can be told apart or matched.
   */
  async describe(game: string, recognizer: RecognizerEngine | 'phash' = 'embedding', bankVariant?: EmbeddingBankVariant | null) {
    const detectorPath = `${modelBasePath(resolveScannerProfile(profileId, { allowExperimental: true }))}/model.tflite`
    const detector = await fileSha256(detectorPath)
    const out: Record<string, unknown> = { profile: profileId, detector: detector && { path: detector.path, sha256: detector.sha256 } }
    if (recognizer !== 'embedding') {
      const hashes = await fileSha256(getCardHashPath(game))
      return { ...out, hashDatabase: hashes && { path: hashes.path, sha256: hashes.sha256 } }
    }
    const files = await preflight({ game, recognizer: 'embedding', profileId })
    const bank = await fileSha256(getCardEmbeddingBankPath(game, bankVariant ?? files.bankVariant ?? 'trained'))
    if (!bank) return { ...out, bank: null }
    const meta = bankMeta(bank.bytes)
    const model = await fileSha256(`/models/${meta.modelName}/model.tflite`)
    return {
      ...out,
      recognizer: { path: `/models/${meta.modelName}/model.tflite`, sha256: model?.sha256 ?? null },
      bank: {
        path: bank.path, sha256: bank.sha256, rows: meta.count, accept: meta.accept ?? null, cropMode: meta.cropMode ?? 'quad',
        fingerprint: meta.fingerprint ?? null,
      },
    }
  },
  reset: () => engine.reset(),
  setPrintPreference: (game: string, ranks: Record<string, number> | null) => engine.setPrintPreference(game, ranks),
  async scan(url: string) {
    const image = await pixelsOf(url)
    return engine.scan(image.data.buffer as ArrayBuffer, image.width, image.height)
  },
}

;(window as unknown as { bench: typeof bench }).bench = bench
