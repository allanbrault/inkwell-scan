/**
 * Set-limited scanning.
 *
 * The user picks set IDs in the scan settings; the filter is stored as set IDs
 * (localStorage key SCAN_SET_FILTER_STORAGE_KEY) but enforced as card IDs so
 * newly synced cards are picked up on the next page load. The resolved card-ID
 * list is handed to useCardRecognizer, which forwards it to the recognition
 * worker via the `set_card_filter` command WITHOUT recreating the worker.
 */

export const SCAN_SET_FILTER_STORAGE_KEY = 'inkwell_scan_set_filter';

interface CardWithExpansions {
  id: string;
  expansions?: string[] | null;
}

/**
 * Resolve selected set IDs to the card IDs the recognizer may return.
 *
 * Behavior (kept exactly as the original scanner had it):
 * - Empty selection or missing card data => null (no restriction).
 * - A card stays scannable if ANY of its expansions is selected.
 * - A selection matching zero cards => null (ignored - never disables scanning).
 */
export function resolveAllowedCardIds(
  selectedSetIds: string[],
  allCards: CardWithExpansions[] | null | undefined
): string[] | null {
  // No selection means no restriction - every set stays scannable
  if (selectedSetIds.length === 0 || !allCards) return null;

  const selected = new Set(selectedSetIds);
  const cardIds = allCards
    .filter((card) => card.expansions?.some((expansion) => selected.has(expansion)))
    .map((card) => card.id);

  // A selection that matches no cards would disable scanning entirely - ignore it instead
  return cardIds.length > 0 ? cardIds : null;
}

/**
 * Read the persisted set filter. Invalid JSON is removed (matches old behavior).
 */
export function loadStoredSetFilter(): string[] {
  if (typeof localStorage === 'undefined') return [];
  const raw = localStorage.getItem(SCAN_SET_FILTER_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')) {
      return parsed;
    }
  } catch {
    // fall through to removal
  }
  localStorage.removeItem(SCAN_SET_FILTER_STORAGE_KEY);
  return [];
}

export function saveSetFilter(selectedSetIds: string[]): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(SCAN_SET_FILTER_STORAGE_KEY, JSON.stringify(selectedSetIds));
}
