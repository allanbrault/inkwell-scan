/**
 * Card recognition, for every game.
 *
 * Recognition needs one hash per distinct *artwork*, which is not the same
 * thing as one hash per catalog card. MTG prints the same card with different
 * art dozens of times; Pokémon and Riftbound number each printing separately;
 * Lorcana has one artwork per card id per language. So the pipeline works on
 * `PrintRef`s — a printId (what the matcher returns) plus the catalog cardId
 * it resolves back to — and every game supplies its own list.
 *
 * Two stages, both generic:
 *   1. `recognition images <game>` downloads one image per print (external
 *      drive by default — MTG alone is ~5 GB of source art).
 *   2. `recognition hashes <game>` hashes them into the SAME database shape
 *      the browser/mobile matchers already read, so nothing downstream changes.
 *
 * Adding a future game means one entry in registry.ts and one `listPrints`.
 */
import type { HashMode } from '@inkwell/lorcana-toolkit/common/utils/imageHashing'

/**
 * Every game that can be recognized: CatalogGameId plus lorcana, minus the
 * games with no cards to hash. `naruto` is deliberately absent — Bandai has
 * not published a card list, so there is no artwork to build a database from.
 *
 * This array is the single declaration: the union type is derived from it, and
 * registry.ts is checked against it exhaustively, so adding a game is this
 * line plus its registry entry and `listPrints` — nothing else, and the
 * compiler names anything you forgot.
 */
export const RECOGNITION_GAME_IDS = [
  'lorcana',
  'riftbound',
  'pokemon',
  'mtg',
  'onepiece',
  'swu',
  'fab',
  'yugioh',
  'cyberpunk',
] as const

export type RecognitionGameId = (typeof RECOGNITION_GAME_IDS)[number]

export function isRecognitionGameId(value: string): value is RecognitionGameId {
  return (RECOGNITION_GAME_IDS as readonly string[]).includes(value)
}

/**
 * One distinct artwork to hash.
 *
 * `printId` is the key in the hash database and what a match returns;
 * `cardId` is the catalog card it belongs to. They are equal for every game
 * except MTG, where many printIds (Scryfall print uuids) share one cardId
 * (the oracle card the overlay catalog holds), Flesh and Blood (printing
 * ids) and Yu-Gi-Oh! (an alternate artwork's id).
 */
export interface PrintRef {
  printId: string
  cardId: string
  /** Absolute URL to download. Omitted when `localPath` is set. */
  imageUrl?: string
  /**
   * Absolute path to an image already on disk — Lorcana's art is downloaded by
   * its own pipeline, so its prints skip the download stage entirely.
   */
  localPath?: string
  /** Set code, kept for progress output and per-set filtering (`--set`). */
  setCode?: string
  /** Card name, only for human-readable logs and `recognition inspect`. */
  name?: string
}

/** `data/<game>/recognition/prints.json` — the download and hash stages' input. */
export interface PrintIndex {
  gameId: RecognitionGameId
  version: 1
  builtAt: string
  /** How the list was derived, for provenance in logs. */
  source: string
  prints: PrintRef[]
}

export const PRINT_INDEX_VERSION = 1 as const

/**
 * The eight hash variants per card, byte-identical to what
 * `lorcana generate-card-hashes` has always emitted. The browser matcher
 * (@inkwell/scan-core) and the mobile scanner both read this shape — do not
 * change it without changing them in lockstep.
 */
export interface CardHash {
  hash: string
  hash_flipped: string
  hash_zoom2: string
  hash_zoom2_flipped: string
  hash_zoom4: string
  hash_zoom4_flipped: string
  top_hash: string
  left_hash: string
}

export interface HashDatabase {
  cards: Record<string, CardHash>
  full_hashes: Record<string, string[]>
  top_hashes: Record<string, string[]>
  left_hashes: Record<string, string[]>
  hashMode: 'dhash_only' | 'phash_only' | 'dual' | 'ahash_only'
  hashSize: number
  hashBitLength: number
  generatedAt: string
  version: string
  /**
   * Recognition additions, absent from the legacy Lorcana file. Readers must
   * treat both as optional: `prints` maps a matched printId back to its
   * catalog cardId (identity for every game but MTG), and `gameId` names the
   * game the database covers.
   */
  gameId?: RecognitionGameId
  prints?: Record<string, string>
}

/**
 * Where a game's artwork comes from and how to hash it. One per game in
 * registry.ts; a new game is a new entry and nothing else.
 */
export interface RecognitionGame {
  id: RecognitionGameId
  label: string
  /** Human-readable provenance, echoed into the print index. */
  source: string
  /** Build the list of distinct artworks. Reads catalogs/bulk files, not the network where avoidable. */
  listPrints: (options: ListPrintsOptions) => Promise<PrintRef[]>
  /**
   * Politeness floor between requests to this CDN, in ms. Scryfall explicitly
   * asks for 50-100ms; the others have no published limit, so we stay gentle.
   */
  requestIntervalMs: number
  /** Parallel in-flight downloads. */
  concurrency: number
  /**
   * Partial-crop ratios for the `top_hash` / `left_hash` variants. Lorcana's
   * values come from its card geometry (portrait cards cropped to the art +
   * title band, landscape location cards cropped to the left band); other
   * games reuse them so the eight-variant shape stays uniform.
   */
  crops: { top: number; left: number }
  hashMode: HashMode
  /**
   * Width the downloaded image is re-encoded to before hashing. Everything is
   * normalized to 512x512 inside the hasher, so this only bounds the detail
   * that survives; 440 matches the Lorcana thumbnails the DB was tuned on.
   */
  hashWidth: number
  /** Extension the downloader writes. Images are re-encoded, so this is ours to pick. */
  imageFormat: 'webp'
}

export interface ListPrintsOptions {
  /** Re-download the upstream list even when a fresh raw copy is cached. */
  force?: boolean
  /** Restrict to these set codes (case-insensitive), for a cheap partial run. */
  sets?: string[]
  /** Hard cap on the number of prints, for smoke runs. */
  limit?: number
  /**
   * An alternate upstream for the print list. Lorcana only today: 'lorcast'
   * builds it from the Lorcast catalog (`catalogs fetch lorcana`) even when
   * the toolkit's catalog is present; without it, Lorcast is the fallback.
   */
  source?: string
}
