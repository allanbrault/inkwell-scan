/**
 * Guards against a partial fetch silently replacing a good catalog.
 *
 * `build` treats each normalized catalog file (catalog_ja.json,
 * catalog_zh.json, catalog_zh_iyingdi.json) as the sole source of that
 * language's translations. A run that matches far fewer cards than the
 * previous one therefore strips translations from every card it no longer
 * covers — and because the fetchers write unconditionally, an interrupted or
 * throttled run used to land silently and only surface as a huge deletion in
 * the next cards_all.json diff.
 */

/**
 * Refuse to overwrite a catalog when a run matches fewer than this fraction of
 * what the previous run matched.
 */
export const MIN_MATCH_RATIO = 0.9;

/**
 * Returns an error message when the new match count is not credible against
 * the previous one, or null when the write is safe.
 *
 * @param previousCount matches in the existing catalog, or null when absent
 * @param nextCount matches this run produced
 * @param fileLabel catalog file name, for the message
 */
export function checkMatchRegression(
  previousCount: number | null,
  nextCount: number,
  fileLabel: string
): string | null {
  if (nextCount === 0) {
    return `matched 0 cards — refusing to overwrite ${fileLabel}`;
  }
  if (previousCount === null || previousCount === 0) return null;
  const floor = Math.floor(previousCount * MIN_MATCH_RATIO);
  if (nextCount < floor) {
    return (
      `matched ${nextCount} cards, down from ${previousCount} in the existing ` +
      `${fileLabel} (below the ${Math.round(MIN_MATCH_RATIO * 100)}% floor of ${floor}) — ` +
      'refusing to overwrite it'
    );
  }
  return null;
}

/** Read the match count from an existing normalized catalog, or null if absent/unreadable. */
export async function readPreviousMatchCount(outputPath: string): Promise<number | null> {
  const fs = await import('fs/promises');
  try {
    const raw = await fs.readFile(outputPath, 'utf-8');
    const parsed = JSON.parse(raw) as { cards?: unknown };
    return Array.isArray(parsed.cards) ? parsed.cards.length : null;
  } catch {
    return null;
  }
}
