/**
 * Hashing, for every game.
 *
 * This is `lorcana generate-card-hashes` generalized — same algorithm, same
 * eight variants, same database shape, but driven by a `PrintRef[]` instead of
 * a directory listing and with per-game crop ratios instead of Lorcana's
 * hard-coded ones.
 *
 * The hashes MUST stay bit-exact with what the Lorcana generator produces:
 * the scan engine (@inkwell/scan-core) and the mobile scanner already match against databases
 * built by it, and a one-bit drift silently destroys recognition accuracy. So
 * the primitives are IMPORTED from the toolkit rather than copied — the two
 * stay in lockstep forever — and hash.test.ts asserts parity against real
 * entries in the committed public/lorcana/card_hashes_complete.json.
 *
 * Order of operations is load-bearing and matches the original exactly:
 *   sharp -> ensureAlpha -> raw RGBA -> ImageData
 *   -> normalizeImageForHashing (256x256) FIRST
 *   -> then the eight variants off that normalized copy
 *   -> hashImageDataDetailed (which normalizes again internally)
 */
import { existsSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  cropImageData,
  DEFAULT_HASH_SIZE,
  HashMode,
  hashImageDataDetailed,
  normalizeImageForHashing,
  rotateImageData,
  zoomImageData,
} from '@inkwell/lorcana-toolkit/common/utils/imageHashing'
import type { HashResult } from '@inkwell/lorcana-toolkit/common/utils/imageHashing'

import { encodeHashDatabase } from '@inkwell/scan-core/hash-db-binary'
import { hashDatabasePath, packedDatabasePath, resolvePrintImagePath } from './paths'
import type { CardHash, HashDatabase, PrintRef, RecognitionGameId } from './types'

/** Bumped only alongside a shape change the matchers must know about. */
export const HASH_DATABASE_VERSION = '2.0.0'

/** Lorcana's geometry: art + title band, and the left band of a location card. */
export const DEFAULT_CROPS = { top: 250 / 367, left: 342 / 512 } as const

/** Hashing is CPU-bound and each image holds a 512x512-ish RGBA buffer. */
export const DEFAULT_CONCURRENCY = 4

// ==================================================
// POLYFILLS FOR NODE/BUN ENVIRONMENT
// ==================================================

let polyfillsInstalled = false

/**
 * Lifted verbatim from the Lorcana generator. The transforms in imageHashing
 * need ImageData and OffscreenCanvas; node-canvas provides the latter and is
 * loaded lazily so importing this module stays cheap.
 */
export async function installPolyfills(): Promise<void> {
  if (polyfillsInstalled) return
  polyfillsInstalled = true

  if (typeof globalThis.ImageData === 'undefined') {
    globalThis.ImageData = class ImageData {
      readonly data: Uint8ClampedArray
      readonly width: number
      readonly height: number

      constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, height?: number) {
        if (dataOrWidth instanceof Uint8ClampedArray) {
          this.data = dataOrWidth
          this.width = widthOrHeight
          this.height = height!
        } else {
          this.width = dataOrWidth
          this.height = widthOrHeight
          this.data = new Uint8ClampedArray(dataOrWidth * widthOrHeight * 4)
        }
      }
    } as any
  }

  if (typeof globalThis.OffscreenCanvas === 'undefined') {
    const { createCanvas } = await import('canvas')

    // Return the actual node-canvas Canvas directly: node-canvas's drawImage
    // type-checks its argument strictly and rejects a wrapper.
    globalThis.OffscreenCanvas = function OffscreenCanvas(width: number, height: number) {
      return createCanvas(width, height)
    } as any
  }
}

// ==================================================
// IMAGE LOADING
// ==================================================

/**
 * Load an image off disk with sharp and hand it over as ImageData, exactly as
 * the browser would see it. ensureAlpha() is required: without it a JPEG
 * decodes to 3 channels, the RGBA stride is wrong, and every hash drifts.
 */
async function loadImageAsImageData(imagePath: string): Promise<ImageData> {
  const sharp = (await import('sharp')).default

  const image = sharp(imagePath)
  const metadata = await image.metadata()

  if (!metadata.width || !metadata.height) {
    throw new Error('Failed to get image dimensions')
  }

  const { data, info } = await image
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  return new ImageData(new Uint8ClampedArray(data), info.width, info.height) as ImageData
}

/** The mode picks exactly one field; the fallback chain matches the original. */
function pickHash(result: HashResult): string {
  return result.combined || result.phash || result.dhash || result.ahash || ''
}

// ==================================================
// HASH GENERATION
// ==================================================

export interface HashImageOptions {
  hashMode: HashMode
  /** Fractions of the normalized image kept for the partial variants. */
  crops: { top: number; left: number }
  hashSize?: number
}

/**
 * Hash one image file into the eight variants. Crop ratios are per-game;
 * everything else is fixed by the matchers.
 */
export async function hashImageFile(
  imagePath: string,
  options: HashImageOptions,
): Promise<CardHash> {
  await installPolyfills()

  const hashSize = options.hashSize ?? DEFAULT_HASH_SIZE
  const { hashMode, crops } = options

  const imageData = await loadImageAsImageData(imagePath)

  // Normalize FIRST so every variant is derived from one canonical raster —
  // this is what makes node and the browser agree.
  const normalized = normalizeImageForHashing(imageData)

  const hash = pickHash(hashImageDataDetailed(normalized, hashSize, hashMode))

  const flipped = rotateImageData(normalized, 180)
  const hash_flipped = pickHash(hashImageDataDetailed(flipped, hashSize, hashMode))

  const zoom2 = zoomImageData(normalized, 2)
  const hash_zoom2 = pickHash(hashImageDataDetailed(zoom2, hashSize, hashMode))

  const zoom2Flipped = rotateImageData(zoom2, 180)
  const hash_zoom2_flipped = pickHash(hashImageDataDetailed(zoom2Flipped, hashSize, hashMode))

  const zoom4 = zoomImageData(normalized, 4)
  const hash_zoom4 = pickHash(hashImageDataDetailed(zoom4, hashSize, hashMode))

  const zoom4Flipped = rotateImageData(zoom4, 180)
  const hash_zoom4_flipped = pickHash(hashImageDataDetailed(zoom4Flipped, hashSize, hashMode))

  // Top band (portrait cards) and left band (landscape location cards).
  const topCropped = cropImageData(normalized, 1, crops.top)
  const top_hash = pickHash(hashImageDataDetailed(topCropped, hashSize, hashMode))

  const leftCropped = cropImageData(normalized, crops.left, 1)
  const left_hash = pickHash(hashImageDataDetailed(leftCropped, hashSize, hashMode))

  return {
    hash,
    hash_flipped,
    hash_zoom2,
    hash_zoom2_flipped,
    hash_zoom4,
    hash_zoom4_flipped,
    top_hash,
    left_hash,
  }
}

// ==================================================
// REVERSE INDEXES
// ==================================================

/**
 * Reverse indexes the matchers read: the six full-frame variants share one
 * index, the two partial crops get their own. Semantics are identical to the
 * Lorcana generator, collisions included — one hash can name several cards.
 */
export function buildReverseIndexes(
  cards: Record<string, CardHash>,
): Pick<HashDatabase, 'full_hashes' | 'top_hashes' | 'left_hashes'> {
  const full_hashes: Record<string, string[]> = {}
  const top_hashes: Record<string, string[]> = {}
  const left_hashes: Record<string, string[]> = {}

  const push = (index: Record<string, string[]>, hash: string, cardId: string) => {
    if (!index[hash]) {
      index[hash] = []
    }
    if (!index[hash]!.includes(cardId)) {
      index[hash]!.push(cardId)
    }
  }

  for (const [cardId, hashes] of Object.entries(cards)) {
    const fullHashVariants = [
      hashes.hash,
      hashes.hash_flipped,
      hashes.hash_zoom2,
      hashes.hash_zoom2_flipped,
      hashes.hash_zoom4,
      hashes.hash_zoom4_flipped,
    ]

    for (const hash of fullHashVariants) {
      push(full_hashes, hash, cardId)
    }

    push(top_hashes, hashes.top_hash, cardId)
    push(left_hashes, hashes.left_hash, cardId)
  }

  return { full_hashes, top_hashes, left_hashes }
}

// ==================================================
// BATCH HASHING
// ==================================================

export interface HashPrintsOptions {
  gameId: RecognitionGameId
  prints: PrintRef[]
  hashMode: HashMode
  crops: { top: number; left: number }
  hashSize?: number
  /** Override the resolved image root; otherwise paths.ts decides. */
  imageDir?: string
  imageFormat?: string
  concurrency?: number
  onProgress?: (done: number, total: number) => void
}

export interface HashPrintsResult {
  database: HashDatabase
  hashed: number
  /** Prints with no image on disk. Expected at scale; never fatal. */
  missing: number
  failed: number
  failures: Array<{ printId: string; error: string }>
  elapsedMs: number
}

function resolvePrintImage(
  gameId: RecognitionGameId,
  print: PrintRef,
  imageFormat: string,
  imageDir?: string,
): string {
  return resolvePrintImagePath(gameId, print, imageFormat, imageDir)
}

/**
 * Hash every print that has an image on disk.
 *
 * A missing image is counted and skipped, never thrown: a 48k-print MTG run
 * must not die because a dozen art URLs 404'd. Work runs through a small pool
 * over a shared cursor rather than Promise.all — at MTG scale the difference
 * between bounded and unbounded is the difference between finishing and OOM.
 */
export async function hashPrints(options: HashPrintsOptions): Promise<HashPrintsResult> {
  const {
    gameId,
    prints,
    hashMode,
    crops,
    hashSize = DEFAULT_HASH_SIZE,
    imageDir,
    imageFormat = 'webp',
    concurrency = DEFAULT_CONCURRENCY,
    onProgress,
  } = options

  await installPolyfills()

  const startedAt = Date.now()
  const cards: Record<string, CardHash> = {}
  const cardIdByPrintId: Record<string, string> = {}
  const failures: Array<{ printId: string; error: string }> = []
  let hashed = 0
  let missing = 0
  let done = 0

  const total = prints.length
  let cursor = 0

  const worker = async () => {
    for (;;) {
      const index = cursor++
      if (index >= total) return

      const print = prints[index]!
      const imagePath = resolvePrintImage(gameId, print, imageFormat, imageDir)

      try {
        if (!existsSync(imagePath)) {
          missing++
        } else {
          cards[print.printId] = await hashImageFile(imagePath, { hashMode, crops, hashSize })
          cardIdByPrintId[print.printId] = print.cardId
          hashed++
        }
      } catch (error) {
        failures.push({
          printId: print.printId,
          error: error instanceof Error ? error.message : String(error),
        })
      }

      done++
      onProgress?.(done, total)
    }
  }

  const pool = Math.max(1, Math.min(concurrency, total || 1))
  await Promise.all(Array.from({ length: pool }, () => worker()))

  if (missing > 0) {
    console.warn(`[recognition] ${missing} of ${total} prints have no image on disk; skipped`)
  }
  if (failures.length > 0) {
    console.warn(`[recognition] ${failures.length} prints failed to hash; first: ${failures[0]!.printId} (${failures[0]!.error})`)
  }

  // Sort for a deterministic, diffable file — same comparator as the Lorcana
  // generator so its output stays byte-comparable.
  const sortedCards: Record<string, CardHash> = {}
  const sortedIds = Object.keys(cards).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }),
  )
  for (const printId of sortedIds) {
    sortedCards[printId] = cards[printId]!
  }

  const { full_hashes, top_hashes, left_hashes } = buildReverseIndexes(sortedCards)

  const database: HashDatabase = {
    cards: sortedCards,
    full_hashes,
    top_hashes,
    left_hashes,
    hashMode: hashMode as HashDatabase['hashMode'],
    hashSize,
    hashBitLength: hashBitLength(hashSize, hashMode),
    generatedAt: new Date().toISOString(),
    version: HASH_DATABASE_VERSION,
    gameId,
  }

  // Only carry the printId -> cardId map when it says something. For Lorcana
  // (and every other game but MTG) it is the identity, and omitting it keeps
  // the output byte-comparable with the legacy file.
  const hasDistinctPrints = sortedIds.some((printId) => cardIdByPrintId[printId] !== printId)
  if (hasDistinctPrints) {
    const printsMap: Record<string, string> = {}
    for (const printId of sortedIds) {
      printsMap[printId] = cardIdByPrintId[printId]!
    }
    database.prints = printsMap
  }

  return {
    database,
    hashed,
    missing,
    failed: failures.length,
    failures,
    elapsedMs: Date.now() - startedAt,
  }
}

/**
 * Fold freshly hashed prints into an existing database (`hashes --only-new`):
 * the daily update hashes only the cards a catalog refresh added, because the
 * art for the rest is not on a fresh machine. A print in both keeps its new
 * hashes; a print only in `existing` stays (a card a catalog dropped is still
 * a card someone can hold). The reverse indexes are rebuilt from the union and
 * the result sorts exactly like a full `hashPrints` run, so a merged database
 * and a rebuilt one are byte-identical when they hold the same hashes.
 */
export function mergeHashDatabases(
  existing: { cards: Record<string, CardHash>; hashMode: string; hashSize: number; prints?: Record<string, string> },
  added: HashDatabase,
): HashDatabase {
  if (existing.hashMode !== added.hashMode || existing.hashSize !== added.hashSize) {
    throw new Error(
      `cannot merge a ${added.hashMode}/${added.hashSize} database into a ${existing.hashMode}/${existing.hashSize} one`,
    )
  }
  const union: Record<string, CardHash> = { ...existing.cards, ...added.cards }
  const sortedIds = Object.keys(union).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
  const cards: Record<string, CardHash> = {}
  for (const printId of sortedIds) cards[printId] = union[printId]!

  const database: HashDatabase = {
    ...added,
    cards,
    ...buildReverseIndexes(cards),
  }
  delete database.prints
  // Same rule as hashPrints: the map is carried only when some print is not its own card.
  const cardIdOf = (printId: string) => added.prints?.[printId] ?? existing.prints?.[printId] ?? printId
  if (sortedIds.some((printId) => cardIdOf(printId) !== printId)) {
    database.prints = Object.fromEntries(sortedIds.map((printId) => [printId, cardIdOf(printId)]))
  }
  return database
}

/** DUAL concatenates dHash and pHash, so it is twice the bits. */
export function hashBitLength(hashSize: number, hashMode: HashMode): number {
  const algorithms = hashMode === HashMode.DUAL ? 2 : 1
  return hashSize * hashSize * algorithms
}

// ==================================================
// OUTPUT
// ==================================================

/** tmp + rename, pid-qualified so overlapping runs cannot publish each other's payload. */
async function writeAtomic(target: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${target}.${process.pid}.tmp`
  try {
    await writeFile(tmp, data)
    await rename(tmp, target)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

/**
 * Write the database next to the game's other recognition artifacts, in both
 * forms:
 *
 *   card_hashes_complete.json  minified JSON, read server-side (the scan debug
 *                              tool) and by anything that wants to eyeball it
 *   card_hashes_complete.bin   the packed form the recognition worker fetches
 *
 * The browser gets the packed one because the JSON is roughly 4.9x larger —
 * 80 MB for MTG, which no worker should be asked to download and JSON.parse.
 * Both are written from the same in-memory database, and the codec's round
 * trip is pinned by the scan engine's hash-db-binary.test.ts.
 */
export async function writeHashDatabase(
  gameId: RecognitionGameId,
  database: HashDatabase,
  outputPath?: string,
): Promise<{ path: string; bytes: number; packedPath: string; packedBytes: number; cards: number }> {
  const target = outputPath ? path.resolve(outputPath) : hashDatabasePath(gameId)
  await mkdir(path.dirname(target), { recursive: true })

  const json = JSON.stringify(database)
  await writeAtomic(target, json)

  const packedTarget = packedDatabasePath(target)
  const packed = encodeHashDatabase(database)
  await writeAtomic(packedTarget, packed)

  return {
    path: target,
    bytes: Buffer.byteLength(json),
    packedPath: packedTarget,
    packedBytes: packed.byteLength,
    cards: Object.keys(database.cards).length,
  }
}
