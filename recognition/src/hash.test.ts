/**
 * The parity suite.
 *
 * `hash.ts` generalizes `lorcana generate-card-hashes`, and the only thing that
 * makes the generalization safe is proof that it still produces the exact same
 * bits. The committed public/lorcana/card_hashes_complete.json was built by the
 * old generator and is what the browser matcher and the mobile scanner ship
 * against, so a handful of its entries are re-derived here and compared field
 * by field. If this suite fails, hash.ts is wrong — never the expectations.
 *
 * The Lorcana thumbnails are gitignored (~6 GB of card art), so the parity
 * tests skip loudly when they are absent. Everything else synthesizes its own
 * images and always runs. No network, ever.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { HashMode } from '@inkwell/lorcana-toolkit/common/utils/imageHashing'

import {
  buildReverseIndexes,
  DEFAULT_CROPS,
  hashBitLength,
  hashImageFile,
  hashPrints,
  writeHashDatabase,
} from './hash'
import { hashDatabasePath } from './paths'
import { REPO_ROOT } from './paths'
import type { CardHash, PrintRef } from './types'

// ==================================================
// (a) PARITY WITH THE COMMITTED LORCANA DATABASE
// ==================================================

const LORCANA_THUMBNAILS = path.join(REPO_ROOT, 'public/lorcana/images/cards/en/thumbnail')
const LORCANA_HASH_DB = path.join(REPO_ROOT, 'public/lorcana/card_hashes_complete.json')

/** phash_only, hashSize 16, Lorcana crop geometry — the file's own metadata. */
const PARITY_CARD_IDS = ['1-1', '1-2', '1-3', '2-55'] as const

const parityImagesPresent = PARITY_CARD_IDS.every((id) =>
  existsSync(path.join(LORCANA_THUMBNAILS, `${id}.webp`)),
)
const parityDbPresent = existsSync(LORCANA_HASH_DB)
const skipParity = !parityImagesPresent || !parityDbPresent

if (skipParity) {
  console.warn(
    `[hash.test] Skipping parity tests: ${
      parityDbPresent
        ? `card art missing from ${LORCANA_THUMBNAILS} (gitignored, run "bun run lorcana images")`
        : `hash database missing at ${LORCANA_HASH_DB}`
    }`,
  )
}

describe('parity with lorcana generate-card-hashes', () => {
  let expected: Record<string, CardHash>

  beforeAll(async () => {
    if (skipParity) return
    const db = await Bun.file(LORCANA_HASH_DB).json()
    expected = db.cards

    // The parity constants below are only valid for this file's metadata.
    expect(db.hashMode).toBe('phash_only')
    expect(db.hashSize).toBe(16)
    expect(db.hashBitLength).toBe(256)
  })

  for (const cardId of PARITY_CARD_IDS) {
    test.skipIf(skipParity)(
      `${cardId} reproduces all 8 hash fields exactly`,
      async () => {
        const actual = await hashImageFile(path.join(LORCANA_THUMBNAILS, `${cardId}.webp`), {
          hashMode: HashMode.PHASH_ONLY,
          crops: DEFAULT_CROPS,
          hashSize: 16,
        })

        const want = expected[cardId]
        expect(want).toBeDefined()
        // Compare whole objects so a failure names every drifting field at once.
        expect(actual).toEqual(want!)
        expect(actual.hash).toHaveLength(64) // 256 bits of hex
      },
      30_000,
    )
  }

  test.skipIf(skipParity)('crop ratios are the ones the database was built with', () => {
    expect(DEFAULT_CROPS.top).toBe(250 / 367)
    expect(DEFAULT_CROPS.left).toBe(342 / 512)
  })
})

// ==================================================
// (b) UNIT TESTS — always run, synthesized images
// ==================================================

let tmpDir: string
let imageRootDir: string
let gameImageDir: string

/** A deterministic, visually distinct little card. */
async function writeTestImage(target: string, seed: number): Promise<void> {
  const sharp = (await import('sharp')).default
  const width = 48
  const height = 64
  const raw = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3
      raw[i] = (x * 5 + seed * 37) % 256
      raw[i + 1] = (y * 3 + seed * 11) % 256
      raw[i + 2] = (x * y + seed * 91) % 256
    }
  }
  await mkdir(path.dirname(target), { recursive: true })
  await sharp(raw, { raw: { width, height, channels: 3 } }).webp().toFile(target)
}

beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'card-recognition-hash-'))
  imageRootDir = path.join(tmpDir, 'images')
  // paths.printImagePath nests by game under the image root.
  gameImageDir = path.join(imageRootDir, 'lorcana')
  await mkdir(gameImageDir, { recursive: true })

  await writeTestImage(path.join(gameImageDir, 'ok-1.webp'), 1)
  await writeTestImage(path.join(gameImageDir, 'ok-2.webp'), 2)
  // A file with the right extension and the wrong bytes: sharp must reject it.
  await writeFile(path.join(gameImageDir, 'corrupt.webp'), 'not an image at all')
})

afterAll(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
})

const basePrints = (): PrintRef[] => [
  { printId: 'ok-1', cardId: 'ok-1' },
  { printId: 'ok-2', cardId: 'ok-2' },
  { printId: 'absent', cardId: 'absent' },
  { printId: 'corrupt', cardId: 'corrupt' },
]

describe('hashPrints', () => {
  test('counts hashed, missing and failed without throwing', async () => {
    const result = await hashPrints({
      gameId: 'lorcana',
      prints: basePrints(),
      hashMode: HashMode.PHASH_ONLY,
      crops: DEFAULT_CROPS,
      imageDir: imageRootDir,
      concurrency: 2,
    })

    expect(result.hashed).toBe(2)
    expect(result.missing).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]!.printId).toBe('corrupt')
    expect(Object.keys(result.database.cards).sort()).toEqual(['ok-1', 'ok-2'])
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
  }, 30_000)

  test('reports progress once per print, missing ones included', async () => {
    const seen: Array<[number, number]> = []
    await hashPrints({
      gameId: 'lorcana',
      prints: basePrints(),
      hashMode: HashMode.PHASH_ONLY,
      crops: DEFAULT_CROPS,
      imageDir: imageRootDir,
      concurrency: 1,
      onProgress: (done, total) => seen.push([done, total]),
    })

    expect(seen).toHaveLength(4)
    expect(seen.at(-1)).toEqual([4, 4])
  }, 30_000)

  test('honours localPath ahead of the resolved image directory', async () => {
    const result = await hashPrints({
      gameId: 'mtg',
      prints: [
        { printId: 'via-local', cardId: 'via-local', localPath: path.join(gameImageDir, 'ok-1.webp') },
      ],
      hashMode: HashMode.PHASH_ONLY,
      crops: DEFAULT_CROPS,
      // Deliberately wrong root: localPath must win.
      imageDir: path.join(tmpDir, 'nowhere'),
    })

    expect(result.hashed).toBe(1)
    expect(result.missing).toBe(0)
    expect(result.database.cards['via-local']).toBeDefined()
  }, 30_000)

  test('omits `prints` when every printId equals its cardId', async () => {
    const result = await hashPrints({
      gameId: 'lorcana',
      prints: [
        { printId: 'ok-1', cardId: 'ok-1' },
        { printId: 'ok-2', cardId: 'ok-2' },
      ],
      hashMode: HashMode.PHASH_ONLY,
      crops: DEFAULT_CROPS,
      imageDir: imageRootDir,
    })

    expect(result.database.prints).toBeUndefined()
    expect(result.database.gameId).toBe('lorcana')
  }, 30_000)

  test('emits `prints` when a printId differs from its cardId', async () => {
    const result = await hashPrints({
      gameId: 'mtg',
      prints: [
        { printId: 'ok-1', cardId: 'oracle-a', localPath: path.join(gameImageDir, 'ok-1.webp') },
        { printId: 'ok-2', cardId: 'oracle-a', localPath: path.join(gameImageDir, 'ok-2.webp') },
      ],
      hashMode: HashMode.PHASH_ONLY,
      crops: DEFAULT_CROPS,
    })

    expect(result.database.prints).toEqual({ 'ok-1': 'oracle-a', 'ok-2': 'oracle-a' })
  }, 30_000)

  test('cards are sorted naturally, so output is deterministic', async () => {
    const result = await hashPrints({
      gameId: 'lorcana',
      prints: [
        { printId: 'ok-2', cardId: 'ok-2' },
        { printId: 'ok-1', cardId: 'ok-1' },
      ],
      hashMode: HashMode.PHASH_ONLY,
      crops: DEFAULT_CROPS,
      imageDir: imageRootDir,
    })

    expect(Object.keys(result.database.cards)).toEqual(['ok-1', 'ok-2'])
  }, 30_000)
})

type HashDatabaseMode = 'dhash_only' | 'phash_only' | 'dual' | 'ahash_only'

describe('hash metadata', () => {
  const cases: Array<[HashMode, HashDatabaseMode, number, number]> = [
    [HashMode.PHASH_ONLY, 'phash_only', 16, 256],
    [HashMode.DHASH_ONLY, 'dhash_only', 16, 256],
    [HashMode.AHASH_ONLY, 'ahash_only', 16, 256],
    [HashMode.DUAL, 'dual', 16, 512],
  ]

  for (const [mode, label, size, bits] of cases) {
    test(`${label} records hashSize ${size} and hashBitLength ${bits}`, async () => {
      const result = await hashPrints({
        gameId: 'lorcana',
        prints: [{ printId: 'ok-1', cardId: 'ok-1' }],
        hashMode: mode,
        crops: DEFAULT_CROPS,
        imageDir: imageRootDir,
        hashSize: size,
      })

      expect(result.database.hashMode).toBe(label)
      expect(result.database.hashSize).toBe(size)
      expect(result.database.hashBitLength).toBe(bits)
      expect(result.database.version).toBe('2.0.0')
      expect(Date.parse(result.database.generatedAt)).not.toBeNaN()
      // Hex string is one char per 4 bits.
      expect(result.database.cards['ok-1']!.hash).toHaveLength(bits / 4)
    }, 30_000)
  }

  test('a non-default hashSize scales the bit length', () => {
    expect(hashBitLength(24, HashMode.PHASH_ONLY)).toBe(576)
    expect(hashBitLength(24, HashMode.DUAL)).toBe(1152)
  })
})

describe('buildReverseIndexes', () => {
  const hashOf = (overrides: Partial<CardHash>): CardHash => ({
    hash: 'aaaa',
    hash_flipped: 'bbbb',
    hash_zoom2: 'cccc',
    hash_zoom2_flipped: 'dddd',
    hash_zoom4: 'eeee',
    hash_zoom4_flipped: 'ffff',
    top_hash: 'tttt',
    left_hash: 'llll',
    ...overrides,
  })

  test('indexes the six full-frame variants plus top and left', () => {
    const { full_hashes, top_hashes, left_hashes } = buildReverseIndexes({ a: hashOf({}) })

    expect(Object.keys(full_hashes).sort()).toEqual(['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee', 'ffff'])
    expect(full_hashes['aaaa']).toEqual(['a'])
    expect(top_hashes).toEqual({ tttt: ['a'] })
    expect(left_hashes).toEqual({ llll: ['a'] })
  })

  test('groups colliding hashes under one entry', () => {
    const { full_hashes, top_hashes } = buildReverseIndexes({
      a: hashOf({}),
      b: hashOf({ hash_zoom4: 'zzzz' }),
    })

    expect(full_hashes['aaaa']).toEqual(['a', 'b'])
    expect(full_hashes['eeee']).toEqual(['a'])
    expect(full_hashes['zzzz']).toEqual(['b'])
    expect(top_hashes['tttt']).toEqual(['a', 'b'])
  })

  test('does not list a card twice when its own variants collide', () => {
    const { full_hashes } = buildReverseIndexes({
      a: hashOf({ hash_flipped: 'aaaa', hash_zoom2: 'aaaa' }),
    })

    expect(full_hashes['aaaa']).toEqual(['a'])
  })
})

describe('writeHashDatabase', () => {
  test('round-trips through a tmp+rename write and leaves no tmp file', async () => {
    const result = await hashPrints({
      gameId: 'lorcana',
      prints: [{ printId: 'ok-1', cardId: 'ok-1' }],
      hashMode: HashMode.PHASH_ONLY,
      crops: DEFAULT_CROPS,
      imageDir: imageRootDir,
    })

    const target = path.join(tmpDir, 'nested', 'card_hashes_complete.json')
    const written = await writeHashDatabase('lorcana', result.database, target)

    expect(written.path).toBe(target)
    expect(existsSync(target)).toBe(true)
    expect(existsSync(`${target}.tmp`)).toBe(false)

    const text = await Bun.file(target).text()
    expect(Buffer.byteLength(text)).toBe(written.bytes)
    // Minified: pretty-printing costs ~17 MB at MTG scale.
    expect(text).not.toContain('\n')
    expect(JSON.parse(text)).toEqual(result.database)
  }, 30_000)
})

describe('hashDatabasePath', () => {
  const ORIGINAL = process.env.RECOGNITION_OUTPUT_DIR

  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env.RECOGNITION_OUTPUT_DIR
    else process.env.RECOGNITION_OUTPUT_DIR = ORIGINAL
  })

  test('defaults to the repo data tree, which is where a build looks', () => {
    delete process.env.RECOGNITION_OUTPUT_DIR
    expect(hashDatabasePath('mtg')).toContain(path.join('mtg', 'recognition', 'card_hashes_complete.json'))
  })

  test('an output root gives every game its own file, so `all` cannot collide', () => {
    delete process.env.RECOGNITION_OUTPUT_DIR
    const root = '/mnt/drive/recognition'
    const paths = (['lorcana', 'riftbound', 'pokemon', 'mtg'] as const).map((game) =>
      hashDatabasePath(game, root),
    )
    expect(new Set(paths).size).toBe(4)
    expect(paths[3]).toBe(path.join(root, 'mtg', 'card_hashes_complete.json'))
  })

  test('RECOGNITION_OUTPUT_DIR is the default output root, and the argument wins', () => {
    process.env.RECOGNITION_OUTPUT_DIR = '/from/env'
    expect(hashDatabasePath('pokemon')).toBe(path.join('/from/env', 'pokemon', 'card_hashes_complete.json'))
    expect(hashDatabasePath('pokemon', '/explicit')).toBe(
      path.join('/explicit', 'pokemon', 'card_hashes_complete.json'),
    )
  })
})
