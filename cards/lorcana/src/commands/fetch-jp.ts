/**
 * Fetch Japanese Cards
 *
 * Fetches Japanese Lorcana card data from the Takara Tomy API,
 * matches cards against the local cards_all.json by set+collector_number,
 * and saves a normalized catalog_ja.json to data/raw/.
 *
 * The matching pass is `matchJapaneseCards` (pure, testable).
 */

import fs from 'fs/promises';
import path from 'path';
import { type LorcanaSettings } from '../config/settings';
import { logger } from '../utils/logger';
import { checkMatchRegression, readPreviousMatchCount } from '../utils/catalogGuard';

// ============================================================================
// Takara Tomy API
// ============================================================================

const BASE_URL = 'https://www.takaratomy.co.jp';
const TOKEN_URL = `${BASE_URL}/products/disneylorcana/api1.0/card-search/token.json`;
const SEARCH_URL = `${BASE_URL}/products/disneylorcana/api1.0/card-search/result`;
// The API silently clamps posts_per_page to 100 (it used to honour 200), so
// request its real maximum rather than a value it will quietly ignore.
const POSTS_PER_PAGE = 100;
/** Hard ceiling on pages, so a bad `count` can never spin forever. */
const MAX_PAGES = 200;
/** Attempts per page before giving up (each retry refreshes the CSRF token). */
const MAX_PAGE_ATTEMPTS = 4;

let cookies: Record<string, string> = {};

export function parseCookies(setCookieHeaders: string[]) {
  for (const header of setCookieHeaders) {
    const [nameValue] = header.split(';');
    const [name, value] = nameValue.split('=');
    cookies[name.trim()] = value.trim();
  }
}

export function getCookieHeader(): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/** Test helper: clear module-level cookie state. */
export function resetCookies(): void {
  cookies = {};
}

export async function getToken(): Promise<string> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: getCookieHeader(),
    },
  });

  const setCookies = response.headers.getSetCookie?.() ?? [];
  parseCookies(setCookies);

  if (!response.ok) {
    throw new Error(`Token request failed: HTTP ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  let data: { csrf?: unknown };
  try {
    data = JSON.parse(text) as { csrf?: unknown };
  } catch {
    throw new Error(`Token response was not JSON: ${text.substring(0, 200)}`);
  }

  if (typeof data.csrf !== 'string' || data.csrf.length === 0) {
    throw new Error(`Token response had no csrf field: ${text.substring(0, 200)}`);
  }

  return data.csrf;
}

async function searchCards(
  token: string,
  page: number
): Promise<{ count: number; page: number; cards: any[] }> {
  const params = new URLSearchParams();
  params.append('freeword', '');
  params.append('freeword_field[]', 'カード名');
  params.append('freeword_field[]', 'バージョン名');
  params.append('ink_type', 'すべて');
  params.append('ink_color[]', 'すべて');
  params.append('card_type[]', 'すべて');
  params.append('classification[]', 'すべて');
  params.append('rarity[]', 'すべて');
  params.append('ability[]', 'すべて');
  params.append('sets[]', 'すべて');
  params.append('inkwell[]', 'すべて');
  params.append('search_sort', 'カードナンバー（昇順）');
  params.append('posts_per_page', String(POSTS_PER_PAGE));
  params.append('page', String(page));

  const response = await fetch(SEARCH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-CSRF-Token': token,
      Cookie: getCookieHeader(),
    },
    body: params.toString(),
  });

  const setCookies = response.headers.getSetCookie?.() ?? [];
  parseCookies(setCookies);

  const text = await response.text();

  // Out-of-range pages answer 404 with a non-JSON body (`{'page': 'error400'}`),
  // and an expired CSRF token answers 403 with a *valid* JSON body that has no
  // `cards` array. Both used to slip through as "success" and then blow up on
  // `result.cards.length`, so check the status and the shape explicitly.
  if (!response.ok) {
    throw new Error(
      `Search page ${page} failed: HTTP ${response.status} ${response.statusText} — ${text.substring(0, 200)}`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    logger.error(`Failed to parse response for page ${page}`);
    logger.error(`First 500 chars: ${text.substring(0, 500)}`);
    throw e;
  }

  const result = parsed as { count?: unknown; page?: unknown; cards?: unknown };
  if (!Array.isArray(result.cards)) {
    throw new Error(
      `Search page ${page} returned no cards array: ${text.substring(0, 200)}`
    );
  }
  if (typeof result.count !== 'number') {
    throw new Error(
      `Search page ${page} returned no numeric count: ${text.substring(0, 200)}`
    );
  }

  return { count: result.count, page, cards: result.cards };
}

// ============================================================================
// Japanese set name → our set number mapping
// ============================================================================

export const JP_SET_TO_SET_NUMBER: Record<string, number> = {
  'ＴＨＥ　ＦＩＲＳＴ　ＣＨＡＰＴＥＲ　物語のはじまり': 1,
  'ＲＩＳＥ ＯＦ ＴＨＥ ＦＬＯＯＤＢＯＲＮ　フラッドボーンの渾沌': 2,
  'ＩＮＴＯ ＴＨＥ ＩＮＫＬＡＮＤＳ　インクランド探訪': 3,
  'ＵＲＳＵＬＡ’Ｓ　ＲＥＴＵＲＮ　逆襲のアースラ': 4,
  'ＳＨＩＭＭＥＲＩＮＧ ＳＫＩＥＳ　星々の輝き': 5,
  'ＡＺＵＲＩＴＥ ＳＥＡ　大いなるアズライト': 6,
  'ＡＲＣＨＡＺＩＡＳ ＩＳＬＡＮＤ　アーケイジアと魔法の島': 7,
  'ＲＥＩＧＮ ＯＦ ＪＡＦＡＲ　ジャファーの王権': 8,
  'FABLED 物語のおもいで 特別プロモーションパックvol.1': 9,
  'FABLED 物語のおもいで 特別プロモーションパックvol.2': 9,
};

// ============================================================================
// Normalized output types
// ============================================================================

export interface ExternalCatalogCard {
  card_id: string;
  name: string;
  title: string;
  rules_text: string;
  flavor_text: string;
  image_url: string;
  image_small_url: string;
}

export interface ExternalCatalog {
  source: string;
  fetched_at: string;
  total_fetched: number;
  total_matched: number;
  cards: ExternalCatalogCard[];
}

// ============================================================================
// Matching (pure)
// ============================================================================

export interface JpMatchResult {
  matchedCards: ExternalCatalogCard[];
  unmatchedCount: number;
  unmatchedSets: Set<string>;
  matchedBySet: Map<number, number>;
}

// Takara Tomy records whose fields belong to two different cards. Skipped
// until Takara fixes them — mapping either way puts the wrong text or art on
// one of the cards.
// - 2515 (2026-10-07): text/name = Hen Wen's Visions (10-161), card_file and
//   image = Chief Tui - Weaving a Tale (11-161). Both are in Curator's Library 3.
export const CORRUPT_JP_RECORD_IDS = new Set<number>([2515]);

export function matchJapaneseCards(
  allCards: any[],
  ourCardIds: Set<string>,
  verbose: boolean
): JpMatchResult {
  const matchedCards: ExternalCatalogCard[] = [];
  const matchedIds = new Set<string>();
  let unmatchedCount = 0;
  const unmatchedSets = new Set<string>();
  const matchedBySet = new Map<number, number>();

  for (const jaCard of allCards) {
    if (CORRUPT_JP_RECORD_IDS.has(jaCard.id)) {
      logger.warn(`  Skipping corrupt Takara record ${jaCard.id} (${jaCard.card_file} / ${jaCard.card_name})`);
      unmatchedCount++;
      continue;
    }

    // Prefer the DLCS{N} prefix in card_file (e.g. "032_DLCS3_...") — it's the
    // authoritative set assignment per card and correctly splits starter-deck
    // boxes that contain cards from multiple sets. Fall back to the set-name
    // map for any cards without a DLCS prefix (e.g. DLCP promos).
    const dlcsMatch = jaCard.card_file?.match(/_DLCS(\d+)_/);
    const setNumber = dlcsMatch
      ? parseInt(dlcsMatch[1], 10)
      : JP_SET_TO_SET_NUMBER[jaCard.sets];
    if (setNumber === undefined) {
      unmatchedSets.add(jaCard.sets);
      unmatchedCount++;
      continue;
    }

    // Extract card number from card_file prefix (e.g. "032_DLCS3_..." → "32", "004a_DLCS3_..." → "4a")
    // The card_file prefix matches the EN card number, while collector_number can differ
    // (e.g. Set 3 variant cards like Dalmatian Puppies 4a-4e shift JP collector numbers)
    const cardFileMatch = jaCard.card_file?.match(/^0*(\d+[a-zA-Z]?)_/);
    if (!cardFileMatch) {
      if (verbose) {
        logger.warn(`  Skipping card with no parseable card_file: collector_number=${jaCard.collector_number}, name=${jaCard.card_name}`);
      }
      unmatchedCount++;
      continue;
    }
    const cardNumber = cardFileMatch[1];
    const cardId = `${setNumber}-${cardNumber}`;

    if (!ourCardIds.has(cardId)) {
      unmatchedCount++;
      continue;
    }

    // Skip duplicates (e.g. same card in vol.1 and vol.2 of Fabled)
    if (matchedIds.has(cardId)) continue;
    matchedIds.add(cardId);

    matchedBySet.set(setNumber, (matchedBySet.get(setNumber) || 0) + 1);

    // Build image URL from card_file field
    const imageUrl = jaCard.card_file
      ? `${BASE_URL}/products/disneylorcana/cardlist/img/card/${jaCard.card_file}.png`
      : '';

    matchedCards.push({
      card_id: cardId,
      name: jaCard.card_name || '',
      title: jaCard.version || '',
      rules_text: jaCard.rules_text || '',
      flavor_text: jaCard.flavor_text || '',
      image_url: imageUrl,
      image_small_url: '', // Takara Tomy doesn't provide small images
    });
  }

  return { matchedCards, unmatchedCount, unmatchedSets, matchedBySet };
}

// ============================================================================
// Main export
// ============================================================================

export async function fetchJapaneseCards(settings: LorcanaSettings, verbose: boolean): Promise<void> {
  logger.info('');
  logger.info('=== Fetching Japanese cards from Takara Tomy API ===');

  // Load our card database to validate matches
  const cardsAllPath = path.join(settings.paths.outputDir, 'cards_all.json');
  let ourCardIds: Set<string>;
  try {
    const cardsData = await fs.readFile(cardsAllPath, 'utf-8');
    const cards = JSON.parse(cardsData) as Array<{ id: string }>;
    ourCardIds = new Set(cards.map(c => c.id));
    logger.info(`Loaded ${ourCardIds.size} card IDs from cards_all.json for matching`);
  } catch {
    logger.warn('Could not load cards_all.json — run "bun lorcana build" first. Skipping JP fetch.');
    return;
  }

  // Fetch CSRF token
  logger.info('Fetching CSRF token...');
  let token = await getToken();
  if (verbose) {
    logger.info(`Got token: ${token.substring(0, 10)}...`);
  }

  // Paginate through all cards
  const allCards: any[] = [];
  let page = 1;
  let totalCount = 0;

  logger.info('Fetching all Japanese cards...');

  while (page <= MAX_PAGES) {
    let result: { count: number; page: number; cards: any[] } | undefined;
    let lastError: unknown;

    // Retry the page a bounded number of times, refreshing the CSRF token
    // between attempts. Previously this retried forever with no delay, so a
    // persistent 403/404 turned into a silent hot loop against the API.
    for (let attempt = 1; attempt <= MAX_PAGE_ATTEMPTS; attempt++) {
      try {
        result = await searchCards(token, page);
        break;
      } catch (e) {
        lastError = e;
        if (attempt === MAX_PAGE_ATTEMPTS) break;
        const backoffMs = 500 * 2 ** (attempt - 1);
        logger.warn(
          `  Page ${page} attempt ${attempt}/${MAX_PAGE_ATTEMPTS} failed (${e instanceof Error ? e.message : String(e)}); ` +
            `refreshing token and retrying in ${backoffMs}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        token = await getToken();
      }
    }

    if (!result) {
      throw new Error(
        `Japanese card fetch aborted: page ${page} failed after ${MAX_PAGE_ATTEMPTS} attempts — ` +
          `${lastError instanceof Error ? lastError.message : String(lastError)}`
      );
    }

    totalCount = result.count;

    if (result.cards.length === 0) break;

    allCards.push(...result.cards);
    // Not verbose-gated: the API serves 100 cards per page, so a full run is
    // ~25 requests and a silent pipeline looks hung.
    logger.info(`  Page ${page}: ${result.cards.length} cards (total: ${allCards.length}/${totalCount})`);

    if (allCards.length >= totalCount) break;
    page++;

    // Polite delay
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  logger.info(`Total Japanese cards fetched: ${allCards.length}`);

  if (allCards.length === 0) {
    throw new Error('Japanese card fetch returned no cards — refusing to overwrite catalog_ja.json');
  }
  if (totalCount > 0 && allCards.length < totalCount) {
    throw new Error(
      `Japanese card fetch is incomplete: got ${allCards.length} of ${totalCount} cards — ` +
        'refusing to overwrite catalog_ja.json'
    );
  }

  // Save raw API response (all pages combined, unprocessed)
  const rawOutputPath = path.join(settings.paths.rawDataDir, 'catalog_ja_raw.json');
  await fs.writeFile(rawOutputPath, JSON.stringify({
    source: 'takara_tomy',
    fetched_at: new Date().toISOString(),
    total_cards: allCards.length,
    cards: allCards,
  }, null, 2));
  logger.info(`Saved raw API response to ${rawOutputPath}`);

  // Match to our card IDs
  const { matchedCards, unmatchedCount, unmatchedSets, matchedBySet } =
    matchJapaneseCards(allCards, ourCardIds, verbose);

  // Log stats
  logger.info(`Matched: ${matchedCards.length} unique card IDs`);
  logger.info(`Unmatched: ${unmatchedCount}`);

  if (unmatchedSets.size > 0) {
    logger.warn('Unmapped JP set names (add to JP_SET_TO_SET_NUMBER if needed):');
    for (const setName of unmatchedSets) {
      logger.warn(`  - ${setName}`);
    }
  }

  logger.info('Matched by set:');
  for (const [setNum, count] of [...matchedBySet.entries()].sort((a, b) => a[0] - b[0])) {
    logger.info(`  Set ${setNum}: ${count} cards`);
  }

  // Sort by set and number
  matchedCards.sort((a, b) => {
    const [aSet, aNum] = a.card_id.split('-').map(Number);
    const [bSet, bNum] = b.card_id.split('-').map(Number);
    return aSet - bSet || aNum - bNum;
  });

  // Write output
  const output: ExternalCatalog = {
    source: 'takara_tomy',
    fetched_at: new Date().toISOString(),
    total_fetched: allCards.length,
    total_matched: matchedCards.length,
    cards: matchedCards,
  };

  const outputPath = path.join(settings.paths.rawDataDir, 'catalog_ja.json');

  const previousCount = await readPreviousMatchCount(outputPath);
  const regression = checkMatchRegression(previousCount, matchedCards.length, 'catalog_ja.json');
  if (regression) {
    throw new Error(`Japanese card fetch ${regression}`);
  }

  await fs.writeFile(outputPath, JSON.stringify(output, null, 2));
  logger.info(`Saved ${matchedCards.length} JP cards to ${outputPath}`);
}
