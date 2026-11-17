/**
 * Disney Lorcana from the Lorcast API (https://lorcast.com/docs/api), for a
 * copy of these tools without Inkwell's own Lorcana pipeline.
 *
 * Inkwell's Lorcana catalog is its own (the `lorcana` CLI, the
 * committed `data/lorcana/output/cards_all.json` and local thumbnails). This
 * module is the standalone path: `catalogs fetch lorcana` lists every set
 * (`GET /v0/sets`) and each set's cards (`GET /v0/sets/<code>/cards`), and
 * writes one OverlayCard per printing to `data/lorcana/output/cards_lorcast.json`.
 * Never `cards.json`: Lorcana is not a CatalogGameId, `catalogs fetch all`
 * never runs this, and nothing that loads catalogs reads this file — only
 * card-recognition's Lorcana prints, when the toolkit's catalog is absent or
 * `--source lorcast` asks for it.
 *
 * Ids are `<set code>-<collector number>` ('1-207', 'P2-14'): the id every
 * Lorcana tool writes, so a print list built from here lines up card for card
 * with one built from the toolkit's catalog.
 *
 * Images: Lorcast's `digital` renditions on cards.lorcast.io. `imageLarge` is
 * `normal` (488x681 AVIF), the smallest one at least as wide as the 440 px
 * the hash databases are built at; `imageSmall` is `small`.
 *
 * Politeness: Lorcast asks for 50-100 ms between requests to api.lorcast.com
 * (the image host has no limit) and for downloads to be cached for at least
 * 24 hours. So requests are spaced 100 ms apart and the raw responses are
 * kept in data/lorcana/raw/lorcast-cards.json for 24 hours; `--force`
 * re-downloads. Card data and images belong to Disney and Ravensburger;
 * Lorcast serves them under Ravensburger's Community Code Policy.
 */
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { compact, compactExtra, fetchJson, fileAgeMs, formatDuration, step, warn, writeAtomic, type SourceOptions } from '../fetch'
import { catalogDataRoot } from '../paths'
import { GAME_CATALOG_FILE_VERSION, type CatalogSet, type CatalogSource, type GameCatalogFile, type OverlayCard } from '../types'

export const LORCAST_API = 'https://api.lorcast.com/v0'

export const LORCAST_SOURCE: CatalogSource = {
  name: 'Lorcast',
  url: 'https://lorcast.com',
  attribution:
    'Card data and images from Lorcast. Disney Lorcana is (c) Disney and Ravensburger; Lorcast uses them under the Ravensburger Community Code Policy.',
}

/** Lorcast asks for 50-100 ms between API requests. */
const REQUEST_INTERVAL_MS = 100

/** Lorcast asks clients to cache what they download for at least a day. */
const RAW_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** A Lorcana catalog in the OverlayCard shape, keyed to 'lorcana' rather than a CatalogGameId. */
export interface LorcastCatalogFile extends Omit<GameCatalogFile, 'gameId'> {
  gameId: 'lorcana'
}

export interface LorcastSet {
  id: string
  name: string
  code: string
  released_at?: string | null
}

/** The subset of a Lorcast card this module reads. */
export interface LorcastCard {
  id: string
  name: string
  version?: string | null
  image_uris?: { digital?: { small?: string; normal?: string; large?: string } }
  cost?: number | null
  inkwell?: boolean
  ink?: string | null
  inks?: string[] | null
  type?: string[]
  classifications?: string[] | null
  text?: string | null
  move_cost?: number | null
  strength?: number | null
  willpower?: number | null
  lore?: number | null
  rarity?: string | null
  illustrators?: string[] | null
  collector_number: string
  lang?: string
  set: { code: string; name: string }
}

/** The raw download: every set and its cards, as Lorcast returned them. */
export interface LorcastPayload {
  sets: LorcastSet[]
  cards: Record<string, LorcastCard[]>
}

export function lorcastCatalogPath(): string {
  return path.join(catalogDataRoot(), 'lorcana', 'output', 'cards_lorcast.json')
}

function lorcastRawPath(): string {
  return path.join(catalogDataRoot(), 'lorcana', 'raw', 'lorcast-cards.json')
}

/** One card -> OverlayCard, or null when it has no usable image. Pure. */
export function normalizeLorcastCard(card: LorcastCard, set: LorcastSet): OverlayCard | null {
  const images = card.image_uris?.digital
  const large = images?.normal ?? images?.large
  if (!large || !card.collector_number) return null
  const inks = card.inks?.length ? card.inks : card.ink ? [card.ink] : []
  const [type = 'Card', ...otherTypes] = card.type ?? []
  return compact({
    id: `${set.code}-${card.collector_number}`,
    name: card.name,
    subtitle: card.version ?? undefined,
    setCode: set.code,
    setName: set.name,
    number: card.collector_number,
    rarity: card.rarity ?? undefined,
    type,
    subtypes: [...otherTypes, ...(card.classifications ?? [])],
    cost: card.cost ?? null,
    colors: inks.map((ink) => ink.toLowerCase()),
    text: card.text ?? undefined,
    artist: card.illustrators?.length ? card.illustrators.join(', ') : undefined,
    imageSmall: images?.small ?? large,
    imageLarge: large,
    extra: compactExtra({
      lorcastId: card.id,
      inkwell: card.inkwell,
      strength: card.strength,
      willpower: card.willpower,
      lore: card.lore,
      moveCost: card.move_cost,
    }),
  })
}

/** The raw payload -> a catalog, newest set first. Pure; duplicate ids keep the first card. */
export function normalizeLorcast(payload: LorcastPayload, fetchedAt: string): { file: LorcastCatalogFile; skipped: number } {
  const seen = new Set<string>()
  const cards: OverlayCard[] = []
  const sets: CatalogSet[] = []
  let skipped = 0
  for (const set of payload.sets) {
    let count = 0
    for (const raw of payload.cards[set.code] ?? []) {
      const card = normalizeLorcastCard(raw, set)
      if (!card || seen.has(card.id)) {
        skipped += 1
        continue
      }
      seen.add(card.id)
      cards.push(card)
      count += 1
    }
    sets.push(compact({ code: set.code, name: set.name, releaseDate: set.released_at ?? undefined, cardCount: count }))
  }
  sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
  return {
    file: { gameId: 'lorcana', version: GAME_CATALOG_FILE_VERSION, fetchedAt, source: { ...LORCAST_SOURCE }, sets, cards },
    skipped,
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function downloadLorcast(force: boolean): Promise<LorcastPayload> {
  const target = lorcastRawPath()
  const age = await fileAgeMs(target)
  if (!force && age !== null && age < RAW_MAX_AGE_MS) {
    step(`reusing cached ${path.basename(target)} (${formatDuration(age)} old) — pass --force to re-download`)
    return JSON.parse(await readFile(target, 'utf8')) as LorcastPayload
  }
  step(`GET ${LORCAST_API}/sets`)
  const { results: sets } = await fetchJson<{ results: LorcastSet[] }>(`${LORCAST_API}/sets`, { label: 'lorcast sets' })
  if (!sets?.length) throw new Error('Lorcast returned no sets')
  const cards: Record<string, LorcastCard[]> = {}
  for (const set of sets) {
    await sleep(REQUEST_INTERVAL_MS)
    cards[set.code] = await fetchJson<LorcastCard[]>(`${LORCAST_API}/sets/${encodeURIComponent(set.code)}/cards`, {
      label: `lorcast set ${set.code}`,
    })
  }
  step(`received ${Object.values(cards).reduce((sum, list) => sum + list.length, 0)} cards in ${sets.length} sets`)
  const payload: LorcastPayload = { sets, cards }
  await mkdir(path.dirname(target), { recursive: true })
  await writeAtomic(target, JSON.stringify(payload))
  return payload
}

export async function fetchLorcast(options: Pick<SourceOptions, 'force'> = {}): Promise<LorcastCatalogFile> {
  const { file, skipped } = normalizeLorcast(await downloadLorcast(Boolean(options.force)), new Date().toISOString())
  if (skipped > 0) warn(`skipped ${skipped} card(s) with no image or a duplicate id`)
  if (file.cards.length === 0) throw new Error('lorcana: refusing to write an empty catalog')
  return file
}

export async function writeLorcastCatalog(
  file: LorcastCatalogFile,
): Promise<{ path: string; cards: number; sets: number; bytes: number }> {
  const target = lorcastCatalogPath()
  const json = JSON.stringify(file)
  await mkdir(path.dirname(target), { recursive: true })
  await writeAtomic(target, json)
  return { path: target, cards: file.cards.length, sets: file.sets.length, bytes: Buffer.byteLength(json) }
}

/** The Lorcast catalog on disk, or null when it has not been fetched. Throws on a corrupt file. */
export async function loadLorcastCatalog(): Promise<LorcastCatalogFile | null> {
  let raw: string
  try {
    raw = await readFile(lorcastCatalogPath(), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const parsed = JSON.parse(raw) as Partial<LorcastCatalogFile>
  if (parsed.gameId !== 'lorcana' || parsed.version !== GAME_CATALOG_FILE_VERSION || !Array.isArray(parsed.cards)) {
    throw new Error(`${lorcastCatalogPath()} is not a Lorcast catalog; re-run: bun run catalogs fetch lorcana`)
  }
  return parsed as LorcastCatalogFile
}
