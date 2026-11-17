/**
 * Server-side loader for a fetched catalog file. Reads and validates the
 * file once per process (module-level cache keyed by game); callers that
 * need indexes build them on top (the web app's catalog index).
 */
import { readFile, stat } from 'node:fs/promises'
import { catalogFilePath, catalogLanguageFilePath, listCatalogLanguages } from './paths'
import {
  GAME_CATALOG_FILE_VERSION,
  GAME_CATALOG_LANGUAGE_FILE_VERSION,
  type CatalogGameId,
  type CatalogLanguageFile,
  type GameCatalogFile,
} from './types'

export interface CatalogStatus {
  gameId: CatalogGameId
  available: boolean
  path: string
  cardCount: number
  setCount: number
  fetchedAt: string | null
  /** Language sidecars on disk next to the catalog, sorted ('en' is the base file). */
  languages: string[]
  error?: string
}

const cache = new Map<CatalogGameId, Promise<GameCatalogFile | null>>()

export function parseCatalogFile(raw: string, expectedGame: CatalogGameId): GameCatalogFile {
  const parsed = JSON.parse(raw) as Partial<GameCatalogFile>
  if (parsed.version !== GAME_CATALOG_FILE_VERSION) {
    throw new Error(`Catalog version ${String(parsed.version)} is not ${GAME_CATALOG_FILE_VERSION}; re-run catalogs fetch ${expectedGame}`)
  }
  if (parsed.gameId !== expectedGame) {
    throw new Error(`Catalog file is for ${String(parsed.gameId)}, expected ${expectedGame}`)
  }
  if (!Array.isArray(parsed.cards) || !Array.isArray(parsed.sets)) {
    throw new Error('Catalog file is missing cards/sets arrays')
  }
  return parsed as GameCatalogFile
}

/** The catalog, or null when it has not been fetched (missing file). Throws on a corrupt file. */
export async function loadCatalog(gameId: CatalogGameId, { reload = false } = {}): Promise<GameCatalogFile | null> {
  if (reload) cache.delete(gameId)
  let pending = cache.get(gameId)
  if (!pending) {
    pending = (async () => {
      const file = catalogFilePath(gameId)
      let raw: string
      try {
        raw = await readFile(file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
      return parseCatalogFile(raw, gameId)
    })()
    cache.set(gameId, pending)
    // A failed load must not be cached forever.
    pending.catch(() => cache.delete(gameId))
  }
  return pending
}

export async function catalogStatus(gameId: CatalogGameId): Promise<CatalogStatus> {
  const file = catalogFilePath(gameId)
  try {
    await stat(file)
  } catch {
    return { gameId, available: false, path: file, cardCount: 0, setCount: 0, fetchedAt: null, languages: [] }
  }
  try {
    const catalog = await loadCatalog(gameId)
    if (!catalog) return { gameId, available: false, path: file, cardCount: 0, setCount: 0, fetchedAt: null, languages: [] }
    return {
      gameId,
      available: true,
      path: file,
      cardCount: catalog.cards.length,
      setCount: catalog.sets.length,
      fetchedAt: catalog.fetchedAt,
      languages: await listCatalogLanguages(gameId),
    }
  } catch (error) {
    return {
      gameId,
      available: false,
      path: file,
      cardCount: 0,
      setCount: 0,
      fetchedAt: null,
      languages: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

// ---------------------------------------------------------------------------
// Language sidecars
// ---------------------------------------------------------------------------

const languageCache = new Map<string, Promise<CatalogLanguageFile | null>>()

export function parseCatalogLanguageFile(
  raw: string,
  expectedGame: CatalogGameId,
  expectedLanguage: string,
): CatalogLanguageFile {
  const parsed = JSON.parse(raw) as Partial<CatalogLanguageFile>
  if (parsed.version !== GAME_CATALOG_LANGUAGE_FILE_VERSION) {
    throw new Error(
      `Language catalog version ${String(parsed.version)} is not ${GAME_CATALOG_LANGUAGE_FILE_VERSION}; re-run catalogs fetch ${expectedGame} --lang ${expectedLanguage}`,
    )
  }
  if (parsed.gameId !== expectedGame) {
    throw new Error(`Language catalog is for ${String(parsed.gameId)}, expected ${expectedGame}`)
  }
  if (parsed.language !== expectedLanguage) {
    throw new Error(`Language catalog is for ${String(parsed.language)}, expected ${expectedLanguage}`)
  }
  if (!parsed.cards || typeof parsed.cards !== 'object') {
    throw new Error('Language catalog is missing its cards map')
  }
  return parsed as CatalogLanguageFile
}

/**
 * The language sidecar, or null when this game has none for that language
 * (a missing file is normal — the caller falls back to the base catalog).
 * Throws only on a corrupt file, like `loadCatalog`.
 */
export async function loadCatalogLanguage(
  gameId: CatalogGameId,
  language: string,
  { reload = false } = {},
): Promise<CatalogLanguageFile | null> {
  const key = `${gameId}:${language}`
  if (reload) languageCache.delete(key)
  let pending = languageCache.get(key)
  if (!pending) {
    pending = (async () => {
      const file = catalogLanguageFilePath(gameId, language)
      let raw: string
      try {
        raw = await readFile(file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
      return parseCatalogLanguageFile(raw, gameId, language)
    })()
    languageCache.set(key, pending)
    pending.catch(() => languageCache.delete(key))
  }
  return pending
}

/** Forget cached sidecars for a game (all languages), or for every game. */
export function invalidateCatalogLanguages(gameId?: CatalogGameId): void {
  if (!gameId) {
    languageCache.clear()
    return
  }
  for (const key of [...languageCache.keys()]) {
    if (key.startsWith(`${gameId}:`)) languageCache.delete(key)
  }
}
