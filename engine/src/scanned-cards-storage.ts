/**
 * Scanned-cards storage layer.
 *
 * localStorage key 'inkwell_scanned_cards_v2': ScannedCard[]
 *   {id, cardId, language, name, variants:{[variant]:count},
 *    scanTimestamp, lastModified}
 *
 * A session record is per (card, LANGUAGE) — `id` is `${cardId}:${language}` —
 * because the whole point of scanning is to record what is physically in the
 * pile, and an English Elsa and a French Elsa are two different things to own.
 * Every mutator therefore takes `(cardId, language)`.
 *
 * Migration from the pre-language key 'inkwell_scanned_cards' runs AT MOST
 * once, on first read, and handles BOTH historic record formats:
 *   - {normalCount, foilCount}       (pre-variants; normal->regular, foil->silver)
 *   - {variants:{[variant]:count}}   (the shape that replaced it)
 * Everything migrated is filed under `en`, and records that collide on
 * (cardId, 'en') are COALESCED — counts summed, EARLIEST scanTimestamp kept —
 * because the old store keyed on cardId alone and a duplicate would otherwise
 * shadow real scans. The old key is LEFT IN PLACE (recoverable, and it is still
 * what an older cross-origin writer delivers).
 *
 * "At most once" is load-bearing: the v2 key is authoritative the moment it
 * EXISTS — even emptied to '[]'. If clearing the session removed the key, the
 * next read would find only v1 and re-run the migration, resurrecting every
 * record the user just dropped. Every writer therefore leaves the key in
 * place; nothing removes it.
 *
 * Behaviors preserved exactly:
 * - saveScannedCard merges by (cardId, language) (adds counts, keeps the
 *   EARLIEST scanTimestamp via Math.min).
 * - updateScannedCard removes the record when the total count hits 0 unless
 *   {keepZeroCount:true}.
 * - All mutating ops dispatch the 'scannedCardsChanged' CustomEvent EXCEPT
 *   removeScannedCard (legacy quirk kept; the review UI compensates with
 *   local state updates).
 * - QuotaExceededError is caught and warned.
 */
import type { CardApiResponse } from '@inkwell/card-data/types';
import {
  DEFAULT_CARD_LANGUAGE,
  isCardLanguage,
  type CardLanguage,
} from '@inkwell/card-data/languages';

/** Pre-language key. Read once for the migration, never written. */
export const SCANNED_CARDS_STORAGE_KEY_V1 = 'inkwell_scanned_cards';
/** Current key: one record per (card, language). */
export const SCANNED_CARDS_STORAGE_KEY = 'inkwell_scanned_cards_v2';
export const SCANNED_CARDS_CHANGED_EVENT = 'scannedCardsChanged';

export interface ScannedCard {
  /** `${cardId}:${language}` — stable, and the React key of a session row. */
  id: string;
  cardId: string;
  language: CardLanguage;
  name: string;
  variants: Record<string, number>;
  scanTimestamp: number;
  lastModified: number;
}

interface LegacyScannedCard extends Partial<Omit<ScannedCard, 'language'>> {
  language?: string;
  normalCount?: number;
  foilCount?: number;
}

/** The one id builder for a session record. */
export function scannedCardId(cardId: string, language: CardLanguage): string {
  return `${cardId}:${language}`;
}

function dispatchChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SCANNED_CARDS_CHANGED_EVENT));
  }
}

function parseStored(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.error('Error reading scanned cards from localStorage:', error);
    return null;
  }
}

function readKey(key: string): unknown {
  try {
    if (typeof localStorage === 'undefined') return null;
    const stored = localStorage.getItem(key);
    if (!stored) return null;
    return parseStored(stored);
  } catch (error) {
    console.error('Error reading scanned cards from localStorage:', error);
    return null;
  }
}

function writeCards(cards: ScannedCard[]): void {
  localStorage.setItem(SCANNED_CARDS_STORAGE_KEY, JSON.stringify(cards));
}

/**
 * Bring one stored record (either historic format, or a v2 one) into the
 * current shape. Never returns a record without a language or an id.
 */
function normalizeRecord(card: LegacyScannedCard): ScannedCard {
  const language = isCardLanguage(card.language) ? card.language : DEFAULT_CARD_LANGUAGE;
  const cardId = card.cardId ?? '';

  let variants: Record<string, number>;
  if (card.variants && typeof card.variants === 'object') {
    variants = { ...card.variants };
  } else {
    variants = {};
    if (card.normalCount && card.normalCount > 0) {
      variants['regular'] = card.normalCount;
    }
    if (card.foilCount && card.foilCount > 0) {
      // Default to 'silver' for legacy foil cards
      variants['silver'] = card.foilCount;
    }
  }

  return {
    id: scannedCardId(cardId, language),
    cardId,
    language,
    name: card.name ?? '',
    variants,
    scanTimestamp: card.scanTimestamp ?? Date.now(),
    lastModified: card.lastModified ?? Date.now(),
  };
}

/**
 * Collapse records that share (cardId, language): counts summed, EARLIEST
 * scanTimestamp, latest lastModified, first non-empty name.
 */
function coalesce(records: ScannedCard[]): ScannedCard[] {
  const byId = new Map<string, ScannedCard>();
  for (const record of records) {
    const existing = byId.get(record.id);
    if (!existing) {
      byId.set(record.id, record);
      continue;
    }
    const variants = { ...existing.variants };
    for (const [variant, count] of Object.entries(record.variants)) {
      variants[variant] = (variants[variant] || 0) + count;
    }
    byId.set(record.id, {
      ...existing,
      name: existing.name || record.name,
      variants,
      scanTimestamp: Math.min(existing.scanTimestamp, record.scanTimestamp),
      lastModified: Math.max(existing.lastModified, record.lastModified),
    });
  }
  return [...byId.values()];
}

export function getScannedCards(): ScannedCard[] {
  try {
    if (typeof localStorage === 'undefined') return [];

    // Presence, not parseability, is what counts: the v2 key is authoritative
    // the moment it EXISTS — even emptied to '[]' or holding an unreadable
    // value — so a cleared session can never fall through to the migration
    // and resurrect the records it just dropped.
    const stored = localStorage.getItem(SCANNED_CARDS_STORAGE_KEY);
    if (stored !== null) {
      const current = parseStored(stored);
      const list = Array.isArray(current) ? current : [];
      const normalized = coalesce(list.map(normalizeRecord));
      // Self-heal a store written by an older build of this same key shape
      // (and an unreadable value, which canonicalizes to the empty session).
      const needsSave =
        !Array.isArray(current) ||
        normalized.length !== list.length ||
        list.some((card: LegacyScannedCard, index) => {
          const fixed = normalized[index];
          return !fixed || card.id !== fixed.id || !isCardLanguage(card.language);
        });
      if (needsSave) writeCards(normalized);
      return normalized;
    }

    // One-time migration from the pre-language key. The old key is left alone.
    const legacy = readKey(SCANNED_CARDS_STORAGE_KEY_V1);
    if (!Array.isArray(legacy)) return [];
    const migrated = coalesce(legacy.map(normalizeRecord));
    writeCards(migrated);
    return migrated;
  } catch (error) {
    console.error('Error reading scanned cards from localStorage:', error);
    return [];
  }
}

export function saveScannedCard(card: ScannedCard): void {
  try {
    const existingCards = getScannedCards();
    const incoming = normalizeRecord(card);
    const existingIndex = existingCards.findIndex((c) => c.id === incoming.id);

    if (existingIndex >= 0) {
      const existingCard = existingCards[existingIndex];
      const now = Date.now();

      const mergedVariants = { ...existingCard.variants };
      for (const [variant, count] of Object.entries(incoming.variants)) {
        mergedVariants[variant] = (mergedVariants[variant] || 0) + count;
      }

      existingCards[existingIndex] = {
        ...existingCard,
        name: incoming.name || existingCard.name,
        variants: mergedVariants,
        scanTimestamp: Math.min(existingCard.scanTimestamp, incoming.scanTimestamp),
        lastModified: now,
      };
    } else {
      existingCards.push(incoming);
    }

    writeCards(existingCards);
    dispatchChanged();
  } catch (error) {
    console.error('Error saving scanned card to localStorage:', error);
    if (error instanceof Error && error.name === 'QuotaExceededError') {
      console.warn('localStorage quota exceeded. Consider clearing old data.');
    }
  }
}

export function updateScannedCard(
  cardId: string,
  language: CardLanguage,
  updates: Partial<ScannedCard>,
  options?: { keepZeroCount?: boolean },
): void {
  try {
    const existingCards = getScannedCards();
    const id = scannedCardId(cardId, language);
    const cardIndex = existingCards.findIndex((c) => c.id === id);

    if (cardIndex >= 0) {
      const updatedCard = {
        ...existingCards[cardIndex],
        ...updates,
        // id/cardId/language are identity, never patchable.
        id,
        cardId,
        language,
        lastModified: Date.now(),
      };

      const totalCount = Object.values(updatedCard.variants).reduce((sum, count) => sum + count, 0);
      if (totalCount === 0 && !options?.keepZeroCount) {
        existingCards.splice(cardIndex, 1);
      } else {
        existingCards[cardIndex] = updatedCard;
      }

      writeCards(existingCards);
      dispatchChanged();
    }
  } catch (error) {
    console.error('Error updating scanned card in localStorage:', error);
  }
}

/**
 * Legacy quirk preserved: does NOT dispatch 'scannedCardsChanged' (unlike
 * every other mutator). Callers compensate with local state updates.
 */
export function removeScannedCard(cardId: string, language: CardLanguage): void {
  try {
    const id = scannedCardId(cardId, language);
    const filteredCards = getScannedCards().filter((c) => c.id !== id);
    writeCards(filteredCards);
  } catch (error) {
    console.error('Error removing scanned card from localStorage:', error);
  }
}

export function clearAllScannedCards(): void {
  try {
    // Write '[]', never removeItem: the v2 key must keep EXISTING or the next
    // read finds only the pre-language key and re-runs the one-time migration,
    // resurrecting the session the user just cleared.
    writeCards([]);
    dispatchChanged();
  } catch (error) {
    console.error('Error clearing scanned cards from localStorage:', error);
  }
}

/** Decrement one variant count by 1; removes the record when the total hits 0. */
export function decrementVariantCount(
  cardId: string,
  language: CardLanguage,
  variant: string,
): boolean {
  try {
    const existingCards = getScannedCards();
    const id = scannedCardId(cardId, language);
    const cardIndex = existingCards.findIndex((c) => c.id === id);
    if (cardIndex === -1) return false;

    const card = existingCards[cardIndex];
    const currentCount = card.variants[variant] || 0;
    if (currentCount <= 0) return false;

    const updatedVariants = { ...card.variants };
    updatedVariants[variant] = currentCount - 1;
    if (updatedVariants[variant] === 0) {
      delete updatedVariants[variant];
    }

    const totalCount = Object.values(updatedVariants).reduce((sum, count) => sum + count, 0);
    if (totalCount === 0) {
      existingCards.splice(cardIndex, 1);
    } else {
      existingCards[cardIndex] = { ...card, variants: updatedVariants, lastModified: Date.now() };
    }

    writeCards(existingCards);
    dispatchChanged();
    return true;
  } catch (error) {
    console.error('Error decrementing variant count:', error);
    return false;
  }
}

/** Move 1 count from oldVariant to newVariant on one (card, language) record. */
export function adjustCardVariantCount(
  cardId: string,
  language: CardLanguage,
  oldVariant: string,
  newVariant: string,
): boolean {
  try {
    const existingCards = getScannedCards();
    const id = scannedCardId(cardId, language);
    const cardIndex = existingCards.findIndex((c) => c.id === id);
    if (cardIndex === -1) return false;

    const card = existingCards[cardIndex];
    if (oldVariant === newVariant) return true;

    const oldCount = card.variants[oldVariant] || 0;
    if (oldCount <= 0) return false;

    const updatedVariants = { ...card.variants };
    updatedVariants[oldVariant] = oldCount - 1;
    updatedVariants[newVariant] = (updatedVariants[newVariant] || 0) + 1;
    if (updatedVariants[oldVariant] === 0) {
      delete updatedVariants[oldVariant];
    }

    existingCards[cardIndex] = { ...card, variants: updatedVariants, lastModified: Date.now() };
    writeCards(existingCards);
    dispatchChanged();
    return true;
  } catch (error) {
    console.error('Error adjusting card variant count:', error);
    return false;
  }
}

/**
 * Move ONE copy of a variant between languages for the same card — the tray's
 * "Detected FR" action. Moves only when the source bucket actually has one, so
 * a mislabelled registration can never inflate the session total; returns false
 * when nothing moved and the caller should only relabel.
 */
export function moveScannedCardLanguage(
  cardId: string,
  from: CardLanguage,
  to: CardLanguage,
  variant: string,
  name = '',
): boolean {
  if (from === to) return true;
  try {
    const existingCards = getScannedCards();
    const fromIndex = existingCards.findIndex((c) => c.id === scannedCardId(cardId, from));
    if (fromIndex === -1) return false;

    const source = existingCards[fromIndex];
    const available = source.variants[variant] || 0;
    if (available <= 0) return false;

    const sourceVariants = { ...source.variants, [variant]: available - 1 };
    if (sourceVariants[variant] === 0) delete sourceVariants[variant];

    const now = Date.now();
    const targetIndex = existingCards.findIndex((c) => c.id === scannedCardId(cardId, to));
    if (targetIndex >= 0) {
      const target = existingCards[targetIndex];
      existingCards[targetIndex] = {
        ...target,
        name: target.name || source.name || name,
        variants: { ...target.variants, [variant]: (target.variants[variant] || 0) + 1 },
        scanTimestamp: Math.min(target.scanTimestamp, source.scanTimestamp),
        lastModified: now,
      };
    } else {
      existingCards.push({
        id: scannedCardId(cardId, to),
        cardId,
        language: to,
        name: source.name || name,
        variants: { [variant]: 1 },
        scanTimestamp: source.scanTimestamp,
        lastModified: now,
      });
    }

    const sourceTotal = Object.values(sourceVariants).reduce((sum, count) => sum + count, 0);
    if (sourceTotal === 0) {
      existingCards.splice(fromIndex, 1);
    } else {
      existingCards[fromIndex] = { ...source, variants: sourceVariants, lastModified: now };
    }

    writeCards(existingCards);
    dispatchChanged();
    return true;
  } catch (error) {
    console.error('Error moving scanned card language:', error);
    return false;
  }
}

/** Add 1 of a variant to an existing or new record (similar-card swap helper). */
export function addSimilarCardToScanned(
  cardId: string,
  language: CardLanguage,
  variant: string,
  name: string = '',
): void {
  try {
    const existingCards = getScannedCards();
    const id = scannedCardId(cardId, language);
    const existingCard = existingCards.find((c) => c.id === id);

    if (existingCard) {
      existingCard.variants[variant] = (existingCard.variants[variant] || 0) + 1;
      existingCard.lastModified = Date.now();
      if (name && !existingCard.name) existingCard.name = name;
    } else {
      const now = Date.now();
      existingCards.push({
        id,
        cardId,
        language,
        name,
        variants: { [variant]: 1 },
        scanTimestamp: now,
        lastModified: now,
      });
    }

    writeCards(existingCards);
    dispatchChanged();
  } catch (error) {
    console.error('Error adding similar card to scanned cards:', error);
  }
}

export function getTotalScannedCardCount(): number {
  const scannedCards = getScannedCards();
  return scannedCards.reduce((total, card) => {
    if (card.variants && typeof card.variants === 'object') {
      const cardTotal = Object.values(card.variants).reduce((sum, count) => sum + (count || 0), 0);
      return total + cardTotal;
    }
    return total;
  }, 0);
}

export function createScannedCardFromCard(
  card: CardApiResponse,
  variant: string = 'regular',
  count: number = 1,
  language: CardLanguage = DEFAULT_CARD_LANGUAGE,
): ScannedCard {
  const now = Date.now();
  return {
    id: scannedCardId(card.id, language),
    cardId: card.id,
    language,
    name: card.translations.en?.name || Object.values(card.translations)[0]?.name || 'Unknown Card',
    variants: { [variant]: count },
    scanTimestamp: now,
    lastModified: now,
  };
}

/** 'regular' if the card has it, else its first variant. */
export function getDefaultVariant(card: Pick<CardApiResponse, 'variants'> | null): string {
  if (!card || !card.variants || card.variants.length === 0) return 'regular';
  if (card.variants.includes('regular')) return 'regular';
  return card.variants[0];
}
