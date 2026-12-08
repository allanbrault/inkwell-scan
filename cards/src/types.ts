/**
 * Normalized card catalogs for the games whose card data we do NOT host
 * ourselves: the `catalogs` CLI fetches each game's public source once,
 * normalizes it to this shape, and writes `data/<game>/output/cards.json`.
 * Card images are never downloaded — every card carries absolute image URLs
 * on the source's public CDN, and the overlays hotlink them. Yu-Gi-Oh! is the
 * one exception: its source forbids hotlinking, so its images must be
 * downloaded once and served from a copy (see ./sources/yugioh.ts).
 *
 * Lorcana is NOT one of these catalogs: its own pipeline (the `lorcana` CLI)
 * owns its catalog. The web app adapts Lorcana rows into the
 * same OverlayCard shape at the edge so the overlays stay game-agnostic.
 */

/**
 * Games whose catalog is a fetched JSON file.
 *
 * `naruto` is here before it is fetchable: Bandai has announced the game but
 * published no card list, so its source module reports the upstream as
 * pending and `catalogs fetch all` skips it. Keeping it in the union means
 * the registry, the recognition pipeline and the type checker all already
 * know about it, and turning it on is a parser rather than a refactor.
 */
export type CatalogGameId =
  | 'riftbound'
  | 'pokemon'
  | 'mtg'
  | 'onepiece'
  | 'swu'
  | 'fab'
  | 'yugioh'
  | 'cyberpunk'
  | 'naruto'
  | 'playingcards'

export const CATALOG_GAME_IDS: readonly CatalogGameId[] = [
  'riftbound',
  'pokemon',
  'mtg',
  'onepiece',
  'swu',
  'fab',
  'yugioh',
  'cyberpunk',
  'naruto',
  // Generated, not fetched: the standard 52-card deck (./sources/playingcards.ts).
  'playingcards',
] as const

export function isCatalogGameId(value: string): value is CatalogGameId {
  return (CATALOG_GAME_IDS as readonly string[]).includes(value)
}

export interface CatalogSet {
  /** Set code as printed / used by the source (e.g. 'OGN', 'sv1', 'm21'). */
  code: string
  name: string
  /** ISO date (YYYY-MM-DD) when known. */
  releaseDate?: string
  cardCount?: number
  /**
   * Other codes players write for this set, when the source knows them
   * (Pokémon: the PTCG Live abbreviation, 'EVS' for tcgdex's 'swsh7'). Useful
   * for matching the set code in a pasted decklist; not every set has one.
   */
  aliases?: string[]
  /** Absolute URL of a set symbol/icon when the source hosts one. */
  iconUrl?: string
  /**
   * The era or block the set belongs to, when the source groups its sets
   * (Pokémon: TCGdex's series, 'Scarlet & Violet'). The app catalog's
   * Series filter reads it.
   */
  series?: string
  /**
   * The ONE language this set's cards are printed in, when it is not the
   * game's base language: Pokémon's Japanese sets are `'ja'` (cards of their
   * own, sources/pokemon-japan.ts). Such a card is printed in that language
   * and no other, and no sidecar ever applies to it.
   */
  language?: string
}

/**
 * One card as the overlays and the room manager see it, for every game.
 * Keep this flat and small: the files hold tens of thousands of cards and
 * are loaded in memory by the web server.
 */
export interface OverlayCard {
  /** Stable id, unique within the game (Scryfall uuid, 'sv1-25', 'OGN-123'...). */
  id: string
  name: string
  /** Secondary name line when the game has one (Lorcana title; MTG back face...). */
  subtitle?: string
  setCode: string
  setName: string
  /** Collector number as printed (string: '25', '146a', 'TG12'). */
  number: string
  rarity?: string
  /** Primary type label: 'Unit', 'Spell', 'Creature', 'Pokémon', 'Trainer', 'Energy'... */
  type: string
  subtypes?: string[]
  /** Energy / mana / ink cost when the card has one. */
  cost?: number | null
  /**
   * Identity ids of the game (Riftbound domains, Pokémon energy types, MTG
   * colors as 'W' | 'U' | 'B' | 'R' | 'G'). Empty for colorless/neutral.
   */
  colors: string[]
  text?: string
  artist?: string
  /** Absolute URLs on the source CDN (ours for Yu-Gi-Oh!, ./mirror/cdn.ts). `imageSmall` may equal `imageLarge`. */
  imageSmall: string
  imageLarge: string
  /** Per-game extras kept for filtering/display (hp, power, might, supertype, legalities...). */
  extra?: Record<string, string | number | boolean | string[] | null>
}

export interface CatalogSource {
  name: string
  url: string
  license?: string
  /** Attribution line the UI shows next to the game's cards. */
  attribution?: string
}

export interface GameCatalogFile {
  gameId: CatalogGameId
  version: 1
  /** ISO timestamp of the fetch. */
  fetchedAt: string
  source: CatalogSource
  sets: CatalogSet[]
  cards: OverlayCard[]
}

export const GAME_CATALOG_FILE_VERSION = 1 as const

// ---------------------------------------------------------------------------
// Localized catalogs
// ---------------------------------------------------------------------------

/**
 * The fields of a card that change with the language, keyed by the base
 * catalog's card id in a language sidecar. Every field is optional: a source
 * that localizes the name but not the art omits the image URLs, and the
 * reader falls back to the base card field by field.
 */
export interface CatalogTranslation {
  name?: string
  subtitle?: string
  /** Absolute URLs on the source CDN, as in OverlayCard. */
  imageSmall?: string
  imageLarge?: string
}

/**
 * `data/<game>/output/cards.<lang>.json` — a thin overlay on cards.json
 * rather than a second full catalog, so the base file stays the one source
 * of a card's structure (set, type, colors, cost) and a sidecar only carries
 * what the language changes. Cards a language does not print are simply
 * absent and keep their base (English) values.
 */
export interface CatalogLanguageFile {
  gameId: CatalogGameId
  version: 1
  /** Language code as the game's registry spells it ('fr', 'zhs'...). */
  language: string
  /** ISO timestamp of the fetch. */
  fetchedAt: string
  source: CatalogSource
  /** Localized set names by the base catalog's set code, when the source has them. */
  sets?: Record<string, string>
  /** Base card id -> the fields this language overrides. */
  cards: Record<string, CatalogTranslation>
  /**
   * Per-PRINTING localized ids, for a game whose catalog card stands for many
   * printings (MTG): `<set>/<number>` -> the source's id of that printing in
   * this language. The CLI writes it to `printings.<lang>.json`
   * (src/printings/types.ts); it never goes into the sidecar itself.
   */
  printIds?: Record<string, string>
}

export const GAME_CATALOG_LANGUAGE_FILE_VERSION = 1 as const

/** Language codes a language sidecar may use, per game (never includes 'en'). */
export type CatalogLanguages = Readonly<Record<CatalogGameId, readonly string[]>>
