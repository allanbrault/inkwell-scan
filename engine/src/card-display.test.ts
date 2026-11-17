/**
 * Scan presentation helpers (pure): translation fallbacks, price lookup,
 * variant ordering and scanned-value totals.
 */
import { describe, expect, test } from 'bun:test'
import {
  fallbackVariantLabel,
  formatPrice,
  getCardDisplayName,
  getTranslation,
  getVariantPrice,
  scannedValue,
  sortVariants,
} from './card-display'

const card = {
  id: '1-1',
  translations: {
    en: { name: 'Elsa', title: 'Snow Queen', rules_text: '', flavor_text: '', image_url: '', image_small_url: '' },
    fr: { name: 'Elsa', title: 'Reine des Neiges', rules_text: '', flavor_text: '', image_url: '', image_small_url: '' },
  },
  cardmarket_prices: {
    regular: { url: '', price: 1.5, updatedAt: '', cardmarketIdProduct: 1 },
    silver: { url: '', price: 10, updatedAt: '', cardmarketIdProduct: 1 },
    tempest: { url: '', price: null, updatedAt: '', cardmarketIdProduct: 1 },
  },
}

describe('translations', () => {
  test('getTranslation prefers requested language, falls back to en, then any', () => {
    expect(getTranslation(card, 'fr')?.title).toBe('Reine des Neiges')
    expect(getTranslation(card, 'de')?.title).toBe('Snow Queen')
    const frOnly = { translations: { fr: card.translations.fr } }
    expect(getTranslation(frOnly, 'de')?.name).toBe('Elsa')
  })

  test('getCardDisplayName renders Name - Title, id when untranslated', () => {
    expect(getCardDisplayName(card, 'fr')).toBe('Elsa - Reine des Neiges')
    expect(getCardDisplayName({ id: 'X-9', translations: {} }, 'en')).toBe('X-9')
    const noTitle = {
      id: 'X-1',
      translations: { en: { ...card.translations.en, title: undefined } },
    }
    expect(getCardDisplayName(noTitle, 'en')).toBe('Elsa')
  })
})

describe('prices', () => {
  test('getVariantPrice returns exact variant price or null', () => {
    expect(getVariantPrice(card, 'regular')).toBe(1.5)
    expect(getVariantPrice(card, 'silver')).toBe(10)
    expect(getVariantPrice(card, 'tempest')).toBeNull() // null price
    expect(getVariantPrice(card, 'lava')).toBeNull() // absent
    expect(getVariantPrice({ cardmarket_prices: undefined }, 'regular')).toBeNull()
  })

  test('formatPrice uses spaced euro format with N/A fallback', () => {
    expect(formatPrice(2.5)).toBe('2.50 €')
    expect(formatPrice(null)).toBe('N/A')
    expect(formatPrice(Infinity)).toBe('N/A')
  })

  test('scannedValue sums count * price, skipping unpriced variants', () => {
    expect(scannedValue({ regular: 2, silver: 1, tempest: 4 }, card)).toBe(13)
    expect(scannedValue({ regular: 2 }, undefined)).toBe(0)
  })
})

describe('variant labels + ordering', () => {
  test('sortVariants matches the legacy picker order', () => {
    expect(sortVariants(['tempest', 'regular', 'lava', 'silver'])).toEqual([
      'regular',
      'silver',
      'lava',
      'tempest',
    ])
  })

  test('fallbackVariantLabel capitalizes and de-underscores', () => {
    expect(fallbackVariantLabel('rainbow_pillars')).toBe('Rainbow pillars')
    expect(fallbackVariantLabel('silver')).toBe('Silver')
  })
})
