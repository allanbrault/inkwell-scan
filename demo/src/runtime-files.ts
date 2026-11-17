/**
 * Before any worker starts: are the files the engine is about to fetch there?
 * Each check names the URL, the file under demo/public/ it maps to, and where
 * to get it, so a missing model is a line on the page rather than a worker
 * error two minutes later.
 */
import {
  embeddingModelName,
  getCardBackListPath,
  getCardEmbeddingBankPath,
  getCardHashPath,
  getDefaultCardBackPaths,
  type EmbeddingBankVariant,
} from '@inkwell/scan-core/game-assets'
import type { RecognizerEngine } from '@inkwell/scan-core/recognizer-engine'
import { modelBasePath, resolveScannerProfile } from '@inkwell/scan-core/scanner-profiles'
import { loadCatalog, type CardNames } from './catalog'

export interface DemoSettings {
  game: string
  recognizer: RecognizerEngine
  profileId: string
}

export interface FileCheck {
  label: string
  /** The URL the engine fetches; the file is demo/public + this path. */
  path: string
  found: boolean
  /** A missing optional file does not stop the engine. */
  required: boolean
  note?: string
  /** Where the file comes from. */
  source: string
}

export interface Preflight {
  checks: FileCheck[]
  /** Which bank the learned recognizer reads (the trained one, else the zero-shot one). */
  bankVariant?: EmbeddingBankVariant
  names: CardNames
  /** Every required file is there. */
  ok: boolean
}

const LITERT_FILES = [
  'litert_wasm_internal.mjs',
  'litert_wasm_internal.wasm',
  'litert_wasm_compat_internal.mjs',
  'litert_wasm_compat_internal.wasm',
]

const IWEB_HEADER_BYTES = 32

/**
 * The recognizer model directory an embedding bank names (its metadata sits
 * right after the 32-byte header). `need` when `bytes` stops before the end of
 * the metadata.
 */
export function bankModelName(bytes: Uint8Array): { modelName: string } | { need: number } {
  if (bytes.byteLength < IWEB_HEADER_BYTES) return { need: IWEB_HEADER_BYTES }
  const magic = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)
  if (magic !== 'IWEB') throw new Error('not an embedding bank (bad magic)')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = IWEB_HEADER_BYTES + view.getUint32(16, true)
  if (end > bytes.byteLength) return { need: end }
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(IWEB_HEADER_BYTES, end))) as { model?: { run?: unknown; sha256?: unknown } }
  return { modelName: embeddingModelName(meta.model) }
}

/** Served, and not the HTML page a static host may answer for a missing file. */
async function exists(path: string): Promise<boolean> {
  try {
    const response = await fetch(path, { method: 'HEAD', cache: 'no-store' })
    return response.ok && !(response.headers.get('content-type') ?? '').includes('text/html')
  } catch {
    return false
  }
}

/** A whole bank's metadata, for the benchmark's record of what it ran (bench.ts describe). */
export function bankMeta(bytes: Uint8Array): {
  modelName: string
  count: number
  accept?: { tau: number; delta: number }
  cropMode?: string
  fingerprint?: Record<string, unknown>
} {
  const read = bankModelName(bytes)
  if ('need' in read) throw new Error('embedding bank is truncated')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(IWEB_HEADER_BYTES, IWEB_HEADER_BYTES + view.getUint32(16, true))))
  return { modelName: read.modelName, count: view.getUint32(12, true), accept: meta.accept, cropMode: meta.cropMode, fingerprint: meta.fingerprint }
}

async function readBankModelName(path: string): Promise<string> {
  let response = await fetch(path, { headers: { Range: 'bytes=0-65535' } })
  let read = bankModelName(new Uint8Array(await response.arrayBuffer()))
  if ('need' in read && response.status === 206) {
    response = await fetch(path)
    read = bankModelName(new Uint8Array(await response.arrayBuffer()))
  }
  if ('need' in read) throw new Error('embedding bank is truncated')
  return read.modelName
}

export async function preflight(settings: DemoSettings): Promise<Preflight> {
  const { game, recognizer } = settings
  const checks: FileCheck[] = []
  let bankVariant: EmbeddingBankVariant | undefined

  const litert = await Promise.all(LITERT_FILES.map(async (file) => ((await exists(`/litert-wasm/${file}`)) ? null : file)))
  const missingLitert = litert.filter((file): file is string => file !== null)
  checks.push({
    label: 'LiteRT.js runtime',
    path: '/litert-wasm/',
    found: missingLitert.length === 0,
    required: true,
    note: missingLitert.length ? `missing ${missingLitert.join(', ')}` : undefined,
    source: '`bun run --cwd engine vendor:litert`; `bun run demo` copies it here',
  })

  const profile = resolveScannerProfile(settings.profileId, { allowExperimental: true })
  const detectorPath = `${modelBasePath(profile)}/model.tflite`
  checks.push({
    label: `Detector (${profile.label})`,
    path: detectorPath,
    found: await exists(detectorPath),
    required: true,
    source: 'detector/ (or serve your own model under this directory name)',
  })
  const integrityPath = `${modelBasePath(profile)}/model-integrity.json`
  checks.push({
    label: 'Detector integrity manifest',
    path: integrityPath,
    found: await exists(integrityPath),
    required: false,
    note: 'optional: catches a truncated download',
    source: '`bun engine/scripts/write-model-integrity.ts <model dir>`',
  })

  if (recognizer === 'embedding') {
    for (const variant of ['trained', 'zeroshot'] as const) {
      if (await exists(getCardEmbeddingBankPath(game, variant))) {
        bankVariant = variant
        break
      }
    }
    const bankPath = getCardEmbeddingBankPath(game, bankVariant ?? 'trained')
    checks.push({
      label: bankVariant === 'zeroshot' ? 'Embedding bank (zero-shot)' : 'Embedding bank',
      path: bankPath,
      found: bankVariant !== undefined,
      required: true,
      note: bankVariant ? undefined : `or ${getCardEmbeddingBankPath(game, 'zeroshot')}; or use the hash recognizer`,
      source: 'recognizer/ (builds the bank with its model)',
    })
    if (bankVariant) {
      try {
        const modelName = await readBankModelName(bankPath)
        const modelPath = `/models/${modelName}/model.tflite`
        checks.push({
          label: 'Recognizer model (named by the bank)',
          path: modelPath,
          found: await exists(modelPath),
          required: true,
          source: 'recognizer/ (the run the bank was built with)',
        })
      } catch (error) {
        checks.push({
          label: 'Recognizer model (named by the bank)',
          path: bankPath,
          found: false,
          required: true,
          note: `cannot read the bank: ${error instanceof Error ? error.message : String(error)}`,
          source: 'recognizer/',
        })
      }
    }
    let backPath: string | undefined
    for (const path of [getCardBackListPath(game), ...getDefaultCardBackPaths(game)]) {
      if (await exists(path)) {
        backPath = path
        break
      }
    }
    checks.push({
      label: 'Card back',
      path: backPath ?? getDefaultCardBackPaths(game)[0]!,
      found: backPath !== undefined,
      required: false,
      note: backPath ? undefined : 'optional: without it a face-down card may be named as a card',
      source: `an image of the game's back (or ${getCardBackListPath(game)} listing several)`,
    })
  } else {
    const hashPath = getCardHashPath(game)
    checks.push({
      label: 'Hash database',
      path: hashPath,
      found: await exists(hashPath),
      required: true,
      source: 'recognition/ (packed card_hashes_complete.bin)',
    })
  }

  const catalog = await loadCatalog(game)
  checks.push({
    label: 'Card names',
    path: `/${game}/cards.json`,
    found: catalog.found,
    required: false,
    note: catalog.error ?? (catalog.found ? `${catalog.names.size} cards` : 'optional: labels show card ids without it'),
    source: 'cards/ (the game\'s catalog file)',
  })

  return { checks, bankVariant, names: catalog.names, ok: checks.every((check) => check.found || !check.required) }
}
