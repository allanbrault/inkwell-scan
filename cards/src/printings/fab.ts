/**
 * Flesh and Blood printings — every printing in the-fab-cube dump.
 *
 * The dump nests each card's printings (set, collector number, edition,
 * foiling, art variations: ~16.7k) under the card; the recognizer hashes one
 * per ARTWORK (~9.9k, the recognition CLI's prints/fab.ts), so an Unlimited Rainbow Foil
 * or a First Edition of a card is a printing here and an artwork print there.
 * The artwork key is `fabArtworkKey` (../sources/fab.ts: set + collector
 * number + art variations), the exact key that collapses them.
 *
 * The file is the dump `catalogs fetch fab` already caches
 * (data/fab/raw/fab-cards.json + fab-sets.json): no extra download.
 *
 * Product ids are deliberately NOT copied from the dump's
 * `tcgplayer_product_id`: some point at the next card (OMN173 / OMN174), and
 * a TCGplayer product holds every edition and foiling of a collector number
 * anyway, so a reader that wants one validates it per artwork instead.
 */
import { downloadRaw, step, type SourceOptions } from '../fetch'
import {
  FAB_EDITION_NAMES,
  FAB_SOURCE,
  fabCollectorNumber,
  fabRawUrl,
  FAB_DEFAULT_REF,
  fabArtworkKey,
  type FabCard,
  type FabPrinting,
  type FabSet,
} from '../sources/fab'
import type { GameCatalogFile } from '../types'
import { PRINTINGS_FILE_VERSION, type CatalogPrinting, type PrintingSet, type PrintingsFile } from './types'

/** A printing's finishes and treatments, named as the recognizer's prints name them. */
const FINISH_NAMES: Readonly<Record<string, string>> = { S: 'standard', R: 'rainbow', C: 'cold', G: 'gold' }
const TREATMENT_NAMES: Readonly<Record<string, string>> = {
  EA: 'extended art',
  FA: 'full art',
  AA: 'alternate art',
  AB: 'alternate border',
  AT: 'alternate text',
  HS: 'half size',
}
const FOILING_ORDER = ['S', 'R', 'C', 'G']
const EDITION_ORDER = ['A', 'F', 'U', 'N']

function rank(order: readonly string[], value: string | undefined): number {
  const index = order.indexOf(value ?? '')
  return index === -1 ? order.length : index
}

/** Release date per set and per (set, edition): 'WTR' -> first date, 'WTR|U' -> Unlimited's. */
export function fabEditionDates(rawSets: readonly FabSet[]): Map<string, string> {
  const dates = new Map<string, string>()
  const keep = (key: string, date: string) => {
    const current = dates.get(key)
    if (current === undefined || date < current) dates.set(key, date)
  }
  for (const set of rawSets) {
    for (const printing of set.printings ?? []) {
      const date = (printing.initial_release_date ?? '').slice(0, 10)
      if (date === '') continue
      keep(set.id, date)
      if (printing.edition) keep(`${set.id}|${printing.edition}`, date)
    }
  }
  return dates
}

export function fabPrintingFromRaw(printing: FabPrinting, cardId: string, dates: ReadonlyMap<string, string>): CatalogPrinting {
  const treatments = [...(printing.art_variations ?? [])].sort().map((code) => TREATMENT_NAMES[code] ?? code)
  const finish = printing.foiling ? (FINISH_NAMES[printing.foiling] ?? printing.foiling) : undefined
  const setDate = dates.get(printing.set_id)
  const editionDate = printing.edition ? dates.get(`${printing.set_id}|${printing.edition}`) : undefined
  const image = (printing.image_url ?? '').trim()
  return {
    id: printing.unique_id,
    cardId,
    set: printing.set_id,
    number: fabCollectorNumber(printing.id, printing.set_id),
    art: fabArtworkKey(printing),
    ...(editionDate && editionDate !== setDate ? { releasedAt: editionDate } : {}),
    ...(finish ? { finishes: [finish] } : {}),
    ...(treatments.length > 0 ? { treatments } : {}),
    printCode: printing.id,
    ...(printing.edition ? { edition: FAB_EDITION_NAMES[printing.edition] ?? printing.edition } : {}),
    ...(image ? { image } : {}),
  }
}

/** Dump -> the printings file. Pure. Only cards the catalog holds (`catalog.cards` ids) are kept. */
export function buildFabPrintings(
  rawCards: readonly FabCard[],
  rawSets: readonly FabSet[],
  catalog: Pick<GameCatalogFile, 'cards'>,
  fetchedAt = new Date().toISOString(),
): { file: PrintingsFile; unmatched: number } {
  const order = new Map(catalog.cards.map((card, index) => [card.id, index]))
  const dates = fabEditionDates(rawSets)
  const names = new Map(rawSets.map((set) => [set.id, set.name]))
  const sets: Record<string, PrintingSet> = {}
  const kept: { printing: CatalogPrinting; raw: FabPrinting }[] = []
  let unmatched = 0
  for (const card of rawCards) {
    if (!order.has(card.unique_id)) {
      unmatched += card.printings?.length ?? 0
      continue
    }
    for (const raw of card.printings ?? []) {
      if (!sets[raw.set_id]) {
        const releasedAt = dates.get(raw.set_id)
        sets[raw.set_id] = { name: names.get(raw.set_id) ?? raw.set_id, ...(releasedAt ? { releasedAt } : {}) }
      }
      kept.push({ printing: fabPrintingFromRaw(raw, card.unique_id, dates), raw })
    }
  }
  const dateOf = (entry: (typeof kept)[number]) => entry.printing.releasedAt ?? sets[entry.printing.set]?.releasedAt ?? '9999'
  kept.sort(
    (a, b) =>
      order.get(a.printing.cardId)! - order.get(b.printing.cardId)! ||
      dateOf(a).localeCompare(dateOf(b)) ||
      a.printing.set.localeCompare(b.printing.set) ||
      (a.printing.number ?? '').localeCompare(b.printing.number ?? '', 'en', { numeric: true }) ||
      (a.printing.art ?? '').localeCompare(b.printing.art ?? '') ||
      rank(EDITION_ORDER, a.raw.edition) - rank(EDITION_ORDER, b.raw.edition) ||
      rank(FOILING_ORDER, a.raw.foiling) - rank(FOILING_ORDER, b.raw.foiling) ||
      a.printing.id.localeCompare(b.printing.id),
  )
  return {
    file: {
      gameId: 'fab',
      version: PRINTINGS_FILE_VERSION,
      fetchedAt,
      source: { ...FAB_SOURCE },
      sets,
      printings: kept.map((entry) => entry.printing),
    },
    unmatched,
  }
}

export async function fetchFabPrintings(base: GameCatalogFile, options: SourceOptions = {}): Promise<PrintingsFile> {
  const ref = options.source?.trim() || FAB_DEFAULT_REF
  const cardsFile = await downloadRaw('fab', 'fab-cards.json', fabRawUrl('card.json', ref), {
    force: options.force,
    label: `the-fab-cube@${ref} card.json`,
  })
  const setsFile = await downloadRaw('fab', 'fab-sets.json', fabRawUrl('set.json', ref), {
    force: options.force,
    label: `the-fab-cube@${ref} set.json`,
  })
  const rawCards = (await Bun.file(cardsFile).json()) as FabCard[]
  const rawSets = (await Bun.file(setsFile).json()) as FabSet[]
  const { file, unmatched } = buildFabPrintings(rawCards, rawSets, base)
  step(`${file.printings.length} printings of ${base.cards.length} cards`)
  if (unmatched > 0) step(`skipped ${unmatched} printing(s) of cards the catalog does not hold`)
  return file
}
