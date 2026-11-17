/**
 * Card backs: telling a face-down card from a card.
 *
 * The recognizer's only gate is the bank's accept rule (score >= tau), and a
 * card back (a face-down card on the table, a back drawn by a broadcast
 * overlay or a digital client) is not a card the bank holds, so whichever
 * card it happens to resemble most can clear that bar and be named. Training
 * pushes backs away from every card, but not always far enough.
 *
 * So the runtime also knows what the game's backs look like: each back image
 * the host serves (game-assets.ts `getCardBackListPath`, else the default
 * `images/card-back.*`) is embedded once per game load, with the same model
 * and the same preprocessing the bank's rows were built with, and every look
 * of a detection the recognizer embedded is scored against them too. A
 * detection is a card back, and is never named, when its best back score is
 * at least its best card score and at least the back threshold
 * (CARD_BACK_MIN_SCORE, by default the bank's own accept tau).
 *
 * A game can have several backs: the physical one, renders of it, an old and
 * a new design. A game with none behaves exactly as before.
 *
 * Dependency-free and DOM-free: the worker and the tests import the same
 * definitions; the worker does the decoding and the embedding.
 */
import { getCardBackListPath, getDefaultCardBackPaths, getGameAssetPath } from './game-assets'

/** The failure reason a worker reports for a card back (`details.reason`), and the engine's `Recognition.failure`. */
export const CARD_BACK_FAILURE = 'card_back'

/**
 * The lowest back score that makes a detection a card back. Null: the bank's
 * accept tau, the score a card needs to be named, so a back is only ever
 * called where it would otherwise have been named or would have come close.
 */
export const CARD_BACK_MIN_SCORE: number | null = null

/** The back threshold for a bank whose accept rule is `tau`. */
export function cardBackThreshold(tau: number): number {
  return CARD_BACK_MIN_SCORE ?? tau
}

const IMAGE = /\.(jpe?g|png|webp)$/i

/**
 * A `card-backs.json` body as paths under `/<game>/`: null when it is not a
 * list at all (the caller then falls back to the default back). Entries that
 * are not a relative path to a JPEG, PNG or WebP image under the game's
 * directory are dropped; an empty list means the game has no backs.
 */
export function parseCardBackList(gameId: string, json: unknown): string[] | null {
  if (!Array.isArray(json)) return null
  const paths: string[] = []
  for (const entry of json) {
    if (typeof entry !== 'string') continue
    const path = entry.trim()
    if (!path || path.startsWith('/') || path.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(path) || /[?#]/.test(path)) continue
    if (path.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')) continue
    if (!IMAGE.test(path)) continue
    const full = getGameAssetPath(gameId, path)
    if (!paths.includes(full)) paths.push(full)
  }
  return paths
}

/** What `findCardBacks` needs from `fetch`. */
export type CardBackFetch = (url: string) => Promise<Pick<Response, 'ok' | 'headers' | 'blob' | 'json'>>

/** Served, and not the HTML page a dev server or a static host may answer for a missing file. */
async function served(fetcher: CardBackFetch, url: string): Promise<Awaited<ReturnType<CardBackFetch>> | null> {
  try {
    const response = await fetcher(url)
    if (!response.ok || (response.headers.get('content-type') ?? '').includes('text/html')) return null
    return response
  } catch {
    return null
  }
}

/**
 * The game's back images, fetched: the ones `card-backs.json` lists, or, when
 * the game has no list, the first default `images/card-back.*` that is
 * served. Never throws: anything missing or unreadable is left out, and no
 * backs at all is an empty array.
 */
export async function findCardBacks(gameId: string, fetcher: CardBackFetch): Promise<Array<{ path: string; blob: Blob }>> {
  let paths: string[] | null = null
  const list = await served(fetcher, getCardBackListPath(gameId))
  if (list) {
    try {
      paths = parseCardBackList(gameId, await list.json())
    } catch {
      paths = null
    }
  }

  const found: Array<{ path: string; blob: Blob }> = []
  const take = async (path: string): Promise<boolean> => {
    const response = await served(fetcher, path)
    if (!response) return false
    try {
      found.push({ path, blob: await response.blob() })
      return true
    } catch {
      return false
    }
  }
  if (paths) {
    for (const path of paths) await take(path)
  } else {
    for (const path of getDefaultCardBackPaths(gameId)) if (await take(path)) break
  }
  return found
}

/** Best cosine score of any query against any back (all unit vectors); -Infinity when either is empty. */
export function bestBackScore(backs: readonly Float32Array[], queries: readonly Float32Array[]): number {
  let best = -Infinity
  for (const back of backs) {
    for (const query of queries) {
      if (query.length !== back.length) throw new Error(`query has ${query.length} dims, back has ${back.length}`)
      let score = 0
      for (let d = 0; d < back.length; d += 1) score += back[d]! * query[d]!
      if (score > best) best = score
    }
  }
  return best
}

/**
 * The decision: a card back when the best back score is at least the best
 * card score (over every look the recognizer embedded) and at least the
 * threshold.
 */
export function isCardBack(backScore: number, cardScore: number, threshold: number): boolean {
  return backScore >= threshold && backScore >= cardScore
}
