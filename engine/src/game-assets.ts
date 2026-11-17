/**
 * Utility functions for generating game-specific asset paths
 */

import { LANGUAGE_DB_FORMAT_VERSION } from './card-language/profile-db';

/**
 * Configuration: Hash mode for card recognition
 * Currently using pHash (Perceptual Hash) for optimal artistic similarity detection
 *
 * Available modes:
 * - pHash only (current): DCT-based perceptual hashing, best for artistic similarity
 * - dHash only: Difference hash, faster but less accurate for artistic variations
 * - Dual mode: Both dHash + pHash combined, highest accuracy but slower
 *
 * Hash database: card_hashes_complete.json
 * Generated with: bun scripts/generate-card-hashes-v2.ts --mode phash_only
 */
const USE_DUAL_HASH = false;

/**
 * Get the base asset path for a specific game
 * @param gameId - The game identifier (e.g., 'lorcana', 'pokemon')
 * @returns Base path for game assets (e.g., '/lorcana', '/pokemon')
 */
export function getGameBasePath(gameId: string): string {
  return `/${gameId}`;
}

/**
 * Get the path to a game's packed card hash database.
 *
 * `.bin`, not `.json`: the generator writes both, and the JSON form is roughly
 * 4.9x larger — 76.8 MB for MTG, which no worker should download and parse.
 * See hash-db-binary.ts.
 *
 * @param gameId - The game identifier
 * @param useDualHash - Override to use dual-hash mode (optional, defaults to USE_DUAL_HASH config)
 * @returns Path to the card hash file (e.g., '/mtg/card_hashes_complete.bin')
 */
export function getCardHashPath(gameId: string, useDualHash?: boolean): string {
  const enableDualHash = useDualHash ?? USE_DUAL_HASH;
  const filename = enableDualHash ? 'card_hashes_dual.bin' : 'card_hashes_complete.bin';
  return `${getGameBasePath(gameId)}/${filename}`;
}

/**
 * Get the path to a game's packed card-language template database — what
 * `workers/cardLanguageWorker.ts` fetches at `initialize`. Built offline and
 * served by the host beside the hash database.
 * See card-language/profile-db.ts.
 *
 * The format version rides in the query string: the service worker caches
 * this file cache-first by full URL, so a runtime that reads a newer format
 * than the cached file must ask for a URL the cache has never seen.
 *
 * @returns e.g. '/lorcana/card_languages.bin?format=2'
 */
export function getCardLanguagePath(gameId: string): string {
  return `${getGameBasePath(gameId)}/card_languages.bin?format=${LANGUAGE_DB_FORMAT_VERSION}`;
}

/**
 * Which bank of a game to read. `trained` is the one built with a model
 * trained on that game, `zeroshot` one built with another game's model
 * (Lorcana's) for a game with no model of its own yet. Every web scanner
 * reads the trained bank when there is one and the zero-shot one otherwise
 * (recognizer-engine.ts findEmbeddingBank); the separate name keeps anything
 * from mistaking a zero-shot bank, uncalibrated, for a trained one.
 */
export type EmbeddingBankVariant = 'trained' | 'zeroshot';

/**
 * Get the path to a game's card-embedding bank, what
 * `workers/cardEmbeddingWorker.ts` (the learned recognizer) fetches at
 * `initialize`. Built offline and served like the hash database. See
 * embedding-bank.ts.
 *
 * The `.v2` names hold the bank as built (format version 2, which only
 * readers that know it can decode); the names without it are a version 1
 * copy kept for older shipped clients that predate it.
 *
 * @returns e.g. '/lorcana/card_embeddings.v2.bin', '/mtg/card_embeddings.zeroshot.v2.bin'
 */
export function getCardEmbeddingBankPath(gameId: string, variant: EmbeddingBankVariant = 'trained'): string {
  return `${getGameBasePath(gameId)}/${variant === 'zeroshot' ? 'card_embeddings.zeroshot.v2.bin' : 'card_embeddings.v2.bin'}`;
}

/**
 * The model directory a bank was built with, `/models/<this>/model.json`.
 * Derived from the bank's own metadata (run name + checkpoint hash), so a
 * rebuilt bank always asks for its own model, and a model directory, once
 * published, never changes content.
 */
export function embeddingModelName(model: { run?: unknown; sha256?: unknown } | undefined): string {
  if (typeof model?.run !== 'string' || typeof model.sha256 !== 'string') {
    throw new Error('embedding bank does not name its model (meta.model.run / sha256)');
  }
  return `recog-${model.run}-${model.sha256.slice(0, 8)}`;
}

/**
 * The list of a game's card backs, what `workers/cardEmbeddingWorker.ts`
 * fetches at `initialize` to tell a face-down card (or a back drawn by a
 * broadcast overlay or a digital client) from a card: a JSON array of image
 * paths relative to `/<game>/`, e.g. `["images/card-back.jpg",
 * "images/card-backs/digital.png"]`. A game can have several backs (the
 * physical one, renders of it, an old and a new design). See card-back.ts.
 *
 * @returns e.g. '/lorcana/card-backs.json'
 */
export function getCardBackListPath(gameId: string): string {
  return `${getGameBasePath(gameId)}/card-backs.json`;
}

/**
 * Where a game's back is looked for when it has no `card-backs.json`, in
 * order; the first one served is the game's only back. Raster formats only:
 * a worker decodes them with createImageBitmap, which does not take SVG.
 *
 * @returns e.g. ['/lorcana/images/card-back.jpg', '/lorcana/images/card-back.png', '/lorcana/images/card-back.webp']
 */
export function getDefaultCardBackPaths(gameId: string): string[] {
  return ['jpg', 'png', 'webp'].map((extension) => getGameAssetPath(gameId, `images/card-back.${extension}`));
}

/**
 * Get the base path for card images for a specific game
 * @param gameId - The game identifier
 * @returns Base path for card images (e.g., '/lorcana/images/cards')
 */
export function getCardImageBasePath(gameId: string): string {
  return `${getGameBasePath(gameId)}/images/cards`;
}

/**
 * Get the base path for set images for a specific game
 * @param gameId - The game identifier
 * @returns Base path for set images (e.g., '/lorcana/images/sets')
 */
export function getSetImageBasePath(gameId: string): string {
  return `${getGameBasePath(gameId)}/images/sets`;
}

/**
 * Get a game-specific asset path
 * @param gameId - The game identifier
 * @param assetPath - Relative asset path (e.g., 'images/colors/amber.svg')
 * @returns Full game-specific asset path (e.g., '/lorcana/images/colors/amber.svg')
 */
export function getGameAssetPath(gameId: string, assetPath: string): string {
  // Remove leading slash from assetPath if present
  const cleanAssetPath = assetPath.startsWith('/') ? assetPath.slice(1) : assetPath;
  return `${getGameBasePath(gameId)}/${cleanAssetPath}`;
}

/**
 * Check if a path is a game-specific card image path
 * @param path - The path to check
 * @returns True if the path matches the pattern /{gameId}/images/cards/
 */
export function isGameCardImagePath(path: string): boolean {
  // Pattern: /{gameId}/images/cards/ where gameId can be any word characters
  return /^\/\w+\/images\/cards\//.test(path);
}

/**
 * Extract game ID from a game-specific asset path
 * @param path - The asset path (e.g., '/lorcana/images/cards/en/full/1-1.jpg')
 * @returns Game ID if found, null otherwise
 */
export function extractGameIdFromPath(path: string): string | null {
  const match = path.match(/^\/(\w+)\//);
  return match ? match[1] : null;
}