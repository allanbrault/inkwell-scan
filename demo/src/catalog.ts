/**
 * Card names for the labels, from an optional catalog the user drops at
 * demo/public/<game>/cards.json. Accepted shapes: the catalog file `cards/`
 * writes (`{ cards: [{ id, name, subtitle? }, ...], ... }`) or a bare array of
 * the same cards. Without one, a label shows the card id.
 */

export interface CardName {
  name: string
  subtitle?: string
  /** A short printed code for the label, e.g. `TDM 132`: the catalog's set code and number. */
  code?: string
}

export type CardNames = Map<string, CardName>

export function parseCatalog(json: unknown): CardNames {
  const names: CardNames = new Map()
  const cards = Array.isArray(json) ? json : (json as { cards?: unknown } | null)?.cards
  if (!Array.isArray(cards)) return names
  for (const card of cards) {
    if (!card || typeof card !== 'object') continue
    const { id, name, subtitle, setCode, number } = card as Record<string, unknown>
    if ((typeof id !== 'string' && typeof id !== 'number') || typeof name !== 'string') continue
    const entry: CardName = { name }
    if (typeof subtitle === 'string' && subtitle) entry.subtitle = subtitle
    if (typeof setCode === 'string' && setCode && (typeof number === 'string' || typeof number === 'number') && String(number)) {
      entry.code = `${setCode.toUpperCase()} ${number}`
    }
    names.set(String(id), entry)
  }
  return names
}

/** `Name - Subtitle`, or null when the catalog does not know the card. */
export function cardName(cardId: string, names: CardNames): string | null {
  const card = names.get(cardId)
  if (!card) return null
  return card.subtitle ? `${card.name} - ${card.subtitle}` : card.name
}

/** Ids longer than this (UUIDs, opaque keys) are never printed in a label. */
const SHORT_ID = 14

/** The code a label shows after the name: the printed set and number, else a short id, else nothing. */
export function cardCode(cardId: string, names: CardNames): string | null {
  return names.get(cardId)?.code ?? (cardId.length <= SHORT_ID ? cardId : null)
}

/** The game's catalog, or an empty map when there is none (or it is not JSON). */
export async function loadCatalog(game: string): Promise<{ names: CardNames; found: boolean; error?: string }> {
  try {
    const response = await fetch(`/${encodeURIComponent(game)}/cards.json`, { cache: 'no-store' })
    if (!response.ok || (response.headers.get('content-type') ?? '').includes('text/html')) {
      return { names: new Map(), found: false }
    }
    const names = parseCatalog(await response.json())
    return names.size
      ? { names, found: true }
      : { names, found: false, error: 'no cards with an id and a name in it' }
  } catch (error) {
    return { names: new Map(), found: false, error: error instanceof Error ? error.message : String(error) }
  }
}
