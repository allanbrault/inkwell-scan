/**
 * Shared plumbing for the `catalogs fetch` sources: HTTP with a real
 * User-Agent and retries, a small raw-download cache under
 * `data/<game>/raw/`, and the validating atomic writer every source ends on.
 *
 * Apps that serve the catalogs read the finished file through ./load and never
 * import this module. Keep the network code in this module and the
 * per-game `normalize*` functions pure, so the tests need no network.
 */
import { mkdir, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { loadExtensions } from './extensions'
import { catalogFilePath, catalogLanguageFilePath, catalogOutputDir, catalogRawDir } from './paths'
import type { CatalogGameId, CatalogLanguageFile, CatalogTranslation, GameCatalogFile, OverlayCard } from './types'

/**
 * Sources refuse anonymous clients (Scryfall answers 403 without one). A full
 * build names its own client through its extensions (`userAgent`).
 */
export const USER_AGENT = 'inkwell-scan (+https://github.com/allanbrault/inkwell-scan)'

let userAgentPromise: Promise<string> | undefined

/** The User-Agent every request sends: the full build's, else USER_AGENT. Resolved once, at the first request. */
export function userAgent(): Promise<string> {
  userAgentPromise ??= loadExtensions().then((extensions) => extensions?.userAgent ?? USER_AGENT)
  return userAgentPromise
}

/** How long a raw download stays reusable; `--force` ignores it. */
export const RAW_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000

export interface HttpOptions {
  /** Extra request headers, merged over the defaults. */
  headers?: Record<string, string>
  /** Attempts after the first one. Default 3. */
  retries?: number
  /** Per-attempt timeout in ms. Default 120_000. */
  timeoutMs?: number
  /** POST body (JSON-encoded when an object). */
  body?: unknown
  method?: string
  /** Label used in log lines. Defaults to the URL. */
  label?: string
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

let quiet = false

export function setQuiet(value: boolean): void {
  quiet = value
}

export function log(message: string): void {
  if (!quiet) console.log(message)
}

export function warn(message: string): void {
  console.warn(`  ! ${message}`)
}

export function step(message: string): void {
  log(`  ${message}`)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function request(url: string, accept: string, options: HttpOptions): Promise<Response> {
  const retries = options.retries ?? 3
  const timeoutMs = options.timeoutMs ?? 120_000
  const label = options.label ?? url
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST')

  const headers: Record<string, string> = {
    'User-Agent': await userAgent(),
    Accept: accept,
    ...options.headers,
  }
  let body: string | undefined
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    headers['Content-Type'] ??= 'application/json'
  }

  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) {
      const backoff = Math.min(30_000, 1000 * 2 ** (attempt - 1))
      warn(`${label}: retry ${attempt}/${retries} in ${formatDuration(backoff)} (${describeError(lastError)})`)
      await sleep(backoff)
    }
    try {
      const response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) })
      // 4xx other than 429 will not get better by retrying.
      if (!response.ok) {
        const detail = `HTTP ${response.status} ${response.statusText}`
        if (response.status !== 429 && response.status < 500) throw new FatalHttpError(`${label}: ${detail}`)
        throw new Error(detail)
      }
      return response
    } catch (error) {
      if (error instanceof FatalHttpError) throw error
      lastError = error
    }
  }
  throw new Error(`${label}: giving up after ${retries + 1} attempts (${describeError(lastError)})`)
}

class FatalHttpError extends Error {}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function fetchJson<T>(url: string, options: HttpOptions = {}): Promise<T> {
  const response = await request(url, 'application/json', options)
  return (await response.json()) as T
}

export async function postJson<T>(url: string, body: unknown, options: HttpOptions = {}): Promise<T> {
  return fetchJson<T>(url, { ...options, body, method: 'POST' })
}

export async function fetchBytes(url: string, options: HttpOptions = {}): Promise<Uint8Array> {
  const response = await request(url, options.headers?.Accept ?? '*/*', options)
  return new Uint8Array(await response.arrayBuffer())
}

/** True when the URL answers 2xx to a GET (we ask for one byte). Never throws. */
export async function urlOk(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': await userAgent(), Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(15_000),
    })
    await response.arrayBuffer().catch(() => undefined)
    return response.ok || response.status === 206
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Raw downloads
// ---------------------------------------------------------------------------

export async function fileAgeMs(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath)
    return Date.now() - info.mtimeMs
  } catch {
    return null
  }
}

export async function fileSize(filePath: string): Promise<number | null> {
  try {
    return (await stat(filePath)).size
  } catch {
    return null
  }
}

export function rawPath(gameId: CatalogGameId, name: string): string {
  return path.join(catalogRawDir(gameId), name)
}

export async function writeRaw(gameId: CatalogGameId, name: string, data: Uint8Array | string): Promise<string> {
  const target = rawPath(gameId, name)
  await mkdir(path.dirname(target), { recursive: true })
  await writeAtomic(target, data)
  return target
}

/** What this process already downloaded, by file: `force` means once per run, not once per caller. */
const downloadedThisRun = new Map<string, string>()

/**
 * Download `url` into `data/<game>/raw/<name>`, reusing a copy younger than
 * `RAW_CACHE_MAX_AGE_MS` unless `force`. Returns the file path.
 *
 * Even `force` reuses the copy this same run downloaded from the same URL:
 * one `catalogs fetch` reads a bulk file for the catalog, again for the
 * printings and again for the languages, and that is one download.
 */
export async function downloadRaw(
  gameId: CatalogGameId,
  name: string,
  url: string,
  { force = false, label }: { force?: boolean; label?: string } = {},
): Promise<string> {
  const target = rawPath(gameId, name)
  const age = await fileAgeMs(target)
  if (force && age !== null && downloadedThisRun.get(target) === url) {
    step(`reusing ${name}, downloaded ${formatDuration(age)} ago in this run`)
    return target
  }
  if (!force && age !== null && age < RAW_CACHE_MAX_AGE_MS) {
    step(`reusing cached ${name} (${formatDuration(age)} old, ${formatBytes((await fileSize(target)) ?? 0)}) — pass --force to re-download`)
    return target
  }
  step(`downloading ${label ?? name}`)
  const started = Date.now()
  const bytes = await fetchBytes(url, { label: label ?? name, timeoutMs: 300_000 })
  await writeRaw(gameId, name, bytes)
  downloadedThisRun.set(target, url)
  step(`downloaded ${formatBytes(bytes.byteLength)} in ${formatDuration(Date.now() - started)}`)
  return target
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** tmp + rename, so a crashed fetch never leaves a half-written catalog. */
export async function writeAtomic(target: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${target}.tmp`
  await writeFile(tmp, data)
  await rename(tmp, target)
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  hellip: '…',
}

export function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
    }
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10))
    return ENTITIES[entity.toLowerCase()] ?? match
  })
}

/** Drop keys whose value is undefined, so catalog cards stay compact. */
export function compact<T extends object>(value: T): T {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry
  }
  return out as T
}

export type CardExtra = NonNullable<OverlayCard['extra']>

/** `compact` for a card's `extra` bag, which the type forbids undefined in. */
export function compactExtra(
  value: Record<string, string | number | boolean | string[] | null | undefined>,
): CardExtra {
  return compact(value) as CardExtra
}

export interface CatalogWriteResult {
  path: string
  cards: number
  sets: number
  bytes: number
  /** Cards dropped because a required field was missing. */
  invalid: number
  /** Cards dropped because their id was already used. */
  duplicates: number
}

const REQUIRED_FIELDS = ['id', 'name', 'setCode', 'number', 'type', 'imageLarge'] as const

function missingField(card: OverlayCard): string | null {
  for (const field of REQUIRED_FIELDS) {
    const value = card[field]
    if (typeof value !== 'string' || value.trim() === '') return field
  }
  return null
}

/**
 * Validate, dedupe and write `data/<game>/output/cards.json`. Cards missing a
 * required field or repeating an id are dropped with a warning rather than
 * failing the whole fetch — a source regression should degrade, not block.
 */
export async function writeCatalog(file: GameCatalogFile): Promise<CatalogWriteResult> {
  const seen = new Set<string>()
  const kept: OverlayCard[] = []
  const invalidReasons = new Map<string, number>()
  let duplicates = 0

  for (const card of file.cards) {
    const missing = missingField(card)
    if (missing) {
      invalidReasons.set(missing, (invalidReasons.get(missing) ?? 0) + 1)
      continue
    }
    if (seen.has(card.id)) {
      duplicates += 1
      continue
    }
    seen.add(card.id)
    kept.push(card)
  }

  for (const [field, count] of invalidReasons) {
    warn(`dropped ${count} card(s) with no ${field}`)
  }
  if (duplicates > 0) warn(`dropped ${duplicates} card(s) with a duplicate id`)
  if (kept.length === 0) throw new Error(`${file.gameId}: refusing to write an empty catalog`)

  const output: GameCatalogFile = { ...file, cards: kept }
  const json = JSON.stringify(output)
  const target = catalogFilePath(file.gameId)
  await mkdir(catalogOutputDir(file.gameId), { recursive: true })
  await writeAtomic(target, json)

  return {
    path: target,
    cards: kept.length,
    sets: file.sets.length,
    bytes: Buffer.byteLength(json),
    invalid: [...invalidReasons.values()].reduce((sum, count) => sum + count, 0),
    duplicates,
  }
}

/**
 * Thrown by a source whose upstream does not exist yet.
 *
 * A game can be fully wired — registry entry, normalizer, tests — months
 * before anyone publishes its cards. The CLI reports this as a skip rather
 * than a failure so `catalogs fetch all`, which the Docker build runs, stays
 * green while a game is still being prepared.
 */
export class SourcePendingError extends Error {
  readonly gameId: string
  /** What has to happen for the source to work, shown to whoever ran it. */
  readonly waitingFor: string

  constructor(gameId: string, waitingFor: string) {
    super(`${gameId}: upstream not available yet — ${waitingFor}`)
    this.name = 'SourcePendingError'
    this.gameId = gameId
    this.waitingFor = waitingFor
  }
}

/** Options every source's `fetch<Game>` accepts. */
export interface SourceOptions {
  /** Re-download even when a fresh raw copy is on disk. */
  force?: boolean
  /** Alternate upstream, per source (riftbound: `riftseer`; fab: a git ref; swu: a set list). */
  source?: string
}

// ---------------------------------------------------------------------------
// Language sidecars
// ---------------------------------------------------------------------------

export interface CatalogLanguageWriteResult {
  path: string
  language: string
  /** Cards printed in the language (with or without a localized field). */
  cards: number
  /** Of those, how many localize the art (the number the overlays care about). */
  images: number
  bytes: number
  /** Of those, how many override nothing (printed, but read exactly like the base card). */
  empty: number
}

/**
 * Validate and write `data/<game>/output/cards.<lang>.json`. An entry that
 * overrides nothing is kept as `{}`: the reader falls back to the base card
 * per field, but the entry is what says the card is printed in the language
 * (the app API's card languages), so dropping it made such a card read as
 * never printed there.
 */
export async function writeCatalogLanguage(file: CatalogLanguageFile): Promise<CatalogLanguageWriteResult> {
  const cards: Record<string, CatalogTranslation> = {}
  let empty = 0
  let images = 0

  for (const [id, translation] of Object.entries(file.cards)) {
    const kept = compact<CatalogTranslation>({
      name: translation.name?.trim() || undefined,
      subtitle: translation.subtitle?.trim() || undefined,
      imageSmall: translation.imageSmall?.trim() || undefined,
      imageLarge: translation.imageLarge?.trim() || undefined,
    })
    if (Object.keys(kept).length === 0) empty += 1
    if (kept.imageLarge) images += 1
    cards[id] = kept
  }

  if (Object.keys(cards).length === empty) {
    throw new Error(`${file.gameId}/${file.language}: refusing to write an empty language catalog`)
  }

  // printIds has its own file (printings/load.ts writePrintingsLanguage).
  const { printIds: _printIds, ...sidecar } = file
  const json = JSON.stringify({ ...sidecar, cards })
  const target = catalogLanguageFilePath(file.gameId, file.language)
  await mkdir(catalogOutputDir(file.gameId), { recursive: true })
  await writeAtomic(target, json)

  return {
    path: target,
    language: file.language,
    cards: Object.keys(cards).length,
    images,
    bytes: Buffer.byteLength(json),
    empty,
  }
}

/**
 * A source's localized half: given the base catalog, yield one sidecar per
 * requested language. It is a generator so a source that pays for one big
 * pass over its upstream (MTG's all-languages bulk) can emit every language
 * from that single pass, while a source with a per-language endpoint
 * (Pokémon) simply yields as it fetches. Sources that have no localized
 * upstream (Riftbound today) export no fetcher at all.
 */
export type LanguageFetcher = (
  languages: string[],
  base: GameCatalogFile,
  options: SourceOptions,
) => AsyncGenerator<CatalogLanguageFile>
