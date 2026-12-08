import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { createRequestGate, downloadPrints, type DownloadOptions } from './download'
import type { PrintRef } from './types'

/**
 * No network, ever: every test injects `fetchImage`. The fake CDN payload is a
 * real image made with sharp, so the re-encode path is exercised for real and
 * the written file can be decoded back.
 */
async function fakeCardBytes(width = 800, height = 1120): Promise<Uint8Array> {
  const png = await sharp({
    create: { width, height, channels: 3, background: { r: 20, g: 90, b: 160 } },
  })
    .png()
    .toBuffer()
  return new Uint8Array(png)
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'recognition-download-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function print(printId: string, extra: Partial<PrintRef> = {}): PrintRef {
  return { printId, cardId: printId, imageUrl: `https://cdn.test/${printId}.jpg`, ...extra }
}

function options(prints: PrintRef[], overrides: Partial<DownloadOptions> = {}): DownloadOptions {
  return {
    gameId: 'mtg',
    prints,
    requestIntervalMs: 0,
    concurrency: 4,
    width: 440,
    imageFormat: 'webp',
    imageDir: dir,
    retries: 0,
    quiet: true,
    fetchImage: async () => fakeCardBytes(),
    ...overrides,
  }
}

/** `imageDir` is the root; the downloader puts each game in its own subdirectory. */
function imagePath(printId: string): string {
  return path.join(dir, 'mtg', `${printId}.webp`)
}

describe('downloadPrints', () => {
  test('downloads and re-encodes to webp at the requested width', async () => {
    const result = await downloadPrints(options([print('alpha')]))

    expect(result.downloaded).toBe(1)
    expect(result.skipped).toBe(0)
    expect(result.failed).toBe(0)
    expect(result.bytes).toBeGreaterThan(0)

    const written = await readFile(imagePath('alpha'))
    const meta = await sharp(written).metadata()
    expect(meta.format).toBe('webp')
    expect(meta.width).toBe(440)
    // 800x1120 scaled to width 440 keeps the aspect ratio.
    expect(meta.height).toBe(616)
  })

  test('never enlarges an image smaller than the target width', async () => {
    const result = await downloadPrints(
      options([print('small')], { fetchImage: async () => fakeCardBytes(200, 280) }),
    )

    expect(result.downloaded).toBe(1)
    const meta = await sharp(await readFile(imagePath('small'))).metadata()
    expect(meta.width).toBe(200)
  })

  test('skips a print whose file already exists, without fetching', async () => {
    await mkdir(path.join(dir, 'mtg'), { recursive: true })
    await writeFile(imagePath('alpha'), 'already here')

    let calls = 0
    const result = await downloadPrints(
      options([print('alpha')], {
        fetchImage: async () => {
          calls += 1
          return fakeCardBytes()
        },
      }),
    )

    expect(calls).toBe(0)
    expect(result.skipped).toBe(1)
    expect(result.downloaded).toBe(0)
    expect(await readFile(imagePath('alpha'), 'utf8')).toBe('already here')
  })

  test('skips localPath prints entirely', async () => {
    let calls = 0
    const result = await downloadPrints(
      options([print('lorcana-1', { localPath: '/already/on/disk.webp', imageUrl: undefined })], {
        gameId: 'lorcana',
        fetchImage: async () => {
          calls += 1
          return fakeCardBytes()
        },
      }),
    )

    expect(calls).toBe(0)
    expect(result.skipped).toBe(1)
    expect(result.failed).toBe(0)
  })

  test('re-downloads when force is set', async () => {
    await mkdir(path.join(dir, 'mtg'), { recursive: true })
    await writeFile(imagePath('alpha'), 'stale')

    const result = await downloadPrints(options([print('alpha')], { force: true }))

    expect(result.downloaded).toBe(1)
    expect(result.skipped).toBe(0)
    const meta = await sharp(await readFile(imagePath('alpha'))).metadata()
    expect(meta.format).toBe('webp')
  })

  test('treats a zero-byte file as an interrupted download, not a finished one', async () => {
    await mkdir(path.join(dir, 'mtg'), { recursive: true })
    await writeFile(imagePath('alpha'), '')

    const result = await downloadPrints(options([print('alpha')]))

    expect(result.downloaded).toBe(1)
    expect(result.skipped).toBe(0)
    expect((await stat(imagePath('alpha'))).size).toBeGreaterThan(0)
  })

  test('leaves no tmp files behind', async () => {
    await downloadPrints(options([print('alpha'), print('beta')]))

    const entries = await Array.fromAsync(new Bun.Glob('**/*').scan({ cwd: dir }))
    expect(entries.some((entry) => entry.endsWith('.tmp'))).toBe(false)
    expect(entries.sort()).toEqual(['mtg/alpha.webp', 'mtg/beta.webp'])
  })

  test('records a failure for a print with no url and keeps going', async () => {
    const result = await downloadPrints(
      options([print('no-url', { imageUrl: undefined }), print('alpha')]),
    )

    expect(result.downloaded).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.failures[0]?.printId).toBe('no-url')
    expect(result.failures[0]?.error).toContain('no imageUrl')
  })

  test('records a failure when the fetcher throws, without aborting the run', async () => {
    const result = await downloadPrints(
      options([print('bad'), print('alpha')], {
        concurrency: 1,
        fetchImage: async (url) => {
          if (url.includes('bad')) throw new Error('connection reset')
          return fakeCardBytes()
        },
      }),
    )

    expect(result.downloaded).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.failures[0]?.printId).toBe('bad')
    expect(result.failures[0]?.error).toContain('connection reset')
    expect(result.failures[0]?.url).toBe('https://cdn.test/bad.jpg')
    // A failed image must not leave a file the next run would skip.
    expect(await stat(imagePath('bad')).catch(() => null)).toBeNull()
  })

  test('detects a sanitize collision between two printIds', async () => {
    let calls = 0
    const result = await downloadPrints(
      options([print('a/b'), print('a:b')], {
        fetchImage: async () => {
          calls += 1
          return fakeCardBytes()
        },
      }),
    )

    expect(calls).toBe(1)
    expect(result.downloaded).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.failures[0]?.printId).toBe('a:b')
    expect(result.failures[0]?.error).toContain('collision')
  })

  test('reports progress once per print and totals the run', async () => {
    const seen: Array<[number, number]> = []
    const prints = [print('alpha'), print('beta'), print('gamma')]

    const result = await downloadPrints(
      options(prints, { onProgress: (done, total) => seen.push([done, total]) }),
    )

    expect(seen.length).toBe(3)
    expect(seen.map(([done]) => done)).toEqual([1, 2, 3])
    expect(seen.every(([, total]) => total === 3)).toBe(true)
    expect(result.downloaded + result.skipped + result.failed).toBe(3)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  test('aborts after a run of consecutive failures', async () => {
    const prints = Array.from({ length: 20 }, (_, index) => print(`dead-${index}`))

    const result = await downloadPrints(
      options(prints, {
        concurrency: 1,
        abortAfterConsecutiveFailures: 3,
        fetchImage: async () => {
          throw new Error('502 Bad Gateway')
        },
      }),
    )

    expect(result.failed).toBe(3)
    expect(result.downloaded).toBe(0)
  })

  test('prints known to have no art never abort the run', async () => {
    const dead = Array.from({ length: 20 }, (_, index) => print(`dead-${index}`))
    const result = await downloadPrints(
      options([...dead, print('alpha')], {
        concurrency: 1,
        abortAfterConsecutiveFailures: 3,
        knownMissing: new Set(dead.map((entry) => entry.printId)),
        fetchImage: async (url) => {
          if (url.includes('dead')) throw new Error('HTTP 404 Not Found')
          return fakeCardBytes()
        },
      }),
    )

    expect([result.failed, result.downloaded]).toEqual([20, 1])
  })

  test('retries a transient failure and succeeds', async () => {
    let attempts = 0
    const result = await downloadPrints(
      options([print('flaky')], {
        retries: 2,
        fetchImage: async () => {
          attempts += 1
          if (attempts < 2) throw new Error('socket hang up')
          return fakeCardBytes()
        },
      }),
    )

    expect(attempts).toBe(2)
    expect(result.downloaded).toBe(1)
    expect(result.failed).toBe(0)
  })

  test('never retries a 404 — a dead art URL stays dead', async () => {
    let attempts = 0
    const result = await downloadPrints(
      options([print('gone')], {
        retries: 3,
        fetchImage: async () => {
          attempts += 1
          // What game-catalogs' fetch.ts throws for a non-retryable status.
          throw new Error('https://cdn.test/gone.jpg: HTTP 404 Not Found')
        },
      }),
    )

    expect(attempts).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.failures[0]?.error).toContain('404')
  })

  test('retries a 429 even though it is a 4xx', async () => {
    let attempts = 0
    const result = await downloadPrints(
      options([print('busy')], {
        retries: 2,
        fetchImage: async () => {
          attempts += 1
          if (attempts < 2) throw new Error('busy: HTTP 429 Too Many Requests')
          return fakeCardBytes(60, 84)
        },
      }),
    )

    expect(attempts).toBe(2)
    expect(result.downloaded).toBe(1)
  })

  test('respects the request interval as a floor between request starts', async () => {
    const starts: number[] = []
    await downloadPrints(
      options([print('alpha'), print('beta'), print('gamma')], {
        concurrency: 3,
        requestIntervalMs: 30,
        fetchImage: async () => {
          starts.push(Date.now())
          return fakeCardBytes(60, 84)
        },
      }),
    )

    expect(starts.length).toBe(3)
    const spread = starts[starts.length - 1]! - starts[0]!
    // Two intervals between three starts, with slack for timer jitter.
    expect(spread).toBeGreaterThanOrEqual(50)
  })

  test('createRequestGate spaces EVERY adjacent pair across an event-loop stall', async () => {
    // The spread assertion above still passes when overdue reservations all
    // fire at once, so it cannot see the failure this pins. Reserving slots in
    // advance and stalling the loop past their deadlines produced starts of
    // 0, 120, 120, 120 — three simultaneous requests at a 30ms floor.
    const INTERVAL = 30
    const reserve = createRequestGate(INTERVAL)
    const t0 = Date.now()
    const starts: number[] = []
    let stalled = false

    await Promise.all(
      [0, 1, 2, 3].map(async () => {
        await reserve()
        starts.push(Date.now() - t0)
        if (!stalled) {
          stalled = true
          const until = Date.now() + 120
          // Busy-wait: a timer would yield and defeat the point.
          while (Date.now() < until) { /* block past the pending deadlines */ }
        }
      }),
    )

    starts.sort((a, b) => a - b)
    const gaps = starts.slice(1).map((start, index) => start - starts[index]!)
    expect(starts.length).toBe(4)
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(INTERVAL - 5)
  })
})
