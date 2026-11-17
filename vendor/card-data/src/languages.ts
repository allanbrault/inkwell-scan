/**
 * The card-language vocabulary — ONE source of truth for every surface that
 * names a Lorcana language: the collection's per-language quantities, the scan
 * session store, the scanner's display/entry settings
 * (`@inkwell/scan-core/scan-settings` re-exports `CARD_LANGUAGES` as
 * `SCAN_LANGUAGES`), and the availability helper below.
 *
 * These are the languages the card pipeline builds translations for
 * (en/fr/de/it plus the external ja and zh catalogs).
 * A card whose translation row is missing for a language falls back to English
 * field by field, so widening this list can never produce a blank card — it
 * only produces a language whose rows all carry English art, which is exactly
 * what `cardLanguages` below detects.
 */
import type { CardApiResponse, CardTranslation } from './types'

export const CARD_LANGUAGES = ['en', 'fr', 'de', 'it', 'ja', 'zh'] as const
export type CardLanguage = (typeof CARD_LANGUAGES)[number]

/** The language an entry is filed under when nothing says otherwise. */
export const DEFAULT_CARD_LANGUAGE: CardLanguage = 'en'

export function isCardLanguage(value: unknown): value is CardLanguage {
  return typeof value === 'string' && (CARD_LANGUAGES as readonly string[]).includes(value)
}

// ---------------------------------------------------------------------------
// Availability: which languages this card was actually PRINTED in
// ---------------------------------------------------------------------------

/**
 * Raw (CDN-disabled) card-image path, as the DB stores it and
 * `getCardImageUrl` leaves it when the image CDN is disabled:
 *   '/lorcana/images/cards/en/full/1-1.jpg'
 * optionally prefixed by a configured origin.
 */
const RAW_IMAGE_PATH = /\/images\/cards\/([a-z]{2})\//i

/**
 * Rewritten CDN url — what `getCardImageUrl` produces by default, and what the
 * live DB already stores for most rows:
 *   'https://cdn.example.com/lorcana/en/full/1-1.jpg'
 * i.e. origin + '/{game}/{lang}/{kind}/{file}'. The two-letter capture is what
 * keeps this from matching the raw form's '/lorcana/images/...' segment.
 */
const CDN_IMAGE_URL = /^https?:\/\/[^/]+\/[^/]+\/([a-z]{2})\/[^/]+\/[^/]+$/i

/**
 * The language an image url is serving, or null when the url is empty or in a
 * shape we do not recognise. Null is deliberately NOT "English": an unknown
 * url must never make a language disappear from the picker.
 */
export function cardImageLanguage(url: string | null | undefined): string | null {
  if (!url) return null
  const raw = RAW_IMAGE_PATH.exec(url)
  if (raw) return raw[1].toLowerCase()
  const cdn = CDN_IMAGE_URL.exec(url)
  if (cdn) return cdn[1].toLowerCase()
  return null
}

/**
 * True when every url we could read off this translation points at the ENGLISH
 * asset — the signature of a language row that exists only as a text fallback
 * (Italian on a card that was never printed in Italian reuses '.../en/full/…').
 * A translation with no readable url at all is not "English-only": unknown
 * counts as available.
 */
function usesEnglishArtOnly(translation: CardTranslation | undefined): boolean {
  if (!translation) return false
  const languages = [translation.image_url, translation.image_small_url]
    .map(cardImageLanguage)
    .filter((language): language is string => language !== null)
  return languages.length > 0 && languages.every((language) => language === 'en')
}

/**
 * The languages a card is actually AVAILABLE in: `en` plus every translation
 * whose image is not the English asset.
 *
 * Used to ORDER languages in the UI (available first, the rest under "Other
 * languages"). It is deliberately not a gate: it never breaks an OCR tie and is
 * never enforced server-side, because a wrong answer here must not be able to
 * stop someone recording a card they are holding.
 */
export function cardLanguages(
  card: Pick<CardApiResponse, 'translations'> | null | undefined,
): CardLanguage[] {
  const translations = card?.translations ?? {}
  const available: CardLanguage[] = []
  for (const language of CARD_LANGUAGES) {
    if (language === DEFAULT_CARD_LANGUAGE) {
      available.push(language)
      continue
    }
    const translation = translations[language]
    if (!translation) continue
    if (usesEnglishArtOnly(translation)) continue
    available.push(language)
  }
  return available
}
