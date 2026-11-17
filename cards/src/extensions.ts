/**
 * The sources and commands the `catalogs` CLI adds when its full build is
 * present.
 *
 * Some of a full build cannot be published: commands, games, and hooks that
 * extend a public source (an image fallback, extra cards, marketplace ids on
 * a printing, another image host), and the User-Agent its requests send.
 * They are registered in one module, ./private-sources.ts, which a public
 * copy of this package does not have.
 * The CLI loads it through `loadExtensions` and carries on without it: a
 * game or command it would add is simply absent, and a fetcher or printings
 * builder it would replace runs in its public form.
 *
 * Presence is checked with `existsSync`, not by catching the import: when the
 * module IS there, a mistake inside it must fail loudly, not quietly turn the
 * games off.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Command } from 'commander'
import type { LanguageFetcher, SourceOptions } from './fetch'
import type { PrintingsFile, PrintingsGameId } from './printings/types'
import type { CatalogGameId, GameCatalogFile } from './types'

export type Fetcher = (options: SourceOptions) => Promise<GameCatalogFile>

export interface LanguageSource {
  /** Languages this upstream can produce, never including the base 'en'. */
  languages: readonly string[]
  fetch: LanguageFetcher
}

/** Every paper printing of each card, for the games whose catalog row collapses several (./printings). */
export type PrintingSource = (base: GameCatalogFile, options: SourceOptions) => Promise<PrintingsFile>

export interface CatalogExtensions {
  fetchers: Partial<Record<CatalogGameId, Fetcher>>
  languages: Partial<Record<CatalogGameId, LanguageSource>>
  printings: Partial<Record<PrintingsGameId, PrintingSource>>
  /** Adds the commands that need the full build. */
  registerCommands: (program: Command) => void
  /** The User-Agent the fetchers send instead of fetch.ts's USER_AGENT. */
  userAgent?: string
}

const EXTENSIONS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'private-sources.ts')

let loaded: Promise<CatalogExtensions | null> | undefined

/**
 * The full build's sources and commands, or null when this copy of the
 * package has none. Loaded once: the CLI and every fetch share it.
 */
export function loadExtensions(): Promise<CatalogExtensions | null> {
  loaded ??= (async () => {
    if (!existsSync(EXTENSIONS_FILE)) return null
    const mod = (await import(EXTENSIONS_FILE)) as { extensions?: CatalogExtensions }
    if (!mod.extensions) throw new Error(`${EXTENSIONS_FILE} exports no \`extensions\``)
    return mod.extensions
  })()
  return loaded
}
