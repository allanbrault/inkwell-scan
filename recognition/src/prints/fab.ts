/**
 * Flesh and Blood prints — the printings nested inside the-fab-cube dump.
 *
 * The overlay catalog (data/fab/output/cards.json) holds one row per card,
 * which is the right shape for a decklist and the wrong one for a scanner:
 * Flesh and Blood reprints a card across sets, editions and art treatments,
 * and a camera sees the art in front of it. So, like MTG, this is a game
 * where `printId !== cardId`:
 *
 *   printId  the printing's own `unique_id`
 *   cardId   the card's `unique_id`, which IS the overlay catalog's id, so
 *            the join is exact and needs no name matching
 *
 * DEDUPING FOILS. The dump has 16,686 printings but only ~9,954 artworks:
 * a Rainbow Foil and a Cold Foil of the same collector number are the same
 * picture through a different treatment, stored as separate files. Hashing
 * all of them would spend three times the download budget to fill the
 * matcher with near-identical neighbours, so printings are collapsed on
 * `set_id + collector number + art variations` — the key that changes exactly
 * when the artwork does. Editions collapse with them (Alpha, First and
 * Unlimited of one card share art); an Extended Art or Full Art printing does
 * not, because its `art_variations` differ.
 *
 * The chosen printing per artwork is the plainest one available, so the
 * hashed image is the ungimmicked scan.
 */
import { downloadRaw } from '@inkwell/game-catalogs/fetch'
import { fabRawUrl, type FabCard, type FabPrinting } from '@inkwell/game-catalogs/sources/fab'
import type { ListPrintsOptions, PrintRef } from '../types'

/**
 * The key that changes exactly when the picture does. Foiling and edition are
 * deliberately absent; art variations are deliberately present.
 */
export function fabArtworkKey(printing: FabPrinting): string {
  const variations = [...(printing.art_variations ?? [])].sort().join('+')
  return `${printing.set_id}/${printing.id}/${variations}`
}

/** Plain beats treated: the scan we want is the one without a finish on it. */
function plainer(a: FabPrinting, b: FabPrinting): FabPrinting {
  const rank = (printing: FabPrinting) => (printing.foiling === 'S' ? 0 : 1)
  if (rank(a) !== rank(b)) return rank(a) < rank(b) ? a : b
  return a.id.localeCompare(b.id) <= 0 ? a : b
}

export interface FabPrintsResult {
  prints: PrintRef[]
  /** Printings collapsed into an artwork already seen (foils, editions). */
  duplicateArtworks: number
  /** Printings with no image at all. */
  noImage: number
}

/**
 * Cards -> one print per distinct artwork. Pure: the download half is
 * `listFabPrints`. `options.sets` matches `set_id` case-insensitively.
 */
export function fabPrints(cards: readonly FabCard[], options: ListPrintsOptions = {}): FabPrintsResult {
  const wanted =
    options.sets && options.sets.length > 0 ? new Set(options.sets.map((code) => code.toLowerCase())) : null
  const limit = options.limit ?? Number.POSITIVE_INFINITY

  // Two passes so `--limit` and `--set` cut the finished list rather than the
  // dedupe, which would otherwise pick a foil just because it came first.
  const byArtwork = new Map<string, { printing: FabPrinting; card: FabCard }>()
  let duplicateArtworks = 0
  let noImage = 0

  for (const card of cards) {
    for (const printing of card.printings ?? []) {
      if (wanted && !wanted.has((printing.set_id ?? '').toLowerCase())) continue
      if ((printing.image_url ?? '').trim() === '') {
        noImage += 1
        continue
      }
      const key = fabArtworkKey(printing)
      const existing = byArtwork.get(key)
      if (existing) {
        duplicateArtworks += 1
        byArtwork.set(key, { printing: plainer(existing.printing, printing), card })
        continue
      }
      byArtwork.set(key, { printing, card })
    }
  }

  const prints: PrintRef[] = []
  for (const { printing, card } of byArtwork.values()) {
    if (prints.length >= limit) break
    prints.push({
      printId: printing.unique_id,
      cardId: card.unique_id,
      imageUrl: printing.image_url!.trim(),
      setCode: printing.set_id,
      name: card.name,
    })
  }
  return { prints, duplicateArtworks, noImage }
}

/**
 * Download the dump and turn it into prints.
 *
 * This is the same file `catalogs fetch fab` caches, under the same name, so
 * running the two in either order costs one download rather than two.
 */
export async function listFabPrints(options: ListPrintsOptions = {}): Promise<PrintRef[]> {
  const file = await downloadRaw('fab', 'fab-cards.json', fabRawUrl('card.json'), {
    force: options.force,
    label: 'the-fab-cube card.json',
  })
  const cards = (await Bun.file(file).json()) as FabCard[]
  if (!Array.isArray(cards) || cards.length === 0) throw new Error('the-fab-cube returned no cards')
  return fabPrints(cards, options).prints
}
