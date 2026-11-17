/**
 * Yu-Gi-Oh! printings — every entry of every card's `card_sets[]` in
 * YGOPRODeck's card list: one per (printed set code, rarity), ~44.6k for
 * ~14.1k cards. Dark Magician alone is printed at forty-odd codes, from
 * LOB-005 to the latest tin, and the same code at several rarities is
 * several printings (SBCB-EN001 Common and Secret Rare).
 *
 * The file is the raw list `catalogs fetch yugioh` already caches
 * (data/yugioh/raw/ygoprodeck-cards.json + ygoprodeck-sets.json): no extra
 * download.
 *
 *   id        built, since YGOPRODeck has none: `<passcode>:<code>:<rarity>`,
 *             the rarity as its short code ('UR', 'ScR') or, for the ~1.5k
 *             printings without one, the rarity name. Unique within a card
 *             (no card repeats a code + rarity); a collision anyway gets a
 *             `~2` suffix rather than failing the write.
 *   set       the printed prefix 'LOB', number the rest 'EN005', printCode
 *             the whole 'LOB-EN005' — the same split as the catalog row
 *   setName   the product, when it is not the set code's own name (the
 *             header of sources/yugioh.ts on shared set codes)
 *   rarity    the printing's rarity, as YGOPRODeck spells it
 *   art       the card's MAIN artwork id (its passcode). YGOPRODeck does not
 *             say which artwork a printing of a multi-art card uses (125
 *             cards have alternates), so every printing names the main one;
 *             a printing that really is an alternate art (Dark Magician's
 *             original 46986414 art in LOB) is mislabelled until a source
 *             says otherwise. This is the recognizer print id of that art,
 *             which ./join.ts takes as is.
 *   releasedAt  the product's TCG date, when it differs from the set's
 *
 * OCG-only cards have no printings and so no entries, and no printing
 * carries a marketplace product id.
 */
import { step, type SourceOptions } from '../fetch'
import {
  YUGIOH_SOURCE,
  downloadYugiohRaw,
  yugiohCollectorNumber,
  yugiohSetIndex,
  yugiohSetPrefix,
  type YgoCard,
  type YgoCardSet,
  type YgoSet,
} from '../sources/yugioh'
import type { GameCatalogFile } from '../types'
import { PRINTINGS_FILE_VERSION, type CatalogPrinting, type PrintingSet, type PrintingsFile } from './types'

/** '(UR)' -> 'UR'; '' -> the rarity name; neither -> '-'. */
export function yugiohRarityKey(printing: Pick<YgoCardSet, 'set_rarity' | 'set_rarity_code'>): string {
  const code = (printing.set_rarity_code ?? '').replace(/[()]/g, '').trim()
  if (code !== '') return code
  const name = (printing.set_rarity ?? '').trim()
  return name === '' ? '-' : name
}

/** Raw list -> the printings file. Pure. Only cards the catalog holds (`catalog.cards` ids) are kept. */
export function buildYugiohPrintings(
  rawCards: readonly YgoCard[],
  rawSets: readonly YgoSet[],
  catalog: Pick<GameCatalogFile, 'cards'>,
  fetchedAt = new Date().toISOString(),
): { file: PrintingsFile; unmatched: number } {
  const order = new Map(catalog.cards.map((card, index) => [card.id, index]))
  const index = yugiohSetIndex(rawSets)
  const sets: Record<string, PrintingSet> = {}
  const printings: CatalogPrinting[] = []
  const used = new Set<string>()
  let unmatched = 0

  for (const card of rawCards) {
    const cardId = String(card.id)
    if (!order.has(cardId)) {
      unmatched += card.card_sets?.length ?? 0
      continue
    }
    for (const raw of card.card_sets ?? []) {
      const printCode = raw.set_code.trim()
      if (printCode === '') continue
      const set = yugiohSetPrefix(printCode)
      if (!sets[set]) {
        const known = index.byCode.get(set)
        const releasedAt = known?.releaseDate ?? index.dateByName.get(raw.set_name)
        sets[set] = { name: known?.name ?? raw.set_name, ...(releasedAt ? { releasedAt } : {}) }
      }
      const baseId = `${cardId}:${printCode}:${yugiohRarityKey(raw)}`
      let id = baseId
      for (let n = 2; used.has(id); n += 1) id = `${baseId}~${n}`
      used.add(id)
      const releasedAt = index.dateByName.get(raw.set_name)
      const rarity = raw.set_rarity?.trim()
      printings.push({
        id,
        cardId,
        set,
        ...(raw.set_name !== sets[set]!.name ? { setName: raw.set_name } : {}),
        number: yugiohCollectorNumber(printCode),
        art: cardId,
        ...(releasedAt && releasedAt !== sets[set]!.releasedAt ? { releasedAt } : {}),
        printCode,
        ...(rarity ? { rarity } : {}),
      })
    }
  }

  const dateOf = (printing: CatalogPrinting) => printing.releasedAt ?? sets[printing.set]?.releasedAt ?? '9999'
  printings.sort(
    (a, b) =>
      order.get(a.cardId)! - order.get(b.cardId)! ||
      dateOf(a).localeCompare(dateOf(b)) ||
      (a.printCode ?? '').localeCompare(b.printCode ?? '') ||
      a.id.localeCompare(b.id),
  )
  return {
    file: {
      gameId: 'yugioh',
      version: PRINTINGS_FILE_VERSION,
      fetchedAt,
      source: { ...YUGIOH_SOURCE },
      sets,
      printings,
    },
    unmatched,
  }
}

export async function fetchYugiohPrintings(base: GameCatalogFile, options: SourceOptions = {}): Promise<PrintingsFile> {
  const { cards, sets } = await downloadYugiohRaw(options)
  const { file, unmatched } = buildYugiohPrintings(cards, sets, base)
  step(`${file.printings.length} printings of ${base.cards.length} cards`)
  if (unmatched > 0) step(`skipped ${unmatched} printing(s) of cards the catalog does not hold (skill cards, tokens)`)
  return file
}
