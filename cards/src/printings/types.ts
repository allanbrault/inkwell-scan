/**
 * Every paper PRINTING of each catalog card, for the games whose catalog row
 * stands for several (MTG: one oracle card over every set that printed it;
 * Flesh and Blood: one card over sets, editions and foilings; Yu-Gi-Oh!: one
 * card over every set code and rarity it was printed at; Pokémon: one card
 * over its reverse holo, Poké Ball / Master Ball patterns, stamps and
 * editions, which all share the card's one artwork).
 *
 * The catalog (`cards.json`) has one row per card and the recognizer one row
 * per ARTWORK (`unique_artwork` for MTG, set + number + art variations for
 * FaB), so a reprint that reuses an artwork — Blood Moon in 8th and 9th
 * Edition, a Rainbow Foil of a FaB card — exists in neither. This file is
 * where it lives, so the app can offer "which printing do you own" after a
 * scan:
 *
 *   data/<game>/output/printings.json   COMMITTED, rebuilt by `catalogs fetch`
 *                                       (or `catalogs printings <game>`)
 *
 * Each printing carries an artwork key (`art`). The join to the recognizer is
 * done by the reader (./join.ts), not here: a recognizer print id is itself a
 * printing, so the printing whose id the bank holds names the artwork, and
 * every printing with the same card + art key shows that artwork. Yu-Gi-Oh!
 * is the other way round — its recognizer print ids are artwork ids, not
 * printings — so its `art` IS the recognizer print id, and the join takes it
 * as is. Doing it at
 * read time keeps the file correct against whichever bank is deployed, older
 * or newer than the file.
 */
import type { CatalogGameId } from '../types'

export const PRINTINGS_FILE_VERSION = 1 as const

/** Games with a printings source. Every other game is one printing per card already. */
export type PrintingsGameId = Extract<CatalogGameId, 'mtg' | 'fab' | 'yugioh' | 'pokemon'>

export const PRINTINGS_GAME_IDS: readonly PrintingsGameId[] = ['mtg', 'fab', 'yugioh', 'pokemon'] as const

export function isPrintingsGameId(value: string): value is PrintingsGameId {
  return (PRINTINGS_GAME_IDS as readonly string[]).includes(value)
}

export interface CatalogPrinting {
  /**
   * The source's own printing id: Scryfall card id (MTG), printing `unique_id`
   * (FaB), the card id or `<card id>~<variant>` (Pokémon). Yu-Gi-Oh! printings have no id upstream, so it is built:
   * `<passcode>:<set code>:<rarity code>` ('46986420:LOB-EN005:UR').
   */
  id: string
  /** The catalog card (cards.json id) this printing is a copy of. */
  cardId: string
  /** Set code as the game's sites write it ('8ed', 'MST', 'LOB'); its name is in the file's `sets`. */
  set: string
  /**
   * Yu-Gi-Oh!: the product the printing came in, only when it is not the
   * set's own name — several products share one printed set code ('Absolute
   * Powerforce: Special Edition' under ABPF).
   */
  setName?: string
  /** Collector number as printed ('178', '178★', '131'). */
  number?: string
  /**
   * Artwork key: two printings of one card with the same key show the same
   * picture. MTG: the Scryfall illustration id of every face, '+'-joined;
   * FaB: set + collector number + art variations; Yu-Gi-Oh!: the artwork id
   * itself (the recognizer print id), always the card's main art, because
   * YGOPRODeck does not say which artwork a printing of a multi-art card
   * uses. Absent when the source does not know (a handful of very old MTG rows).
   */
  art?: string
  /** ISO date, only when it differs from the set's own. */
  releasedAt?: string
  /** Printed language when not English (MTG printings that exist in one language only). */
  lang?: string
  /**
   * MTG 'nonfoil' | 'foil' | 'etched'; FaB 'standard' | 'rainbow' | 'cold' | 'gold';
   * Pokémon 'normal' | 'holo' | 'reverse holo' (FaB and Pokémon: one per printing).
   */
  finishes?: string[]
  /** 'borderless', 'showcase', 'extended art', 'full art', 'textless', 'gold border'...; Pokémon 'Poké Ball pattern', 'Staff stamp', 'Shadowless'. */
  treatments?: string[]
  /** MTG: 'Front // Back' for a multi-face card. */
  fullName?: string
  /** FaB: the printing code 'MST131'; Yu-Gi-Oh!: the full set code 'LOB-EN005'. */
  printCode?: string
  /** Yu-Gi-Oh!: the printing's rarity ('Ultra Rare', 'Quarter Century Secret Rare'); one per printing. */
  rarity?: string
  /** FaB: 'Alpha' | 'First' | 'Unlimited' | 'Unspecified'; Pokémon: 'First' | 'Unlimited'. */
  edition?: string
  /**
   * FaB: the printing's own scan (the dump's `image_url`, the large rendition):
   * a foiling or art variation has its own file name ('MST131-CF', '-MV',
   * '_BACK'...) that nothing else in the file can derive. MTG has none: a
   * Scryfall image URL is derived from the printing id.
   */
  image?: string
  /** Marketplace product ids, when the source carries them per printing (MTG). */
  tcgplayerId?: number
  cardmarketId?: number
}

export interface PrintingSet {
  name: string
  /** ISO date (YYYY-MM-DD) when known. */
  releasedAt?: string
}

/** `data/<game>/output/printings.json`. */
export interface PrintingsFile {
  gameId: PrintingsGameId
  version: typeof PRINTINGS_FILE_VERSION
  fetchedAt: string
  source: { name: string; url: string; license?: string; attribution?: string }
  /** Every set a printing names, by code. */
  sets: Record<string, PrintingSet>
  /** Grouped by card, oldest printing first within a card. */
  printings: CatalogPrinting[]
}

export const PRINTINGS_LANGUAGE_FILE_VERSION = 1 as const

/**
 * `data/<game>/output/printings.<lang>.json` (COMMITTED, MTG only today):
 * which printings exist in another language, and under which id. Scryfall
 * gives every localized printing its own UUID, and the image CDN path is that
 * UUID, so the French scan of a printing cannot be derived from the English
 * one: this file is the join. Written by `catalogs fetch mtg --lang ...` from
 * the same all_cards pass as the language sidecar.
 *
 * `prints` is keyed `<set>/<collector number>` (a localized printing shares
 * both with its English one) and holds only printings with a real scan
 * (Scryfall's placeholders are left out). The reader looks up the recognized
 * printing first, then any other printing of the same card with the same
 * artwork (the web app's card lookup does exactly that).
 */
export interface PrintingsLanguageFile {
  gameId: PrintingsGameId
  version: typeof PRINTINGS_LANGUAGE_FILE_VERSION
  language: string
  fetchedAt: string
  prints: Record<string, string>
}

/** The key a printing is looked up by in `PrintingsLanguageFile.prints`. */
export function printingLanguageKey(printing: { set: string; number?: string }): string | null {
  return printing.number ? `${printing.set}/${printing.number}` : null
}
