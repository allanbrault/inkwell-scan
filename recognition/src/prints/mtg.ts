/**
 * Magic: The Gathering prints — Scryfall's `unique_artwork` bulk.
 *
 * The overlay catalog (data/mtg/output/cards.json) comes from Scryfall's
 * `oracle_cards` bulk: one printing per card *name*, 34,939 rows. That is the
 * right shape for decklists and the wrong shape for a scanner — MTG reprints
 * the same card with new art constantly, and a camera sees the art in front of
 * it, not the oracle text. Recognition therefore reads `unique_artwork`
 * instead: ~48k distinct artworks (the same number
 * `/cards/search?q=game:paper&unique=art` reports as `total_cards`).
 *
 * So MTG is the one game where `printId !== cardId`:
 *
 *   printId  the Scryfall *print* uuid of the artwork we hashed, face-qualified
 *            when a print has more than one artwork (see `mtgFacePrintId`)
 *   cardId   the id of the oracle card the overlay catalog holds, so a match
 *            resolves to something the overlays can actually display
 *
 * Joining the two: the catalog's `id` is the Scryfall card id of ONE printing
 * (`oracle_cards`' representative the day the card was first listed, kept
 * since: game-catalogs sources/mtg.ts), NOT the oracle id, so it can never be
 * compared with a print row's id. What both sides do carry is
 * `oracle_id` — game-catalogs stores it on every card as `extra.oracleId`
 * (verified: 34,939 of 34,939 catalog cards have one and all are distinct), so
 * the join is an exact id lookup and needs no normalized-name fallback.
 *
 * Everything below `mtgPrintFromRow` is pure; the streaming/network half is at
 * the bottom and mirrors game-catalogs' src/sources/mtg.ts, whose HTTP and
 * raw-cache plumbing this module reuses directly.
 */
import { downloadRaw, fetchJson, formatDuration, step } from '@inkwell/game-catalogs/fetch'
import { loadCatalog } from '@inkwell/game-catalogs/load'
import { catalogFilePath } from '@inkwell/game-catalogs/paths'
import type { OverlayCard } from '@inkwell/game-catalogs/types'
import type { ListPrintsOptions, PrintRef } from '../types'

const BULK_URL = 'https://api.scryfall.com/bulk-data'

// ---------------------------------------------------------------------------
// Raw shapes (only the fields we read)
// ---------------------------------------------------------------------------

export interface ScryfallArtworkImageUris {
  small?: string
  normal?: string
  large?: string
  png?: string
}

export interface ScryfallArtworkFace {
  name?: string
  image_uris?: ScryfallArtworkImageUris
}

export interface ScryfallArtworkRow {
  id: string
  oracle_id?: string
  name: string
  layout?: string
  set: string
  set_name?: string
  collector_number?: string
  /** 'paper' | 'arena' | 'mtgo'; absent on a few very old rows. */
  games?: string[]
  digital?: boolean
  set_type?: string
  image_uris?: ScryfallArtworkImageUris
  card_faces?: ScryfallArtworkFace[]
}

interface BulkDataList {
  data: { type: string; jsonl_download_uri?: string; download_uri?: string; updated_at?: string }[]
}

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

/**
 * Why a print row never reaches the hasher.
 *
 * `digital` and `not_paper` exist because a scanner will never be shown an
 * Arena- or MTGO-only printing, and hashing them only adds false neighbours.
 * `layout` / `set_type` mirror the sets game-catalogs drops (tokens, emblems,
 * art series, memorabilia), so an unmatched count below measures a real gap in
 * the catalog rather than a printing the catalog deliberately never held.
 */
export type MtgPrintSkipReason = 'digital' | 'not_paper' | 'layout' | 'set_type' | 'no_image'

/**
 * The layouts game-catalogs drops, plus `reversible_card`: Secret Lair's
 * back-to-back novelty printings are two different cards on one piece of
 * cardboard, so Scryfall gives them no `oracle_id` and there is nothing to
 * resolve a match back to. Dropping them here as a known layout rather than
 * letting them fall through keeps `unmatched` meaning "the join broke" — with
 * them skipped it is 0 of 54,574 rows, so any drift shows up immediately.
 */
const SKIPPED_LAYOUTS = new Set(['token', 'emblem', 'art_series', 'double_faced_token', 'reversible_card'])
const SKIPPED_SET_TYPES = new Set(['memorabilia', 'token'])

export interface MtgPrintsResult {
  prints: PrintRef[]
  /**
   * Rows that produced at least one print. A row can produce more than one —
   * a transforming card is two artworks — so this is NOT `prints.length`, and
   * it is the term that makes the row accounting add up:
   * `matchedRows + skipped + unmatched` = every row inspected.
   */
  matchedRows: number
  /** Rows whose oracle card is not in the overlay catalog. Dropped, never silently. */
  unmatched: number
  /** Rows dropped before the catalog lookup; `skippedByReason` breaks it down. */
  skipped: number
  skippedByReason: Record<MtgPrintSkipReason, number>
}

export function emptySkipCounts(): Record<MtgPrintSkipReason, number> {
  return { digital: 0, not_paper: 0, layout: 0, set_type: 0, no_image: 0 }
}

/** oracle id -> catalog card id, the whole printId -> cardId join. */
export function mtgCatalogIndex(catalogCards: OverlayCard[]): Map<string, string> {
  const index = new Map<string, string>()
  for (const card of catalogCards) {
    const oracleId = card.extra?.oracleId
    if (typeof oracleId === 'string' && oracleId !== '') index.set(oracleId, card.id)
  }
  return index
}

/**
 * Which rendition of one image set to hash. `normal` is the 488x680 rendition
 * (~97 KB), comfortably above the 440px the Lorcana hash database was tuned
 * on; `large`/`png` only stand in when a row is missing it.
 */
function pickPrintImage(uris: ScryfallArtworkImageUris | undefined): string | null {
  if (!uris) return null
  return uris.normal ?? uris.large ?? uris.png ?? null
}

/** One face worth hashing: which slot it is, its art, and what to call it. */
interface MtgPrintFace {
  index: number
  imageUrl: string
  name: string
}

/**
 * Every physically distinct artwork on one printing.
 *
 * A row carrying top-level `image_uris` has exactly one photographable face,
 * even when it also has `card_faces` — split, adventure and flip cards print
 * both halves on the same piece of cardboard, and their faces exist only to
 * describe the two text boxes. Those rows keep producing a single print.
 *
 * A transforming or modal DFC carries no top-level images and hangs a set on
 * each face instead. A scanner sees whichever side is up, so BOTH sides are
 * artworks we have to hash: taking only `card_faces[0]` left every transformed
 * card unrecognizable. Faces without art (rare, and one half of a row Scryfall
 * only partly filled in) contribute nothing.
 */
function mtgPrintFaces(row: ScryfallArtworkRow): MtgPrintFace[] {
  const rootImage = pickPrintImage(row.image_uris)
  if (rootImage) return [{ index: 0, imageUrl: rootImage, name: row.card_faces?.[0]?.name ?? row.name }]

  const faces: MtgPrintFace[] = []
  row.card_faces?.forEach((face, index) => {
    const imageUrl = pickPrintImage(face.image_uris)
    if (imageUrl) faces.push({ index, imageUrl, name: face.name ?? row.name })
  })
  return faces
}

/**
 * The print id for one face.
 *
 * Face 0 keeps the bare Scryfall print uuid: single-faced cards — 47.6k of the
 * 48.5k prints — must come out byte-identical to what they were before faces
 * existed, or the index and hash database already on disk are invalidated and
 * the whole ~5 GB of art has to be re-downloaded. Later faces append
 * `:<faceIndex>`.
 *
 * The colon survives `sanitizePrintId` (../paths.ts) as '_', so the file on
 * disk is `<uuid>_1.webp`. That cannot collide with anything: a bare Scryfall
 * uuid is 36 characters of [0-9a-f-] and holds no '_' at all, and within one
 * uuid the face indexes are distinct by construction. Verified against the
 * real bulk — every printId and every sanitized filename is unique.
 */
/**
 * Faces whose printed "art" is the ordinary Magic card back: two Mystery
 * Booster 2 playtest transform cards print the regular back on their second
 * face, and Scryfall's back-face image is exactly that back. Hashed as a
 * print, every face-down card on a table was named as one of them (the card
 * benchmark found ~1.4 such names per MTG table frame). Nothing in Scryfall's
 * row marks them; the list was found by comparing every second face against
 * the back, and is checked again whenever the bank is rebuilt.
 */
export const MTG_CARD_BACK_FACES = new Set([
  '062bb64d-b256-48c9-8159-8146bc0549ef:1', // Plant a Sapling // Fully-Grown Treefolk (mb2)
  'c9c1e5c2-8706-4c46-8b25-b045020a3a7f:1', // Liliana's Other Contract // Liliana's Undead Minion (mb2)
])

export function mtgFacePrintId(printUuid: string, faceIndex: number): string {
  return faceIndex === 0 ? printUuid : `${printUuid}:${faceIndex}`
}

/**
 * One `unique_artwork` row -> one print per artwork on it, or the reason it
 * produced none. `no_image` means no face had art, not that the row lacked
 * top-level `image_uris`.
 *
 * Every face resolves to the SAME `cardId`: the two sides of a transforming
 * card are one oracle card, and one card is what the overlays display.
 */
export function mtgPrintsFromRow(
  row: ScryfallArtworkRow,
  cardIdByOracleId: Map<string, string>,
): PrintRef[] | MtgPrintSkipReason | 'unmatched' {
  if (row.digital === true) return 'digital'
  // A missing `games` array is an old row, not a digital one — keep it.
  if (row.games && !row.games.includes('paper')) return 'not_paper'
  if (row.layout && SKIPPED_LAYOUTS.has(row.layout)) return 'layout'
  if (row.set_type && SKIPPED_SET_TYPES.has(row.set_type)) return 'set_type'

  const faces = mtgPrintFaces(row)
  if (faces.length === 0) return 'no_image'

  const cardId = row.oracle_id ? cardIdByOracleId.get(row.oracle_id) : undefined
  if (!cardId) return 'unmatched'

  // The face name beats the combined "A // B" for logs and `recognition
  // inspect`: it names the side actually hashed, which is the side a mismatch
  // would send you to look at.
  return faces
    .filter((face) => !MTG_CARD_BACK_FACES.has(mtgFacePrintId(row.id, face.index)))
    .map((face) => ({
      printId: mtgFacePrintId(row.id, face.index),
      cardId,
      imageUrl: face.imageUrl,
      setCode: row.set,
      name: face.name,
    }))
}

/**
 * Whole-list normalization, for tests and any caller holding the rows in
 * memory. `listMtgPrints` streams the bulk file through `mtgPrintsFromRow`
 * instead — 48k parsed Scryfall rows will not fit anywhere pleasant.
 */
export function normalizeMtgPrints(
  rows: ScryfallArtworkRow[],
  catalogCards: OverlayCard[],
  options: ListPrintsOptions = {},
): MtgPrintsResult {
  const index = mtgCatalogIndex(catalogCards)
  const wanted =
    options.sets && options.sets.length > 0 ? new Set(options.sets.map((code) => code.toLowerCase())) : null
  const limit = options.limit ?? Number.POSITIVE_INFINITY

  const prints: PrintRef[] = []
  const skippedByReason = emptySkipCounts()
  let matchedRows = 0
  let unmatched = 0

  if (limit > 0) {
    for (const row of rows) {
      // Filtered-out sets are not "skipped" — they were never asked for.
      if (wanted && !wanted.has(row.set.toLowerCase())) continue
      const result = mtgPrintsFromRow(row, index)
      if (result === 'unmatched') unmatched += 1
      else if (typeof result === 'string') skippedByReason[result] += 1
      else {
        matchedRows += 1
        // `limit` is a hard cap, so a multi-face row can be cut in half by it.
        // Only smoke runs pass one, and stopping mid-row beats overshooting.
        for (const print of result) {
          if (prints.length >= limit) break
          prints.push(print)
        }
      }
      if (prints.length >= limit) break
    }
  }

  const skipped = Object.values(skippedByReason).reduce((sum, count) => sum + count, 0)
  return { prints, matchedRows, unmatched, skipped, skippedByReason }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/**
 * Read a gzipped JSONL file line by line without holding the whole text —
 * `unique_artwork` is ~37 MB compressed and well over 200 MB expanded. Scryfall
 * serves the bulk file as an opaque gzip body (no Content-Encoding, so `fetch`
 * does not unwrap it), but the magic bytes are checked anyway: an upstream
 * switch to plain JSONL should read fine rather than throw from deep inside
 * DecompressionStream.
 */
async function* jsonLines(filePath: string): AsyncGenerator<string> {
  const file = Bun.file(filePath)
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer())
  const gzipped = head[0] === 0x1f && head[1] === 0x8b
  const stream = gzipped ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream()

  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true })
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      const line = buffer.slice(0, index).trim()
      if (line !== '') yield line
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
    }
  }
  buffer += decoder.decode()
  const rest = buffer.trim()
  if (rest !== '') yield rest
}

/**
 * Every distinct paper artwork, joined back to the overlay catalog.
 *
 * The bulk file is cached by game-catalogs' `downloadRaw` under
 * `data/mtg/raw/` — the same directory `recognitionRawDir('mtg')` names — for
 * six hours; `options.force` re-downloads it.
 */
export async function listMtgPrints(options: ListPrintsOptions = {}): Promise<PrintRef[]> {
  const catalog = await loadCatalog('mtg')
  if (!catalog) {
    throw new Error(`No mtg catalog at ${catalogFilePath('mtg')}. Fetch it first: bun run catalogs fetch mtg`)
  }
  const index = mtgCatalogIndex(catalog.cards)
  step(`${index.size} oracle cards in the mtg catalog`)

  step('GET api.scryfall.com/bulk-data')
  const bulk = await fetchJson<BulkDataList>(BULK_URL, { label: 'scryfall bulk-data' })
  const entry = bulk.data.find((item) => item.type === 'unique_artwork')
  const bulkUrl = entry?.jsonl_download_uri ?? entry?.download_uri
  if (!bulkUrl) throw new Error('Scryfall bulk-data has no unique_artwork entry with a download uri')

  const isJsonl = bulkUrl.includes('.jsonl')
  const rawName = isJsonl ? 'unique-artwork.jsonl.gz' : 'unique-artwork.json.gz'
  const rawFile = await downloadRaw('mtg', rawName, bulkUrl, { force: options.force, label: 'scryfall unique_artwork' })

  const wanted =
    options.sets && options.sets.length > 0 ? new Set(options.sets.map((code) => code.toLowerCase())) : null
  const limit = options.limit ?? Number.POSITIVE_INFINITY

  const prints: PrintRef[] = []
  const skippedByReason = emptySkipCounts()
  let matchedRows = 0
  let extraFaces = 0
  let unmatched = 0
  let parsed = 0
  const started = Date.now()

  for await (const line of jsonLines(rawFile)) {
    if (prints.length >= limit) break
    // The pre-JSONL bulk file was one big array; tolerate its stray brackets.
    const trimmed = line.replace(/^[[,]/, '').replace(/[,\]]$/, '').trim()
    if (trimmed === '' || trimmed === '[' || trimmed === ']') continue
    let row: ScryfallArtworkRow
    try {
      row = JSON.parse(trimmed) as ScryfallArtworkRow
    } catch {
      continue
    }
    parsed += 1
    if (wanted && !wanted.has(row.set.toLowerCase())) continue

    const result = mtgPrintsFromRow(row, index)
    if (result === 'unmatched') unmatched += 1
    else if (typeof result === 'string') skippedByReason[result] += 1
    else {
      matchedRows += 1
      extraFaces += result.length - 1
      for (const print of result) {
        if (prints.length >= limit) break
        prints.push(print)
      }
    }
  }

  step(
    `parsed ${parsed} unique_artwork rows in ${formatDuration(Date.now() - started)}, kept ${prints.length} prints from ${matchedRows} rows (${extraFaces} extra faces)`,
  )
  for (const [reason, count] of Object.entries(skippedByReason)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  if (unmatched > 0) {
    // Expected and small: printings of cards the oracle catalog itself dropped
    // (no image, no type line). A jump here means the join broke.
    step(`dropped ${unmatched} print(s) whose oracle card is not in the catalog`)
  }
  if (prints.length === 0) throw new Error('Scryfall unique_artwork produced no prints')

  // Every parsed row is accounted for exactly once — kept, skipped for a named
  // reason, unmatched, or filtered out by `--set`. Say so, so a future drift in
  // the row counts is visible in the run's own output.
  const skipped = Object.values(skippedByReason).reduce((sum, count) => sum + count, 0)
  const filtered = parsed - matchedRows - skipped - unmatched
  step(`rows: ${matchedRows} kept + ${skipped} skipped + ${unmatched} unmatched + ${filtered} filtered = ${parsed}`)

  const cards = new Set(prints.map((print) => print.cardId))
  step(`${prints.length} artworks across ${cards.size} catalog cards`)
  return prints
}
