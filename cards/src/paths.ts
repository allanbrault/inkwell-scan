/**
 * Where catalogs live on disk. Mirrors the lorcana toolkit layout:
 *   data/<game>/output/cards.json      (COMMITTED, refreshed by `catalogs fetch`)
 *   data/<game>/output/cards.<lang>.json (COMMITTED, a language sidecar)
 *   data/<game>/raw/...                (gitignored, the source's raw download)
 * Override the data root with GAME_CATALOG_DATA_DIR.
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CatalogGameId } from './types'

/**
 * The workspace root — the directory `data/` hangs off.
 *
 * Counting `..` hops from this module is NOT enough. Run from source, a
 * fixed number of hops lands on the repo root; but a web app that BUNDLES
 * this module into its `dist/server/assets/server-*` moves it, the same hops
 * land inside the app, and every catalog reads as "not fetched" in production
 * while dev looks perfect — which is exactly how this shipped. So walk up instead and take the first ancestor that actually
 * is the workspace root — `bun.lock` marks it, and both the repo and the
 * Docker image (`COPY . .` into /app) have one.
 *
 * The `..`-counted path stays the last resort, for a deployment that ships
 * neither a lockfile nor a `data/` tree and points GAME_CATALOG_DATA_DIR at
 * the catalogs itself.
 */
function findWorkspaceRoot(from: string): string | null {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, 'bun.lock'))) return dir
    if (path.dirname(dir) === dir) return null
  }
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = findWorkspaceRoot(MODULE_DIR) ?? path.resolve(MODULE_DIR, '..', '..', '..')

export function catalogDataRoot(): string {
  return process.env.GAME_CATALOG_DATA_DIR || path.join(REPO_ROOT, 'data')
}

/**
 * Machine-local drives a pipeline prefers when they are mounted, by purpose
 * ('cdnMirror', 'recognitionImages', 'cardArchive'), read from `external-drives.json` beside
 * this package's `src/`. The file is a local setting, not code: a checkout
 * without it uses no external drive and keeps everything under `data/`.
 */
export function externalDriveRoots(purpose: string): string[] {
  const file = path.resolve(MODULE_DIR, '..', 'external-drives.json')
  if (!existsSync(file)) return []
  try {
    const roots = (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)[purpose]
    return Array.isArray(roots) ? roots.filter((root): root is string => typeof root === 'string') : []
  } catch {
    return []
  }
}

/** The card renditions a local image mirror holds (see ./mirror/cdn.ts where it exists). */
export type CdnImageKind = 'full' | 'thumbnail'

/**
 * The root of the local card-image mirror tree (`<root>/<game>/<lang>/<kind>/<id>.webp`).
 * Resolution order: an explicit override (`--root` / `--dir`), CDN_MIRROR_DIR,
 * then CARD_THUMBS_DIR (the thumbnails' first name for it), a mounted external
 * drive (`externalDriveRoots('cdnMirror')`), then `data/cdn-mirror/` (gitignored).
 * Callers print the result: a silent switch between drives is how a mirror
 * gets downloaded twice.
 */
export function cdnMirrorRoot(override?: string): string {
  if (override) return path.resolve(override)
  const fromEnv = process.env.CDN_MIRROR_DIR || process.env.CARD_THUMBS_DIR
  if (fromEnv) return path.resolve(fromEnv)
  for (const candidate of externalDriveRoots('cdnMirror')) {
    if (existsSync(path.dirname(candidate))) return candidate
  }
  return path.join(REPO_ROOT, 'data', 'cdn-mirror')
}

/** One mirrored card image's path: `<root>/<game>/<lang>/<kind>/<id>.webp`. */
export function cdnMirrorImagePath(root: string, gameId: string, kind: CdnImageKind, id: string | number, lang = 'en'): string {
  return path.join(root, gameId, lang, kind, `${id}.webp`)
}

export function catalogRawDir(gameId: CatalogGameId): string {
  return path.join(catalogDataRoot(), gameId, 'raw')
}

export function catalogOutputDir(gameId: CatalogGameId): string {
  return path.join(catalogDataRoot(), gameId, 'output')
}

export function catalogFilePath(gameId: CatalogGameId): string {
  return path.join(catalogOutputDir(gameId), 'cards.json')
}

/** `data/<game>/output/cards.<lang>.json` — a language sidecar on cards.json. */
export function catalogLanguageFilePath(gameId: CatalogGameId, language: string): string {
  return path.join(catalogOutputDir(gameId), `cards.${language}.json`)
}

/** Language codes with a sidecar on disk for this game, sorted. */
export async function listCatalogLanguages(gameId: CatalogGameId): Promise<string[]> {
  const { readdir } = await import('node:fs/promises')
  let entries: string[]
  try {
    entries = await readdir(catalogOutputDir(gameId))
  } catch {
    return []
  }
  const languages: string[] = []
  for (const entry of entries) {
    const match = /^cards\.([A-Za-z-]+)\.json$/.exec(entry)
    if (match?.[1]) languages.push(match[1])
  }
  return languages.sort()
}
