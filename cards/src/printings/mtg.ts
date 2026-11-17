/**
 * Magic: The Gathering printings — Scryfall's `default_cards` bulk.
 *
 * `default_cards` is every printing Scryfall knows, in English or in the one
 * language it was printed in (Chronicles' Japanese-only run, Foreign Black
 * Border, the Japanese War of the Spark planeswalkers): ~119k rows, ~80 MB
 * gzipped, cached as data/mtg/raw/default-cards.jsonl.gz: the same file the
 * catalog fetch reads to keep each card on its printing (../sources/mtg.ts),
 * so in steady state this costs no extra download. The alternative, `all_cards`
 * (~400 MB, every language of every printing, which `--lang` streams for the
 * sidecars), is a superset we would only filter back down to this.
 *
 * Kept: paper printings (`games` includes 'paper', not `digital`) of a card
 * the catalog holds (joined on oracle id, as everywhere else), including
 * gold-bordered memorabilia (World Championship decks, Collectors' Edition):
 * a player can own those. Dropped: Arena / MTGO-only printings, tokens,
 * emblems, art-series cards and oversized display cards.
 *
 * The artwork key is every face's Scryfall `illustration_id`, '+'-joined
 * (the root's for a single-image card). That is what `unique_artwork` dedupes
 * on, so it is exactly the key that joins a printing to the recognition print
 * of its art; a transforming card whose promo reuses the front but not the
 * back (XLN vs PXTC) gets a different key, as it does a different print.
 *
 * Treatments and finishes come from `mtgPrintDetails` (../sources/mtg.ts),
 * so a printing row names itself exactly like the recognition print rows do.
 *
 * Marketplace product ids (`tcgplayerId`, `cardmarketId`) are not this
 * module's business: a build that has them passes `marketplaceIds`, and its
 * result is appended to each printing. Without it the file has none.
 */
import { downloadRaw, formatDuration, step, type SourceOptions } from '../fetch'
import {
  MTG_SOURCE,
  isPaperPrinting,
  mtgDefaultCardsFile,
  mtgPrintDetails,
  type ScryfallPrintingFields,
  type ScryfallSet,
} from '../sources/mtg'
import type { GameCatalogFile, OverlayCard } from '../types'
import { PRINTINGS_FILE_VERSION, type CatalogPrinting, type PrintingSet, type PrintingsFile } from './types'

export interface ScryfallPrintingFace {
  oracle_id?: string
  illustration_id?: string
}

/** The slice of a `default_cards` row read here. */
export interface ScryfallPrintingRow extends ScryfallPrintingFields {
  id: string
  oracle_id?: string
  set_name?: string
  set_type?: string
  released_at?: string
  layout?: string
  illustration_id?: string
  oversized?: boolean
  cardmarket_id?: number | null
  tcgplayer_id?: number | null
  tcgplayer_etched_id?: number | null
  card_faces?: ScryfallPrintingFace[]
}

/**
 * Marketplace product ids for one printing, appended last to its row when a
 * build supplies them (see the header).
 */
export type MtgMarketplaceIds = (row: ScryfallPrintingRow) => { tcgplayerId?: number; cardmarketId?: number }

const SKIPPED_LAYOUTS = new Set(['token', 'emblem', 'art_series', 'double_faced_token'])
const SKIPPED_SET_TYPES = new Set(['token'])

/** Every face's illustration id, '+'-joined; the root's for a one-image card. */
export function mtgArtKey(row: ScryfallPrintingRow): string | undefined {
  const faces = (row.card_faces ?? []).map((face) => face.illustration_id).filter((id): id is string => Boolean(id))
  if (faces.length > 0) return faces.join('+')
  return row.illustration_id || undefined
}

/** A reversible card has no root oracle id; its faces do. */
function oracleIdOf(row: ScryfallPrintingRow): string | undefined {
  return row.oracle_id ?? row.card_faces?.find((face) => face.oracle_id)?.oracle_id
}

export type MtgPrintingSkip = 'digital' | 'layout' | 'set_type' | 'oversized'

/** Why a row is not a printing a player can own, or null when it is. */
export function mtgPrintingSkip(row: ScryfallPrintingRow): MtgPrintingSkip | null {
  if (!isPaperPrinting(row)) return 'digital'
  if (row.layout && SKIPPED_LAYOUTS.has(row.layout)) return 'layout'
  if (row.set_type && SKIPPED_SET_TYPES.has(row.set_type)) return 'set_type'
  if (row.oversized) return 'oversized'
  return null
}

/** One row -> its printing (not filtered: see mtgPrintingSkip). `setReleasedAt` drops a redundant date. */
export function mtgPrintingFromRow(
  row: ScryfallPrintingRow,
  cardId: string,
  setReleasedAt?: string,
  marketplaceIds?: MtgMarketplaceIds,
): CatalogPrinting {
  const details = mtgPrintDetails(row, cardId)
  const treatments = [...(details.treatments ?? []), ...(row.border_color === 'gold' ? ['gold border'] : [])]
  const art = mtgArtKey(row)
  return {
    id: row.id,
    cardId,
    set: row.set,
    ...(details.number ? { number: details.number } : {}),
    ...(art ? { art } : {}),
    ...(row.released_at && row.released_at !== setReleasedAt ? { releasedAt: row.released_at } : {}),
    ...(details.lang ? { lang: details.lang } : {}),
    ...(details.finishes ? { finishes: details.finishes } : {}),
    ...(treatments.length > 0 ? { treatments } : {}),
    ...(details.fullName ? { fullName: details.fullName } : {}),
    ...(marketplaceIds ? marketplaceIds(row) : {}),
  }
}

export interface MtgPrintingsResult {
  file: PrintingsFile
  skipped: Record<MtgPrintingSkip | 'unmatched', number>
}

/**
 * Rows -> the printings file. Pure. `catalog` gives the card ids (by
 * `extra.oracleId`) and the card order; `rawSets` the set names and dates
 * (a row's own `set_name` / `released_at` stand in for a set /sets lacks).
 * `marketplaceIds` adds product ids to each printing (see the header).
 */
export function buildMtgPrintings(
  rows: Iterable<ScryfallPrintingRow>,
  catalog: Pick<GameCatalogFile, 'cards'>,
  rawSets: readonly ScryfallSet[] = [],
  fetchedAt = new Date().toISOString(),
  marketplaceIds?: MtgMarketplaceIds,
): MtgPrintingsResult {
  const cardByOracle = new Map<string, string>()
  const order = new Map<string, number>()
  catalog.cards.forEach((card: OverlayCard, index) => {
    const oracleId = card.extra?.oracleId
    if (typeof oracleId === 'string') cardByOracle.set(oracleId, card.id)
    order.set(card.id, index)
  })
  const setInfo = new Map(rawSets.map((set) => [set.code, set]))

  const skipped: MtgPrintingsResult['skipped'] = { digital: 0, layout: 0, set_type: 0, oversized: 0, unmatched: 0 }
  const sets: Record<string, PrintingSet> = {}
  const kept: { printing: CatalogPrinting; date: string }[] = []
  for (const row of rows) {
    const skip = mtgPrintingSkip(row)
    if (skip) {
      skipped[skip] += 1
      continue
    }
    const oracleId = oracleIdOf(row)
    const cardId = oracleId ? cardByOracle.get(oracleId) : undefined
    if (!cardId) {
      skipped.unmatched += 1
      continue
    }
    let set = sets[row.set]
    if (!set) {
      const raw = setInfo.get(row.set)
      const releasedAt = raw?.released_at ?? row.released_at
      set = { name: raw?.name ?? row.set_name ?? row.set.toUpperCase(), ...(releasedAt ? { releasedAt } : {}) }
      sets[row.set] = set
    }
    kept.push({ printing: mtgPrintingFromRow(row, cardId, set.releasedAt, marketplaceIds), date: row.released_at ?? set.releasedAt ?? '' })
  }

  kept.sort(
    (a, b) =>
      (order.get(a.printing.cardId) ?? 0) - (order.get(b.printing.cardId) ?? 0) ||
      a.date.localeCompare(b.date) ||
      a.printing.set.localeCompare(b.printing.set) ||
      (a.printing.number ?? '').localeCompare(b.printing.number ?? '', 'en', { numeric: true }) ||
      a.printing.id.localeCompare(b.printing.id),
  )
  return {
    file: {
      gameId: 'mtg',
      version: PRINTINGS_FILE_VERSION,
      fetchedAt,
      source: { ...MTG_SOURCE },
      sets,
      printings: kept.map((entry) => entry.printing),
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

const SETS_URL = 'https://api.scryfall.com/sets'

async function* gzippedRows(filePath: string): AsyncGenerator<ScryfallPrintingRow> {
  const stream = Bun.file(filePath).stream().pipeThrough(new DecompressionStream('gzip'))
  const decoder = new TextDecoder()
  let buffer = ''
  const parse = (line: string): ScryfallPrintingRow | null => {
    const trimmed = line.replace(/^[[,]/, '').replace(/[,\]]$/, '').trim()
    if (trimmed === '' || trimmed === '[' || trimmed === ']') return null
    try {
      return JSON.parse(trimmed) as ScryfallPrintingRow
    } catch {
      return null
    }
  }
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true })
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      const row = parse(buffer.slice(0, index))
      if (row) yield row
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
    }
  }
  buffer += decoder.decode()
  const row = parse(buffer)
  if (row) yield row
}

function slimRow(row: ScryfallPrintingRow): ScryfallPrintingRow {
  const pick = <K extends keyof ScryfallPrintingRow>(...keys: K[]) =>
    Object.fromEntries(keys.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]))
  return {
    ...(pick(
      'id', 'oracle_id', 'name', 'lang', 'set', 'set_name', 'set_type', 'released_at', 'collector_number', 'layout',
      'digital', 'games', 'finishes', 'frame_effects', 'border_color', 'full_art', 'textless', 'illustration_id',
      'oversized', 'cardmarket_id', 'tcgplayer_id', 'tcgplayer_etched_id',
    ) as unknown as ScryfallPrintingRow),
    ...(row.card_faces
      ? {
          card_faces: row.card_faces.map((face) => ({
            ...(face.oracle_id ? { oracle_id: face.oracle_id } : {}),
            ...(face.illustration_id ? { illustration_id: face.illustration_id } : {}),
          })),
        }
      : {}),
  }
}

export async function fetchMtgPrintings(
  base: GameCatalogFile,
  options: SourceOptions = {},
  marketplaceIds?: MtgMarketplaceIds,
): Promise<PrintingsFile> {
  const fetchedAt = new Date().toISOString()
  // The file the catalog fetch just read for the cards it kept on their printing (sources/mtg.ts).
  const file = await mtgDefaultCardsFile(options.force ?? false)
  const setsFile = await downloadRaw('mtg', 'sets.json', SETS_URL, { force: options.force, label: 'scryfall sets' })
  const rawSets = ((await Bun.file(setsFile).json()) as { data?: ScryfallSet[] }).data ?? []

  const started = Date.now()
  const rows: ScryfallPrintingRow[] = []
  // Only the fields read here: 119k full Scryfall rows would be ~1 GB resident.
  for await (const row of gzippedRows(file)) rows.push(slimRow(row))
  const { file: printings, skipped } = buildMtgPrintings(rows, base, rawSets, fetchedAt, marketplaceIds)
  step(
    `${rows.length} default_cards rows -> ${printings.printings.length} paper printings in ${formatDuration(Date.now() - started)}`,
  )
  for (const [reason, count] of Object.entries(skipped)) if (count > 0) step(`skipped ${count} (${reason})`)
  return printings
}
