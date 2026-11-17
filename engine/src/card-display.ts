/**
 * Presentation helpers shared by the scan UI (tray, review list, pickers).
 */
import type { CardApiResponse, CardTranslation } from '@inkwell/card-data/types';
import type { ScanLanguage } from './scan-settings';

export function getTranslation(
  card: Pick<CardApiResponse, 'translations'>,
  language: ScanLanguage,
): CardTranslation | undefined {
  return card.translations[language] ?? card.translations.en ?? Object.values(card.translations)[0];
}

export function getCardDisplayName(
  card: Pick<CardApiResponse, 'translations' | 'id'>,
  language: ScanLanguage,
): string {
  const translation = getTranslation(card, language);
  if (!translation) return card.id;
  return translation.title ? `${translation.name} - ${translation.title}` : translation.name;
}

/** Cardmarket price for a variant; null when the card has no price data. */
export function getVariantPrice(
  card: Pick<CardApiResponse, 'cardmarket_prices'>,
  variant: string,
): number | null {
  const entry = card.cardmarket_prices?.[variant];
  return typeof entry?.price === 'number' ? entry.price : null;
}

export function formatPrice(price: number | null | undefined): string {
  if (typeof price !== 'number' || !Number.isFinite(price)) return 'N/A';
  return `${price.toFixed(2)} €`;
}

/**
 * Legacy variant ordering for pickers: regular first, silver second, the rest
 * alphabetical.
 */
export function sortVariants(variants: string[]): string[] {
  return [...variants].sort((a, b) => {
    if (a === 'regular') return -1;
    if (b === 'regular') return 1;
    if (a === 'silver') return -1;
    if (b === 'silver') return 1;
    return a.localeCompare(b);
  });
}

/** Fallback variant label when the variant-types reference has no entry. */
export function fallbackVariantLabel(variant: string): string {
  return variant.charAt(0).toUpperCase() + variant.slice(1).replace(/_/g, ' ');
}

/** Total EUR value across scanned variant counts (0 when nothing priced). */
export function scannedValue(
  variants: Record<string, number>,
  card: Pick<CardApiResponse, 'cardmarket_prices'> | undefined,
): number {
  if (!card) return 0;
  return Object.entries(variants).reduce((sum, [variant, count]) => {
    const price = getVariantPrice(card, variant);
    return price ? sum + price * count : sum;
  }, 0);
}
