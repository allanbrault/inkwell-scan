/**
 * React binding for the scanned-cards storage layer.
 *
 * Refresh channels:
 * - same-tab 'scannedCardsChanged' CustomEvents,
 * - cross-tab 'storage' events on the scanned-cards key,
 * - a 1s polling fallback (storage events do not fire in-tab),
 * - window focus.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  SCANNED_CARDS_CHANGED_EVENT,
  SCANNED_CARDS_STORAGE_KEY,
  SCANNED_CARDS_STORAGE_KEY_V1,
  getScannedCards,
  getTotalScannedCardCount,
  type ScannedCard,
} from './scanned-cards-storage';

/**
 * Both keys are watched: an older cross-origin writer still delivers the
 * pre-language key, and `getScannedCards` migrates it on the next read.
 */
function isScannedCardsKey(key: string | null): boolean {
  return (
    key === null || key === SCANNED_CARDS_STORAGE_KEY || key === SCANNED_CARDS_STORAGE_KEY_V1
  );
}

export function useScannedCards(): {
  scannedCards: ScannedCard[];
  totalCount: number;
  refresh: () => void;
} {
  const [scannedCards, setScannedCards] = useState<ScannedCard[]>([]);

  const refresh = useCallback(() => {
    setScannedCards(getScannedCards());
  }, []);

  useEffect(() => {
    refresh();

    const onStorage = (event: StorageEvent) => {
      if (isScannedCardsKey(event.key)) refresh();
    };

    window.addEventListener(SCANNED_CARDS_CHANGED_EVENT, refresh);
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener(SCANNED_CARDS_CHANGED_EVENT, refresh);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);

  const totalCount = scannedCards.reduce(
    (total, card) => total + Object.values(card.variants).reduce((sum, c) => sum + (c || 0), 0),
    0,
  );

  return { scannedCards, totalCount, refresh };
}

/** Lightweight count-only subscription (pill badge) with the 1s poll fallback. */
export function useScannedCardCount(): number {
  const [count, setCount] = useState(0);

  useEffect(() => {
    const update = () => setCount(getTotalScannedCardCount());
    update();

    const interval = setInterval(update, 1000);
    const onStorage = (event: StorageEvent) => {
      if (isScannedCardsKey(event.key)) update();
    };

    window.addEventListener(SCANNED_CARDS_CHANGED_EVENT, update);
    window.addEventListener('storage', onStorage);
    return () => {
      clearInterval(interval);
      window.removeEventListener(SCANNED_CARDS_CHANGED_EVENT, update);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return count;
}
