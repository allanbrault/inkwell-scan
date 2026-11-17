/**
 * Lorcana prints — already on disk, so this is the cheap one.
 *
 * The Lorcana pipeline (the lorcana toolkit, `bun run lorcana`) downloads and
 * thumbnails every card itself, so recognition has nothing to fetch: each
 * print sets `localPath` and no `imageUrl`, and the download stage skips the
 * game entirely. The card list comes from `data/lorcana/output/cards_all.json`,
 * the toolkit's build output (a file, no database).
 *
 * The images are `<imageDir>/cards/en/thumbnail/<id>.webp` at 440x614: the
 * exact corpus the committed `card_hashes_complete.json` was built from. Every
 * card's own `translations.en.image_small_url` is that same path (verified for
 * all 3,244 cards), so the id-derived path below is not a guess, and
 * `printId === cardId === card.id` keeps a regenerated database directly
 * comparable to the committed one, card for card.
 *
 * Missing thumbnails: prints are returned whether or not the file exists. The
 * hash stage already stats every file and reports a `missing` count, so
 * filtering here would only move the same number somewhere quieter and make
 * this list disagree with the catalog. (Today nothing is missing — all 3,244.)
 *
 * WITHOUT THE TOOLKIT'S CATALOG (cards_all.json not built yet), the prints
 * come from the Lorcast catalog instead
 * (`bun run catalogs fetch lorcana`, @inkwell/game-catalogs/sources/lorcast):
 * one print per card with an `imageUrl`, downloaded by the images stage like
 * any other game's. The ids are the same `<set>-<number>`. It is a fallback,
 * taken only when cards_all.json is absent, or on request (`--source lorcast`):
 * missing thumbnails never switch the corpus silently.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { loadLorcastCatalog, lorcastCatalogPath } from '@inkwell/game-catalogs/sources/lorcast'
import { REPO_ROOT, dataRoot } from '../paths'
import type { ListPrintsOptions, PrintRef } from '../types'
import { catalogPrints } from './catalog'

/**
 * The subset of a `cards_all.json` entry this module reads. The file is far
 * richer (prices, abilities, four languages); nothing else matters here.
 */
export interface LorcanaCatalogCard {
  /** '13-1', 'Q2-1' — set prefix, dash, card number. */
  id: string
  /** Every product the card appeared in: ['set8'], ['quest2', 'set8']... */
  expansions?: string[]
  translations?: Record<string, { name?: string; title?: string | null } | undefined>
}

/**
 * Shared with the lorcana toolkit, which honors the same variables:
 * LORCANA_IMAGE_DIR for public/lorcana/images and LORCANA_OUTPUT_DIR for the
 * built catalog. Defaults are the repo-root trees both apps read.
 */
export function lorcanaImageDir(): string {
  return process.env.LORCANA_IMAGE_DIR || path.join(REPO_ROOT, 'public', 'lorcana', 'images')
}

/** The 440x614 thumbnails the hash database has always been built from. */
export function lorcanaThumbnailDir(): string {
  return path.join(lorcanaImageDir(), 'cards', 'en', 'thumbnail')
}

export function lorcanaCardsPath(): string {
  const outputDir = process.env.LORCANA_OUTPUT_DIR || path.join(dataRoot(), 'lorcana', 'output')
  return path.join(outputDir, 'cards_all.json')
}

/**
 * The set a card was printed in.
 *
 * A card's id prefix names its numbered set ('8-15' -> set8), while
 * `expansions` also lists the promo products that reprinted it ('quest2'), so
 * the prefix is the one to trust. It is matched back against `expansions` so
 * the code reads like the set ids in sets_all.json ('set8', 'quest2') rather
 * than a bare '8'.
 */
export function lorcanaSetCode(card: LorcanaCatalogCard): string {
  const prefix = card.id.split('-')[0] ?? ''
  const expansions = card.expansions ?? []
  const numbered = `set${prefix}`
  if (expansions.includes(numbered)) return numbered
  return expansions[0] ?? prefix
}

/** 'Woody - Helping a Friend', for logs and `recognition inspect`. */
export function lorcanaCardName(card: LorcanaCatalogCard): string | undefined {
  const english = card.translations?.en
  const name = english?.name
  if (!name) return undefined
  return english?.title ? `${name} - ${english.title}` : name
}

/** Catalog cards -> prints. Pure; `thumbnailDir` is injected so tests need no disk. */
export function lorcanaPrints(
  cards: LorcanaCatalogCard[],
  options: ListPrintsOptions = {},
  thumbnailDir: string = lorcanaThumbnailDir(),
): PrintRef[] {
  const wanted =
    options.sets && options.sets.length > 0 ? new Set(options.sets.map((code) => code.toLowerCase())) : null
  const limit = options.limit ?? Number.POSITIVE_INFINITY
  if (limit <= 0) return []

  const prints: PrintRef[] = []
  for (const card of cards) {
    const setCode = lorcanaSetCode(card)
    if (wanted && !wanted.has(setCode.toLowerCase())) continue

    prints.push({
      printId: card.id,
      cardId: card.id,
      localPath: path.join(thumbnailDir, `${card.id}.webp`),
      setCode,
      name: lorcanaCardName(card),
    })
    if (prints.length >= limit) break
  }
  return prints
}

/** Prints from the Lorcast catalog: one per card, downloaded from its `imageLarge`. */
export async function listLorcastPrints(options: ListPrintsOptions = {}): Promise<PrintRef[]> {
  const catalog = await loadLorcastCatalog()
  if (!catalog) {
    throw new Error(`No Lorcast catalog at ${lorcastCatalogPath()}. Fetch it first: bun run catalogs fetch lorcana`)
  }
  return catalogPrints(catalog.cards, options)
}

export async function listLorcanaPrints(options: ListPrintsOptions = {}): Promise<PrintRef[]> {
  const file = lorcanaCardsPath()
  if (options.source !== undefined && options.source !== 'lorcast') {
    throw new Error(`lorcana: unknown --source '${options.source}' (the only alternate source is 'lorcast')`)
  }
  if (options.source === 'lorcast' || !existsSync(file)) {
    console.log(`  lorcana: ${options.source ? 'reading' : `no toolkit catalog at ${file}; reading`} the Lorcast catalog`)
    return listLorcastPrints(options)
  }
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`No Lorcana catalog at ${file}. Build it first: bun run lorcana build`)
    }
    throw error
  }

  const cards = JSON.parse(raw) as LorcanaCatalogCard[]
  if (!Array.isArray(cards)) throw new Error(`${file} is not an array of cards`)
  return lorcanaPrints(cards, options)
}
