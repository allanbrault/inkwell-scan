/**
 * Yu-Gi-Oh! prints — one per ARTWORK, read out of the fetched catalog.
 *
 * The catalog (data/yugioh/output/cards.json) is one row per card, and 125
 * cards have more than one artwork (Dark Magician has nine): each artwork is
 * its own picture with its own id in YGOPRODeck's `card_images`, the card's
 * `id` first and the rest in `extra.altArts`. So, like MTG and Flesh and
 * Blood, `printId !== cardId` for those:
 *
 *   printId  the artwork id (the card's passcode for its main art, an
 *            alternate passcode for the others): ~14.8k
 *   cardId   the card's passcode, the catalog id
 *
 * The printings (set codes and rarities, ~44k) are not artworks: a reprint
 * of Dark Magician in a tin is the same picture, which is why
 * data/yugioh/output/printings.json joins to these ids by its art key.
 *
 * WHERE THE ART COMES FROM. A print whose full rendition is already in a
 * local image mirror (`cdnMirrorRoot()`: `<root>/yugioh/en/full/<artId>.webp`,
 * which a build that re-hosts the art fills) points at it with `localPath`,
 * and the download stage skips it, so no artwork is fetched twice. Any other
 * print downloads from the catalog's own `imageLarge` with the art id swapped
 * in (`imageUrl`): YGOPRODeck's `images.ygoprodeck.com/images/cards/<id>.jpg`
 * for a catalog built with the default image source. Its API guide asks for
 * exactly this use: pull each image ONCE, store it locally, never hotlink,
 * and never at a high rate (the registry's politeness floor for this game is
 * set well under its limit). The download stage is resumable and skips every
 * file already on disk, so a re-run never asks for an image again.
 *
 * A mirrored full rendition may be narrower or wider than a downloaded one
 * (re-encoded to 440 px wide); the hasher normalizes every image to 512x512
 * before hashing, so the two hash alike, but a database built from a mix of
 * both is worth rebuilding from one source.
 */
import { existsSync } from 'node:fs'
import { loadCatalog } from '@inkwell/game-catalogs/load'
import { catalogFilePath, cdnMirrorImagePath, cdnMirrorRoot } from '@inkwell/game-catalogs/paths'
import { yugiohArtIds } from '@inkwell/game-catalogs/sources/yugioh'
import type { OverlayCard } from '@inkwell/game-catalogs/types'
import type { ListPrintsOptions, PrintRef } from '../types'

/**
 * The artwork's URL: the card's own `imageLarge` with the art id swapped into
 * its file name, whatever the extension (`/<id>.webp` on a re-host,
 * `/<id>.jpg` on YGOPRODeck). Throws when the file name is not the card id,
 * rather than download the main art under an alternate art's id.
 */
export function yugiohArtUrl(card: Pick<OverlayCard, 'id' | 'imageLarge'>, artId: string): string {
  if (artId === card.id) return card.imageLarge
  const pattern = new RegExp(`/${card.id}(\\.[A-Za-z0-9]+)(\\?.*)?$`)
  if (!pattern.test(card.imageLarge)) {
    throw new Error(`yugioh ${card.id}: cannot derive art ${artId} from ${card.imageLarge}`)
  }
  return card.imageLarge.replace(pattern, `/${artId}$1$2`)
}

/**
 * Catalog cards -> one print per artwork. Pure apart from `mirrorPath`, which
 * names an artwork's mirrored file when it is on disk (injected for tests).
 * `options.sets` matches the card's `setCode` case-insensitively.
 */
export function yugiohPrints(
  cards: readonly OverlayCard[],
  options: ListPrintsOptions = {},
  mirrorPath: (artId: string) => string | null = () => null,
): PrintRef[] {
  const wanted =
    options.sets && options.sets.length > 0 ? new Set(options.sets.map((code) => code.toLowerCase())) : null
  const limit = options.limit ?? Number.POSITIVE_INFINITY
  if (limit <= 0) return []

  const prints: PrintRef[] = []
  for (const card of cards) {
    if (wanted && !wanted.has(card.setCode.toLowerCase())) continue
    for (const artId of yugiohArtIds(card)) {
      const local = mirrorPath(artId)
      prints.push({
        printId: artId,
        cardId: card.id,
        ...(local ? { localPath: local } : { imageUrl: yugiohArtUrl(card, artId) }),
        setCode: card.setCode,
        name: card.name,
      })
      if (prints.length >= limit) return prints
    }
  }
  return prints
}

export async function listYugiohPrints(options: ListPrintsOptions = {}): Promise<PrintRef[]> {
  const catalog = await loadCatalog('yugioh', { reload: options.force ?? false })
  if (!catalog) {
    throw new Error(`No yugioh catalog at ${catalogFilePath('yugioh')}. Fetch it first: bun run catalogs fetch yugioh`)
  }
  const root = cdnMirrorRoot()
  const prints = yugiohPrints(catalog.cards, options, (artId) => {
    const file = cdnMirrorImagePath(root, 'yugioh', 'full', artId)
    return existsSync(file) ? file : null
  })
  const local = prints.filter((print) => print.localPath).length
  console.log(
    `  yugioh: ${local} of ${prints.length} artwork(s) read from the local image mirror at ${root}` +
      (local < prints.length ? "; the rest download once from the catalog's image URLs" : ''),
  )
  return prints
}
