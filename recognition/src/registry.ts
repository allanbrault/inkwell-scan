/**
 * One entry per recognizable game. Adding a future game is this file plus a
 * `listPrints` implementation under ./prints — nothing else in the pipeline
 * knows a game's name.
 *
 * The knobs that actually differ per game are the politeness floor (Scryfall
 * publishes one; the rest do not, so we stay gentle) and where the art comes
 * from. Hash mode, hash size and the crop ratios are deliberately uniform:
 * every database has to keep the same eight-variant shape the browser and
 * mobile matchers already read, and the Lorcana values are the ones those
 * matchers were tuned against.
 */
import { HashMode } from '@inkwell/lorcana-toolkit/common/utils/imageHashing'
import { DEFAULT_CROPS } from './hash'
import { listCatalogPrints } from './prints/catalog'
import { listFabPrints } from './prints/fab'
import { listLorcanaPrints } from './prints/lorcana'
import { listMtgPrints } from './prints/mtg'
import { listYugiohPrints } from './prints/yugioh'
import { RECOGNITION_GAME_IDS, type RecognitionGame, type RecognitionGameId } from './types'

/**
 * Lorcana card geometry (DEFAULT_CROPS in ./hash), reused by every game. `top`
 * crops a portrait card to its art plus title band (250 of 367 units tall);
 * `left` crops a landscape location card to its left band (342 of 512). For
 * the other games these are simply two more views of the card — extra signal
 * for the matcher, and the price of keeping one database shape. They are the
 * ratios the committed Lorcana database was built with, so the parity test in
 * hash.test.ts pins them.
 */
const LORCANA_CROPS = DEFAULT_CROPS

/** Matches the Lorcana thumbnails the committed hash database was built from. */
const HASH_WIDTH = 440

export const RECOGNITION_GAMES: Record<RecognitionGameId, RecognitionGame> = {
  lorcana: {
    id: 'lorcana',
    label: 'Disney Lorcana',
    source: 'local thumbnails from `bun run lorcana images`, else the Lorcast API (`catalogs fetch lorcana`)',
    listPrints: listLorcanaPrints,
    // Toolkit prints carry a localPath and are never fetched. Lorcast prints
    // download from cards.lorcast.io, which publishes no rate limit.
    requestIntervalMs: 25,
    concurrency: 6,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  riftbound: {
    id: 'riftbound',
    label: 'Riftbound',
    source: "Riot's public card-gallery feed, via `bun run catalogs fetch riftbound`",
    listPrints: (options) => listCatalogPrints('riftbound', options),
    requestIntervalMs: 40,
    concurrency: 8,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  pokemon: {
    id: 'pokemon',
    label: 'Pokémon TCG',
    source: 'TCGdex assets CDN, via `bun run catalogs fetch pokemon`',
    listPrints: (options) => listCatalogPrints('pokemon', options),
    requestIntervalMs: 25,
    concurrency: 10,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  mtg: {
    id: 'mtg',
    label: 'Magic: The Gathering',
    source: "Scryfall `unique_artwork` bulk (not the catalog's `oracle_cards`)",
    listPrints: listMtgPrints,
    // Scryfall asks for 50-100ms between requests. Honor the slow end of it:
    // this is a 48k-image run against someone else's free CDN.
    requestIntervalMs: 100,
    concurrency: 6,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  onepiece: {
    id: 'onepiece',
    label: 'One Piece Card Game',
    // Never Bandai's own host: it sends Cross-Origin-Resource-Policy
    // same-site, so the catalog points at the community CDNs instead.
    source: 'Limitless TCG and optcgapi, via `bun run catalogs fetch onepiece`',
    listPrints: (options) => listCatalogPrints('onepiece', options),
    requestIntervalMs: 40,
    concurrency: 8,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  swu: {
    id: 'swu',
    label: 'Star Wars: Unlimited',
    source: "SWU-DB's card CDN, via `bun run catalogs fetch swu`",
    listPrints: (options) => listCatalogPrints('swu', options),
    requestIntervalMs: 40,
    concurrency: 8,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  fab: {
    id: 'fab',
    label: 'Flesh and Blood',
    source: "the-fab-cube's printings (not the catalog's one row per card)",
    listPrints: listFabPrints,
    // Legend Story Studios publish no rate limit, and this is a 10k-image run
    // against their S3 bucket, so stay gentle.
    requestIntervalMs: 60,
    concurrency: 6,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  cyberpunk: {
    id: 'cyberpunk',
    label: 'Cyberpunk TCG',
    source: 'the CardNexus feed, via `bun run catalogs fetch cyberpunk`',
    listPrints: (options) => listCatalogPrints('cyberpunk', options),
    // CardNexus's own image CDN; only 572 files, so no reason to hurry it.
    requestIntervalMs: 100,
    concurrency: 4,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
  yugioh: {
    id: 'yugioh',
    label: 'Yu-Gi-Oh!',
    // A local image mirror when there is one, else the catalog's image URLs
    // (YGOPRODeck's by default), each downloaded once (see prints/yugioh).
    source: "YGOPRODeck's art via `bun run catalogs fetch yugioh`, one print per artwork, each downloaded once",
    listPrints: listYugiohPrints,
    // YGOPRODeck blacklists an IP that pulls "a very high volume of images
    // per second" (its API limit is 20 requests a second): at most ~6 a
    // second here, a few at a time. Mirrored prints are never fetched.
    requestIntervalMs: 150,
    concurrency: 4,
    crops: LORCANA_CROPS,
    hashMode: HashMode.PHASH_ONLY,
    hashWidth: HASH_WIDTH,
    imageFormat: 'webp',
  },
}

export function resolveGames(target: string): RecognitionGameId[] {
  if (target === 'all') return [...RECOGNITION_GAME_IDS]
  if ((RECOGNITION_GAME_IDS as readonly string[]).includes(target)) return [target as RecognitionGameId]
  throw new Error(`Unknown game '${target}'. Use one of: ${RECOGNITION_GAME_IDS.join(', ')}, all`)
}

export function getGame(gameId: RecognitionGameId): RecognitionGame {
  return RECOGNITION_GAMES[gameId]
}
