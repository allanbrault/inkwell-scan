/**
 * Reader and writer for `data/<game>/output/printings.json` (./types.ts).
 * The reader is what a web app imports; it has no network code.
 */
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { catalogOutputDir } from '../paths'
import type { CatalogGameId } from '../types'
import {
  PRINTINGS_FILE_VERSION,
  PRINTINGS_LANGUAGE_FILE_VERSION,
  type PrintingsFile,
  type PrintingsGameId,
  type PrintingsLanguageFile,
} from './types'

export function printingsFilePath(gameId: CatalogGameId): string {
  return path.join(catalogOutputDir(gameId), 'printings.json')
}

/** `data/<game>/output/printings.<lang>.json` (./types.ts PrintingsLanguageFile). */
export function printingsLanguageFilePath(gameId: CatalogGameId, language: string): string {
  return path.join(catalogOutputDir(gameId), `printings.${language}.json`)
}

/** The game's localized printing ids in one language, or null when there are none on disk. Not cached: callers memo on mtime. */
export async function loadPrintingsLanguage(gameId: PrintingsGameId, language: string): Promise<PrintingsLanguageFile | null> {
  let raw: string
  try {
    raw = await readFile(printingsLanguageFilePath(gameId, language), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const parsed = JSON.parse(raw) as Partial<PrintingsLanguageFile>
  if (parsed.version !== PRINTINGS_LANGUAGE_FILE_VERSION || parsed.gameId !== gameId || parsed.language !== language) {
    throw new Error(`printings.${language}.json is not a version ${PRINTINGS_LANGUAGE_FILE_VERSION} ${gameId} file`)
  }
  if (!parsed.prints || typeof parsed.prints !== 'object') throw new Error(`printings.${language}.json has no prints`)
  return parsed as PrintingsLanguageFile
}

/** Write a game's localized printing ids atomically; an empty map is refused. */
export async function writePrintingsLanguage(file: PrintingsLanguageFile): Promise<{ path: string; prints: number; bytes: number }> {
  const { writeAtomic } = await import('../fetch')
  const count = Object.keys(file.prints).length
  if (count === 0) throw new Error(`${file.gameId}/${file.language}: refusing to write an empty printings language file`)
  const json = JSON.stringify(file)
  const target = printingsLanguageFilePath(file.gameId, file.language)
  await mkdir(catalogOutputDir(file.gameId), { recursive: true })
  await writeAtomic(target, json)
  return { path: target, prints: count, bytes: Buffer.byteLength(json) }
}

export function parsePrintingsFile(raw: string, expectedGame: CatalogGameId): PrintingsFile {
  const parsed = JSON.parse(raw) as Partial<PrintingsFile>
  if (parsed.version !== PRINTINGS_FILE_VERSION) {
    throw new Error(
      `Printings version ${String(parsed.version)} is not ${PRINTINGS_FILE_VERSION}; re-run catalogs printings ${expectedGame}`,
    )
  }
  if (parsed.gameId !== expectedGame) {
    throw new Error(`Printings file is for ${String(parsed.gameId)}, expected ${expectedGame}`)
  }
  if (!Array.isArray(parsed.printings) || !parsed.sets || typeof parsed.sets !== 'object') {
    throw new Error('Printings file is missing its printings / sets')
  }
  return parsed as PrintingsFile
}

/** The game's printings, or null when it has none on disk. Throws on a corrupt file. Not cached: callers memo on mtime. */
export async function loadPrintings(gameId: CatalogGameId): Promise<PrintingsFile | null> {
  let raw: string
  try {
    raw = await readFile(printingsFilePath(gameId), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return parsePrintingsFile(raw, gameId)
}

export interface PrintingsWriteResult {
  path: string
  printings: number
  cards: number
  sets: number
  bytes: number
}

/** Validate (unique ids, no empty file) and write atomically. */
export async function writePrintings(file: PrintingsFile): Promise<PrintingsWriteResult> {
  const { writeAtomic } = await import('../fetch')
  const seen = new Set<string>()
  for (const printing of file.printings) {
    if (seen.has(printing.id)) throw new Error(`${file.gameId}: duplicate printing id ${printing.id}`)
    seen.add(printing.id)
  }
  if (file.printings.length === 0) throw new Error(`${file.gameId}: refusing to write an empty printings file`)
  const json = JSON.stringify(file)
  const target = printingsFilePath(file.gameId)
  await mkdir(catalogOutputDir(file.gameId), { recursive: true })
  await writeAtomic(target, json)
  return {
    path: target,
    printings: file.printings.length,
    cards: new Set(file.printings.map((printing) => printing.cardId)).size,
    sets: Object.keys(file.sets).length,
    bytes: Buffer.byteLength(json),
  }
}
