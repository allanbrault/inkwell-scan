/**
 * Where recognition artifacts live.
 *
 * Source art is big — MTG's unique artwork alone is ~5 GB — so images default
 * to an external drive when one is mounted (`recognitionImages` in
 * game-catalogs' external-drives.json, a local setting) and fall back to the
 * repo `data/` tree otherwise. Everything small (the print index, the hash database) stays
 * in the repo tree under `data/<game>/recognition/`. Of those the PACKED
 * database is committed — it is what the app ships and nothing in a checkout
 * can rebuild it — and the working files beside it are not (see .gitignore).
 *
 *   <imageRoot>/<game>/<printId>.webp                 downloaded art
 *   data/<game>/recognition/prints.json               the print index
 *   data/<game>/recognition/card_hashes_complete.json the hash database
 *   data/<game>/recognition/card_hashes_complete.bin  its packed form, committed
 *
 * Override the image root with RECOGNITION_IMAGE_DIR (or `--image-dir`), and
 * the data root with GAME_CATALOG_DATA_DIR — the same variable the catalogs
 * use, so both pipelines stay pointed at one tree.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT as CATALOGS_REPO_ROOT, externalDriveRoots } from '@inkwell/game-catalogs/paths'
import type { RecognitionGameId } from './types'

/**
 * The local card-image mirror (`<root>/<game>/<lang>/full/<id>.webp`), when a
 * build has one: where Yu-Gi-Oh!'s prints read their art from instead of
 * downloading it into the image root above. Re-exported so
 * the tools that read prints (the recognizer's training) can allow it.
 */
export { cdnMirrorRoot } from '@inkwell/game-catalogs/paths'

/**
 * The workspace root `data/` hangs off: found by walking up to the lockfile,
 * the same rule as the catalogs (@inkwell/game-catalogs/paths), so both
 * pipelines agree wherever this package sits in the tree.
 */
export const REPO_ROOT = CATALOGS_REPO_ROOT

/**
 * External drives we will use for card art when they are mounted and the user
 * has not said otherwise. First match wins; missing ones are skipped silently.
 */
export const EXTERNAL_IMAGE_ROOTS: readonly string[] = externalDriveRoots('recognitionImages')

export function dataRoot(): string {
  return process.env.GAME_CATALOG_DATA_DIR || path.join(REPO_ROOT, 'data')
}

/**
 * Resolution order: explicit override, then a mounted external drive, then the
 * repo data tree. Callers should print the result — a silent switch between
 * drives is how you end up re-downloading 5 GB.
 */
export function imageRoot(override?: string): string {
  if (override) return path.resolve(override)
  if (process.env.RECOGNITION_IMAGE_DIR) return path.resolve(process.env.RECOGNITION_IMAGE_DIR)
  for (const candidate of EXTERNAL_IMAGE_ROOTS) {
    if (existsSync(path.dirname(candidate))) return candidate
  }
  return path.join(dataRoot(), 'recognition-images')
}

/** True when the resolved root is not inside the repo — worth saying out loud. */
export function isExternalRoot(root: string): boolean {
  return !path.resolve(root).startsWith(path.join(REPO_ROOT, path.sep))
}

export function gameImageDir(gameId: RecognitionGameId, override?: string): string {
  return path.join(imageRoot(override), gameId)
}

/**
 * Path for one print's downloaded art. `printId` is sanitized because it comes
 * from upstream data and lands in a filesystem path: anything outside
 * [A-Za-z0-9._-] becomes '_'. Ids are unique before sanitizing, so the
 * downloader also checks for collisions rather than trusting this alone.
 */
export function printImagePath(
  gameId: RecognitionGameId,
  printId: string,
  extension = 'webp',
  override?: string,
): string {
  return path.join(gameImageDir(gameId, override), `${sanitizePrintId(printId)}.${extension}`)
}

export function sanitizePrintId(printId: string): string {
  return printId.replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * The one place that decides where a print's image lives. A print carrying
 * `localPath` (Lorcana, whose art its own pipeline already downloaded) uses
 * that file; every other print uses the path the download stage writes to.
 * Both stages must agree here — if they drift, hashing silently reads a
 * different corpus than the one that was downloaded — so neither re-derives it.
 */
export function resolvePrintImagePath(
  gameId: RecognitionGameId,
  print: { printId: string; localPath?: string },
  extension = 'webp',
  override?: string,
): string {
  return print.localPath
    ? path.resolve(print.localPath)
    : printImagePath(gameId, print.printId, extension, override)
}

export function recognitionDir(gameId: RecognitionGameId): string {
  return path.join(dataRoot(), gameId, 'recognition')
}

export function printIndexPath(gameId: RecognitionGameId): string {
  return path.join(recognitionDir(gameId), 'prints.json')
}

/**
 * Where a game's hash database is written.
 *
 * Default is the repo data tree, which is where a build expects to find it.
 * `outputRoot` (RECOGNITION_OUTPUT_DIR or --out-dir) redirects the whole set
 * to one directory — an external drive alongside the art, say — laid out as
 * `<root>/<game>/card_hashes_complete.json` so `all` never collides.
 */
export function hashDatabasePath(gameId: RecognitionGameId, outputRoot?: string): string {
  const root = outputRoot ?? process.env.RECOGNITION_OUTPUT_DIR
  if (root) return path.join(path.resolve(root), gameId, 'card_hashes_complete.json')
  return path.join(recognitionDir(gameId), 'card_hashes_complete.json')
}

/**
 * The packed database that sits beside a JSON one. Derived in one place so the
 * writer and every reader agree; a mismatch here means the CLI reports a file
 * nobody fetches.
 */
export function packedDatabasePath(jsonPath: string): string {
  return jsonPath.replace(/\.json$/, '') + '.bin'
}

/** Raw upstream downloads that are not card art (the MTG artwork bulk file). */
export function recognitionRawDir(gameId: RecognitionGameId): string {
  return path.join(dataRoot(), gameId, 'raw')
}
