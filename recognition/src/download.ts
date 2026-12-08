/**
 * Stage 1: one image per print, on disk, re-encoded.
 *
 * The corpus is big (MTG alone is ~48k distinct artworks) and the run will be
 * interrupted, so everything here is built around resuming: a print whose file
 * already exists with a non-zero size is skipped, and every write is tmp +
 * rename so a kill -9 can never leave a truncated file that the next run would
 * then skip forever. Zero-byte leftovers are treated as missing, not done.
 *
 * Raw CDN bytes are never stored — each image is resized to `width` and
 * re-encoded to webp so the hashing stage sees a uniform corpus and the drive
 * holds a fraction of the source art.
 *
 * HTTP is `@inkwell/game-catalogs/fetch` — same User-Agent, timeout and error
 * classification as the catalog fetches, so the CDNs see one client from this
 * repo. Its retries are turned off here and the backoff loop moved out one
 * level, because the fetcher is injectable (the tests never touch the network)
 * and the pool's politeness cursor has to pace every attempt, not just the
 * first. The policy is unchanged: retry 429/5xx/network, never another 4xx —
 * a dead art URL stays dead.
 */
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fetchBytes, formatBytes, formatDuration } from '@inkwell/game-catalogs/fetch'
import { gameImageDir, isExternalRoot, printImagePath, resolvePrintImagePath, sanitizePrintId } from './paths'
import type { PrintRef, RecognitionGameId } from './types'

/** A dead CDN should not burn an hour before anyone notices. */
export const DEFAULT_ABORT_AFTER_CONSECUTIVE_FAILURES = 25

export interface DownloadOptions {
  gameId: RecognitionGameId
  prints: PrintRef[]
  /** Politeness floor between request starts, ms. */
  requestIntervalMs: number
  concurrency: number
  /** Re-encode width; images are resized to this width, aspect preserved. */
  width: number
  imageFormat: 'webp'
  /** Explicit image root override; otherwise paths.imageRoot() decides. */
  imageDir?: string
  /** Re-download even when the target file already exists and is non-empty. */
  force?: boolean
  /** Report progress; called after each print settles. */
  onProgress?: (done: number, total: number, bytes: number) => void
  /** Stop after this many consecutive failures — a dead CDN should not burn an hour. */
  abortAfterConsecutiveFailures?: number
  /** Print ids known to have no art upstream: still tried, but their failures say nothing about the CDN. */
  knownMissing?: ReadonlySet<string>
  /** Attempts after the first one, per image. Default 2. */
  retries?: number
  /**
   * The network, injected. Defaults to the real fetch; tests supply their own,
   * because nothing in this repo's tests touches the network.
   */
  fetchImage?: (url: string) => Promise<Uint8Array>
  /** Suppress the summary line (the CLI prints its own). */
  quiet?: boolean
}

export interface DownloadResult {
  downloaded: number
  skipped: number
  failed: number
  bytes: number
  elapsedMs: number
  failures: Array<{ printId: string; url: string; error: string }>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 4xx other than 429 is permanent. `fetch.ts` signals it by throwing its
 * (unexported) FatalHttpError with the status in the message, so the status is
 * read back from there; an injected fetcher can say the same thing by putting a
 * `status` on its error.
 */
function isPermanent(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const carried = (error as { status?: unknown }).status
  const status =
    typeof carried === 'number' ? carried : Number(/\bHTTP (\d{3})\b/.exec(error.message)?.[1] ?? Number.NaN)
  return Number.isFinite(status) && status >= 400 && status < 500 && status !== 429
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One request: the pool's loop owns the retries, so injected fetchers get them too. */
async function defaultFetchImage(url: string): Promise<Uint8Array> {
  return fetchBytes(url, {
    headers: { Accept: 'image/*,*/*' },
    retries: 0,
    timeoutMs: 60_000,
    label: url,
  })
}

/** Non-zero size only: a zero-byte file is an interrupted run, not a finished one. */
async function existingSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

/** tmp + rename, so an interrupted write never leaves a truncated image behind. */
async function writeAtomic(target: string, data: Uint8Array): Promise<void> {
  const tmp = `${target}.${process.pid}.tmp`
  try {
    await writeFile(tmp, data)
    await rename(tmp, target)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

type Outcome = 'downloaded' | 'skipped' | 'failed'

export async function downloadPrints(options: DownloadOptions): Promise<DownloadResult> {
  const {
    gameId,
    prints,
    requestIntervalMs,
    concurrency,
    width,
    imageFormat,
    imageDir,
    force = false,
    onProgress,
    abortAfterConsecutiveFailures = DEFAULT_ABORT_AFTER_CONSECUTIVE_FAILURES,
    knownMissing,
    retries = 2,
    fetchImage = defaultFetchImage,
    quiet = false,
  } = options

  const startedAt = Date.now()
  const result: DownloadResult = {
    downloaded: 0,
    skipped: 0,
    failed: 0,
    bytes: 0,
    elapsedMs: 0,
    failures: [],
  }

  const targetDir = gameImageDir(gameId, imageDir)
  await mkdir(targetDir, { recursive: true })

  const total = prints.length
  let settled = 0

  const record = (print: PrintRef, outcome: Outcome, error?: string) => {
    if (outcome === 'failed') {
      result.failed += 1
      result.failures.push({ printId: print.printId, url: print.imageUrl ?? '', error: error ?? 'unknown' })
    } else if (outcome === 'skipped') {
      result.skipped += 1
    } else {
      result.downloaded += 1
    }
    settled += 1
    onProgress?.(settled, total, result.bytes)
  }

  /**
   * printIds are unique upstream but the filesystem sees them sanitized, so two
   * ids can land on one file. First one wins the name; the rest fail loudly
   * rather than silently overwriting each other's art.
   */
  const claimed = new Map<string, string>()
  const queue: PrintRef[] = []
  for (const print of prints) {
    const key = sanitizePrintId(print.printId)
    const owner = claimed.get(key)
    if (owner !== undefined) {
      record(print, 'failed', `filename collision: "${print.printId}" and "${owner}" both sanitize to "${key}"`)
      continue
    }
    claimed.set(key, print.printId)
    queue.push(print)
  }

  // A shared cursor, not slice-batching: one slow image must not stall nine others.
  let cursor = 0
  let consecutiveFailures = 0
  let aborted = false
  // Politeness floor shared by every worker in the pool. See createRequestGate.
  const reserveRequestSlot = createRequestGate(requestIntervalMs)

  async function fetchWithRetry(url: string): Promise<Uint8Array> {
    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await sleep(Math.min(10_000, 500 * 2 ** (attempt - 1)))
      await reserveRequestSlot()
      try {
        const bytes = await fetchImage(url)
        if (bytes.byteLength === 0) throw new Error('empty response')
        return bytes
      } catch (error) {
        if (isPermanent(error)) throw error
        lastError = error
      }
    }
    throw new Error(`${describeError(lastError)} (after ${retries + 1} attempts)`)
  }

  async function handle(print: PrintRef): Promise<void> {
    // Lorcana's art is already on disk from its own pipeline — never re-fetch it.
    if (print.localPath) {
      record(print, 'skipped')
      return
    }

    const target = printImagePath(gameId, print.printId, imageFormat, imageDir)
    if (!force && (await existingSize(target)) > 0) {
      record(print, 'skipped')
      return
    }

    if (!print.imageUrl) {
      record(print, 'failed', 'no imageUrl and no localPath')
      if (!knownMissing?.has(print.printId)) consecutiveFailures += 1
      return
    }

    try {
      const source = await fetchWithRetry(print.imageUrl)
      // Dynamic, so importing this module stays cheap; the loader caches it.
      const sharp = (await import('sharp')).default
      const encoded = await sharp(source)
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: 90 })
        .toBuffer()
      await writeAtomic(target, new Uint8Array(encoded))
      result.bytes += encoded.byteLength
      consecutiveFailures = 0
      record(print, 'downloaded')
    } catch (error) {
      record(print, 'failed', describeError(error))
      if (!knownMissing?.has(print.printId)) consecutiveFailures += 1
    }
  }

  async function worker(): Promise<void> {
    while (!aborted) {
      const index = cursor
      cursor += 1
      if (index >= queue.length) return
      await handle(queue[index])
      if (abortAfterConsecutiveFailures > 0 && consecutiveFailures >= abortAfterConsecutiveFailures) {
        aborted = true
      }
    }
  }

  const workers = Math.max(1, Math.min(concurrency, queue.length))
  await Promise.all(Array.from({ length: workers }, () => worker()))

  result.elapsedMs = Date.now() - startedAt

  if (!quiet) {
    if (aborted) {
      console.warn(
        `  ! aborted after ${consecutiveFailures} consecutive failures — ${total - settled} print(s) left untouched`,
      )
    }
    const where = isExternalRoot(targetDir) ? `${targetDir} (external)` : targetDir
    console.log(
      `  ${gameId}: ${result.downloaded} downloaded, ${result.skipped} skipped, ${result.failed} failed` +
        ` — ${formatBytes(result.bytes)} in ${formatDuration(result.elapsedMs)} -> ${where}`,
    )
    for (const failure of result.failures.slice(0, 10)) {
      console.warn(`  ! ${failure.printId}: ${failure.error}`)
    }
    if (result.failures.length > 10) {
      console.warn(`  ! ...and ${result.failures.length - 10} more failure(s)`)
    }
  }

  return result
}

/**
 * A politeness floor shared by every worker in the pool.
 *
 * Reservations are chained rather than computed in advance, and each link
 * measures its delay from when the previous request ACTUALLY started.
 * Pre-computing one slot per worker looks equivalent but is not: if the event
 * loop stalls, several reservations come due at once and every one of them
 * fires the instant it wakes. Measured with a 30ms floor and a 120ms stall,
 * the pre-computing version produced starts at 0, 120, 120, 120 — three
 * simultaneous requests — where this one produces 0, 120, 151, 182.
 *
 * Exported so that property can be tested directly. The adjacent gaps are what
 * protect someone else's CDN, and a total-spread assertion cannot see this.
 */
export function createRequestGate(intervalMs: number): () => Promise<void> {
  if (intervalMs <= 0) return () => Promise.resolve()
  let gate: Promise<void> = Promise.resolve()
  let lastStart = 0
  return () => {
    const reserved = gate.then(async () => {
      const delay = lastStart + intervalMs - Date.now()
      if (delay > 0) await sleep(delay)
      lastStart = Date.now()
    })
    // The gate must never reject, or every later reservation inherits it.
    gate = reserved.catch(() => undefined)
    return reserved
  }
}

/**
 * Absolute path this print's art would occupy, for callers that only need the
 * location. Thin alias over paths.resolvePrintImagePath, which the hash stage
 * uses too — the two stages must never disagree about where an image lives.
 */
export function downloadTargetPath(
  gameId: RecognitionGameId,
  print: PrintRef,
  imageFormat: 'webp' = 'webp',
  imageDir?: string,
): string {
  return resolvePrintImagePath(gameId, print, imageFormat, imageDir)
}
