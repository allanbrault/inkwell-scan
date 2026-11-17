/**
 * Riftbound, Pokémon, One Piece and Star Wars: Unlimited prints — read
 * straight out of the fetched catalog.
 *
 * All four sources number every printing separately, so `data/<game>/output/cards.json`
 * already holds exactly one entry per distinct artwork: a print *is* a catalog
 * card, `printId === cardId`, and nothing has to be fetched beyond the file
 * `catalogs fetch` already wrote. One Piece qualifies because its dataset
 * lists every parallel and reprint artwork as its own entry (`OP01-016_p1`),
 * and SWU because the catalog keeps only the `Normal` variant of a card, one
 * row per printed picture. MTG and Flesh and Blood are the odd ones out (many
 * artworks per catalog card — see ./mtg and ./fab) and Lorcana reads its art
 * off disk (see ./lorcana).
 *
 * Which image URL to hash — the rule, so the next game does not need a new
 * special case:
 *
 *   Take `imageLarge`. The hasher normalizes every image to 512x512 and the
 *   Lorcana database the browser and mobile matchers already read was tuned on
 *   440x614 source thumbnails, so a source materially narrower than that
 *   arrives upscaled, loses the fine detail the partial (top/left) hashes lean
 *   on, and stops being comparable. `imageSmall` is a thumbnail on every source
 *   we have — TCGdex's `low.webp` is 245x337, Riot's is `?w=320` — while
 *   `imageLarge` clears the bar at a size we can afford one-off:
 *   TCGdex `high.webp` ~131 KB, Riot `?w=744` ~104 KB.
 *
 *   `imageSmall` only becomes the better pick for a future game if it is at
 *   least ~440px wide *and* that game's large rendition is wastefully big.
 *   Until a source actually looks like that, one rule beats an if-chain.
 */
import { loadCatalog } from '@inkwell/game-catalogs/load'
import { catalogFilePath } from '@inkwell/game-catalogs/paths'
import type { OverlayCard } from '@inkwell/game-catalogs/types'
import type { ListPrintsOptions, PrintRef } from '../types'

/** The games whose catalog is already one row per printing. */
export type CatalogPrintGameId = 'riftbound' | 'pokemon' | 'onepiece' | 'swu' | 'cyberpunk'

/**
 * Catalog cards -> prints. Pure: the network/disk half is `listCatalogPrints`.
 * `options.sets` matches `setCode` case-insensitively (Pokémon's codes are
 * lowercase, everyone else's uppercase, and nobody wants to remember which).
 */
export function catalogPrints(cards: OverlayCard[], options: ListPrintsOptions = {}): PrintRef[] {
  const wanted =
    options.sets && options.sets.length > 0 ? new Set(options.sets.map((code) => code.toLowerCase())) : null
  const limit = options.limit ?? Number.POSITIVE_INFINITY
  if (limit <= 0) return []

  const prints: PrintRef[] = []
  for (const card of cards) {
    if (wanted && !wanted.has(card.setCode.toLowerCase())) continue
    // writeCatalog already refuses cards with no imageLarge; belt and braces,
    // because a print with no URL would fail deep inside the download stage.
    if (!card.imageLarge) continue

    prints.push({
      printId: card.id,
      cardId: card.id,
      imageUrl: card.imageLarge,
      setCode: card.setCode,
      name: card.name,
    })
    if (prints.length >= limit) break
  }
  return prints
}

/**
 * Load the game's catalog and turn it into prints.
 *
 * `options.force` only busts the loader's per-process cache — there is no
 * upstream download on this path, so a stale *file* is `catalogs fetch`'s
 * problem, not ours.
 */
export async function listCatalogPrints(
  gameId: CatalogPrintGameId,
  options: ListPrintsOptions = {},
): Promise<PrintRef[]> {
  const catalog = await loadCatalog(gameId, { reload: options.force ?? false })
  if (!catalog) {
    throw new Error(
      `No ${gameId} catalog at ${catalogFilePath(gameId)}. Fetch it first: bun run catalogs fetch ${gameId}`,
    )
  }
  return catalogPrints(catalog.cards, options)
}
