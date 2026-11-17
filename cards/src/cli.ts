#!/usr/bin/env bun
/**
 * `bun run catalogs <command>` — fetch and inspect the card catalogs for the
 * games we do not host ourselves (riftbound, pokemon, mtg, onepiece, swu,
 * fab, yugioh, naruto). Lorcana's own catalog is not here: it has its own
 * DB-backed pipeline (`bun run lorcana`); `fetch lorcana` is the standalone
 * path from the Lorcast API instead (./sources/lorcast.ts), never part of `all`.
 *
 *   catalogs fetch <game|all|lorcana> [--force] [--if-missing] [--source <name>] [--lang <list|all>]
 *   catalogs status
 *   catalogs inspect <game|lorcana> <query> [--limit n] [--lang <code>]
 *   catalogs printings <game|all> [--force]
 *
 * A full build may add games and commands through ./extensions.ts, and may
 * replace a fetcher or printings builder here with one that does more (see
 * ./private-sources.ts where it exists). A copy of this package without that
 * module runs with what is registered in this file.
 *
 * Output goes to data/<game>/output/cards.json, which is COMMITTED — a
 * checkout already has every game's cards, and this command refreshes them.
 * Raw downloads stay in data/<game>/raw/ (gitignored) so a re-run inside the
 * cache window is offline.
 *
 * `--lang` additionally writes data/<game>/output/cards.<lang>.json, a thin
 * overlay carrying only what the language changes (localized name and image
 * URLs) keyed by the base catalog's card id. Every game has some, but the
 * upstreams differ sharply: Pokémon has a per-language TCGdex card list, MTG
 * has Scryfall's all-languages bulk (one ~390 MB pass for every language at
 * once), Riftbound has exactly one language — Riot's own feed localizes
 * field labels but not cards, so zh-CN comes from the licensed publisher's
 * public API instead — and One Piece gets four from its dataset's per-region
 * folders, and Yu-Gi-Oh! five from YGOPRODeck (names only: the art is not
 * localized). SWU has no localized upstream we can use. Per-language coverage
 * is in each source's header.
 *
 * MTG, Flesh and Blood, Yu-Gi-Oh! and Pokémon also get data/<game>/output/printings.json,
 * every paper printing of each card (COMMITTED, see src/printings/types.ts):
 * `fetch` rebuilds it with the base catalog, `--if-missing` builds it when it
 * is absent, and `printings` rebuilds only it.
 *
 * A game whose upstream does not exist yet (naruto) is wired up all the same:
 * its fetcher raises SourcePendingError, which `fetch` reports as a skip and
 * `status` shows as `pending`, so `catalogs fetch all` stays green.
 */
import { Command } from 'commander'
import { loadExtensions, type Fetcher, type LanguageSource, type PrintingSource } from './extensions'
import {
  SourcePendingError,
  formatBytes,
  formatDuration,
  log,
  setQuiet,
  warn,
  writeCatalog,
  writeCatalogLanguage,
  type SourceOptions,
} from './fetch'
import { catalogStatus, loadCatalog, loadCatalogLanguage } from './load'
import { catalogFilePath, listCatalogLanguages } from './paths'
import { FAB_LANGUAGES, fetchFab, fetchFabLanguages } from './sources/fab'
import { LORCAST_SOURCE, fetchLorcast, loadLorcastCatalog, lorcastCatalogPath, writeLorcastCatalog } from './sources/lorcast'
import { MTG_LANGUAGES, fetchMtg, fetchMtgLanguages } from './sources/mtg'
import { fetchNaruto } from './sources/naruto'
import { ONEPIECE_LANGUAGES, fetchOnePiece, fetchOnePieceLanguages } from './sources/onepiece'
import { POKEMON_LANGUAGES, fetchPokemon, fetchPokemonLanguages } from './sources/pokemon'
import { RIFTBOUND_LANGUAGES, fetchRiftbound, fetchRiftboundLanguages } from './sources/riftbound'
import { fetchSwu } from './sources/swu'
import { YUGIOH_LANGUAGES, fetchYugioh, fetchYugiohLanguages } from './sources/yugioh'
import { CATALOG_GAME_IDS, isCatalogGameId, type CatalogGameId } from './types'
import { printingsFilePath, printingsLanguageFilePath, writePrintings, writePrintingsLanguage } from './printings/load'
import { PRINTINGS_GAME_IDS, isPrintingsGameId, type PrintingsGameId } from './printings/types'

/**
 * The full build's games and commands (./private-sources.ts), or null in a
 * copy of this package without them: see ./extensions.ts.
 */
const extensions = await loadExtensions()

const FETCHERS: Partial<Record<CatalogGameId, Fetcher>> = {
  riftbound: fetchRiftbound,
  // TCGdex's catalog alone; a build may add hooks (sources/pokemon.ts header).
  pokemon: (options) => fetchPokemon(options),
  mtg: fetchMtg,
  onepiece: fetchOnePiece,
  swu: fetchSwu,
  fab: fetchFab,
  // Image URLs on images.ygoprodeck.com, to be downloaded once, never hotlinked
  // (sources/yugioh.ts header); a build that re-hosts them passes its own.
  yugioh: (options) => fetchYugioh(options),
  // Announced, not published: throws SourcePendingError until Bandai ships a
  // card list, which the fetch loop below reports as a skip.
  naruto: fetchNaruto,
  ...extensions?.fetchers,
}

/** The games this build can fetch, in CATALOG_GAME_IDS order (all of them in the full build). */
const AVAILABLE_GAME_IDS = CATALOG_GAME_IDS.filter((gameId) => FETCHERS[gameId])

/**
 * Games that are wired up but have no upstream to fetch yet, and why. Keeping
 * them here rather than in the source module lets `status` say so without
 * making a request.
 */
const PENDING_SOURCES: Partial<Record<CatalogGameId, string>> = {
  naruto: 'Bandai has published no card list; worldwide release Summer 2027',
}

/**
 * The localized half of each source. A game absent from this map has no
 * upstream that publishes localized cards, and --lang is a no-op for it.
 */
const LANGUAGE_SOURCES: Partial<Record<CatalogGameId, LanguageSource>> = {
  riftbound: { languages: RIFTBOUND_LANGUAGES, fetch: fetchRiftboundLanguages },
  mtg: { languages: MTG_LANGUAGES, fetch: fetchMtgLanguages },
  onepiece: { languages: ONEPIECE_LANGUAGES, fetch: fetchOnePieceLanguages },
  fab: { languages: FAB_LANGUAGES, fetch: fetchFabLanguages },
  pokemon: { languages: POKEMON_LANGUAGES, fetch: fetchPokemonLanguages },
  yugioh: { languages: YUGIOH_LANGUAGES, fetch: fetchYugiohLanguages },
  ...extensions?.languages,
  // swu has no localized upstream we can use — see its header.
}

/**
 * The languages a `--lang` value asks for, validated against what the game's
 * upstream has. An unknown code is a hard error rather than a silent skip:
 * a typo in a deploy script should fail loudly, not ship an English catalog.
 */
function resolveLanguages(gameId: CatalogGameId, value: string | undefined): string[] {
  if (!value) return []
  const source = LANGUAGE_SOURCES[gameId]
  if (!source) {
    warn(`${gameId} has no localized upstream — ignoring --lang`)
    return []
  }
  if (value === 'all') return [...source.languages]
  const wanted = value
    .split(',')
    .map((code) => code.trim())
    .filter((code) => code !== '')
  const unknown = wanted.filter((code) => !source.languages.includes(code))
  if (unknown.length > 0) {
    throw new Error(
      `${gameId}: no such language ${unknown.join(', ')}. Available: ${source.languages.join(', ')}, all`,
    )
  }
  return [...new Set(wanted)]
}

/**
 * Every paper printing of each card, for the games whose catalog row collapses
 * several (src/printings/). Loaded on use: each reads a large raw file.
 */
const PRINTING_SOURCES: Partial<Record<PrintingsGameId, PrintingSource>> = {
  mtg: async (base, options) => (await import('./printings/mtg')).fetchMtgPrintings(base, options),
  fab: async (base, options) => (await import('./printings/fab')).fetchFabPrintings(base, options),
  yugioh: async (base, options) => (await import('./printings/yugioh')).fetchYugiohPrintings(base, options),
  pokemon: async (base, options) => (await import('./printings/pokemon')).fetchPokemonPrintings(base, options),
  ...extensions?.printings,
}

/** Build and write one game's printings.json against the catalog on disk. */
async function buildPrintings(gameId: PrintingsGameId, options: SourceOptions): Promise<string> {
  const base = await loadCatalog(gameId, { reload: true })
  if (!base) throw new Error(`${gameId}: no catalog on disk to build printings from`)
  const source = PRINTING_SOURCES[gameId]
  if (!source) throw new Error(`${gameId}: printings are not part of this build`)
  const written = await writePrintings(await source(base, options))
  log(
    `  wrote ${written.path} — ${written.printings} printings of ${written.cards} cards, ${written.sets} sets, ${formatBytes(written.bytes)}`,
  )
  return `${gameId}/printings: ${written.printings} printings, ${formatBytes(written.bytes)}`
}

function resolveGames(target: string): CatalogGameId[] {
  if (target === 'all') return [...AVAILABLE_GAME_IDS]
  if (isCatalogGameId(target) && FETCHERS[target]) return [target]
  if (isCatalogGameId(target)) throw new Error(`'${target}' is not part of this build. Available: ${AVAILABLE_GAME_IDS.join(', ')}`)
  throw new Error(`Unknown game '${target}'. Use one of: ${AVAILABLE_GAME_IDS.join(', ')}, all, lorcana`)
}

function fail(error: unknown): never {
  console.error(`\nerror: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

/**
 * `catalogs fetch lorcana`: Disney Lorcana from the Lorcast API, for a copy of
 * this package without Inkwell's own Lorcana pipeline. Explicit only — never
 * part of `all` — and written to its own file (see ./sources/lorcast.ts), so
 * it never stands in for a catalog the apps read.
 */
async function fetchLorcanaFromLorcast(options: { force?: boolean }): Promise<void> {
  log('\nlorcana (Lorcast)')
  const started = Date.now()
  const written = await writeLorcastCatalog(await fetchLorcast({ force: options.force }))
  const elapsed = Date.now() - started
  log(`  wrote ${written.path} — ${written.cards} cards, ${written.sets} sets, ${formatBytes(written.bytes)} in ${formatDuration(elapsed)}`)
  console.log('\nsummary')
  console.log(`  lorcana: ${written.cards} cards, ${written.sets} sets, ${formatBytes(written.bytes)}, ${formatDuration(elapsed)} (${LORCAST_SOURCE.name})`)
}

const program = new Command()
program
  .name('catalogs')
  .description(`Fetch and inspect the JSON card catalogs for ${AVAILABLE_GAME_IDS.join(' / ')} (and Lorcana, from Lorcast)`)

program
  .command('fetch')
  .argument('<game>', `${AVAILABLE_GAME_IDS.join(' | ')} | all | lorcana (Lorcast, never part of all)`)
  .option('--force', 're-fetch even when the output exists, and re-download the raw source')
  .option('--if-missing', 'skip games whose catalog file already exists')
  .option('--source <name>', 'alternate upstream (riftbound: riftseer | fab: a git ref | swu: a comma list of set codes)')
  .option(
    '--lang <list>',
    `also write language sidecars: a comma list or 'all' (${AVAILABLE_GAME_IDS.flatMap((gameId) => {
      const languages = LANGUAGE_SOURCES[gameId]?.languages
      return languages ? [`${gameId}: ${languages.join(',')}`] : []
    }).join(' | ')})`,
  )
  .option('--quiet', 'only print the summary')
  .description('Download a game catalog and write data/<game>/output/cards.json')
  .action(async (game: string, options: { force?: boolean; ifMissing?: boolean; source?: string; lang?: string; quiet?: boolean }) => {
    setQuiet(Boolean(options.quiet))
    if (game === 'lorcana') {
      await fetchLorcanaFromLorcast(options).catch(fail)
      return
    }
    let games: CatalogGameId[]
    try {
      games = resolveGames(game)
    } catch (error) {
      fail(error)
    }

    const results: string[] = []
    let failures = 0

    for (const gameId of games) {
      log(`\n${gameId}`)
      const started = Date.now()
      try {
        // --if-missing skips the BASE catalog only, and falls through to the
        // languages below rather than skipping the game: the base catalogs are
        // committed, so with `continue` here a checkout could never pick up a
        // sidecar it was missing.
        let fetchBase = true
        if (options.ifMissing && !options.force) {
          const existing = await catalogStatus(gameId)
          if (existing.available) {
            log(`  already fetched (${existing.cardCount} cards, ${existing.fetchedAt}) — skipping`)
            results.push(`${gameId}: skipped (already fetched)`)
            fetchBase = false
          }
        }

        if (fetchBase) {
          const file = await FETCHERS[gameId]!({ force: options.force, source: options.source })
          const written = await writeCatalog(file)
          const elapsed = Date.now() - started
          log(
            `  wrote ${written.path} — ${written.cards} cards, ${written.sets} sets, ${formatBytes(written.bytes)} in ${formatDuration(elapsed)}`,
          )
          results.push(
            `${gameId}: ${written.cards} cards, ${written.sets} sets, ${formatBytes(written.bytes)}, ${formatDuration(elapsed)}`,
          )
        }

        // The printings key off the catalog's card ids, so they move with it.
        if (isPrintingsGameId(gameId) && PRINTING_SOURCES[gameId]) {
          const missing = Bun.file(printingsFilePath(gameId)).size === 0
          if (fetchBase || missing) {
            results.push(await buildPrintings(gameId, { force: options.force, source: options.source }))
          } else {
            log('  printings already on disk — skipping')
          }
        }

        const languages = resolveLanguages(gameId, options.lang)
        if (languages.length > 0) {
          const source = LANGUAGE_SOURCES[gameId]!
          // The sidecars key off what actually shipped, not what the source
          // returned: writeCatalog drops invalid and duplicate cards. Read it
          // back off disk either way — this run may have skipped the base.
          const base = await loadCatalog(gameId, { reload: true })
          if (!base) throw new Error(`${gameId}: no catalog on disk to build language sidecars from`)

          let wanted = languages
          if (options.ifMissing && !options.force) {
            const onDisk = new Set(await listCatalogLanguages(gameId))
            // MTG's pass also writes printings.<lang>.json: a sidecar without one is not done.
            if (gameId === 'mtg') {
              for (const code of [...onDisk]) {
                if (Bun.file(printingsLanguageFilePath(gameId, code)).size === 0) onDisk.delete(code)
              }
            }
            const skipped = wanted.filter((code) => onDisk.has(code))
            wanted = wanted.filter((code) => !onDisk.has(code))
            if (skipped.length > 0) log(`  languages already on disk: ${skipped.join(', ')} — skipping`)
          }

          if (wanted.length > 0) {
            log(`  languages: ${wanted.join(', ')}`)
            const langStarted = Date.now()
            let done = 0
            for await (const sidecar of source.fetch(wanted, base, { force: options.force, source: options.source })) {
              const langWritten = await writeCatalogLanguage(sidecar)
              done += 1
              log(
                `  wrote ${langWritten.path} — ${langWritten.cards} cards (${langWritten.images} localized images), ${formatBytes(langWritten.bytes)}`,
              )
              results.push(
                `${gameId}/${langWritten.language}: ${langWritten.cards} cards, ${formatBytes(langWritten.bytes)}`,
              )
              if (sidecar.printIds && isPrintingsGameId(gameId) && Object.keys(sidecar.printIds).length > 0) {
                const printsWritten = await writePrintingsLanguage({
                  gameId,
                  version: 1,
                  language: sidecar.language,
                  fetchedAt: sidecar.fetchedAt,
                  prints: sidecar.printIds,
                })
                log(`  wrote ${printsWritten.path} — ${printsWritten.prints} localized printings, ${formatBytes(printsWritten.bytes)}`)
              }
            }
            if (done < wanted.length) {
              warn(`${gameId}: asked for ${wanted.length} language(s), the source produced ${done}`)
            }
            log(`  ${done} language(s) in ${formatDuration(Date.now() - langStarted)}`)
          }
        }
      } catch (error) {
        // A game that is wired up but whose upstream does not exist yet is a
        // skip, not a failure: `catalogs fetch all` runs in the Docker build
        // and must not go red because a 2027 release has not shipped.
        if (error instanceof SourcePendingError) {
          log(`  pending: ${error.waitingFor}`)
          results.push(`${gameId}: pending upstream`)
          continue
        }
        failures += 1
        console.error(`  failed: ${error instanceof Error ? error.message : String(error)}`)
        results.push(`${gameId}: FAILED`)
      }
    }

    console.log('\nsummary')
    for (const line of results) console.log(`  ${line}`)
    if (failures > 0) process.exit(1)
  })

if (Object.keys(PRINTING_SOURCES).length > 0) {
  program
    .command('printings')
    .argument('<game>', `${PRINTINGS_GAME_IDS.join(' | ')} | all`)
    .option('--force', 're-download the raw source even when a fresh copy is cached')
    .option('--source <name>', 'fab: a git ref')
    .option('--quiet', 'only print the summary')
    .description('Rebuild data/<game>/output/printings.json (every paper printing) against the catalog on disk')
    .action(async (game: string, options: { force?: boolean; source?: string; quiet?: boolean }) => {
      setQuiet(Boolean(options.quiet))
      let games: PrintingsGameId[]
      if (game === 'all') games = PRINTINGS_GAME_IDS.filter((gameId) => PRINTING_SOURCES[gameId])
      else if (isPrintingsGameId(game)) games = [game]
      else fail(`No printings for '${game}'. Use one of: ${PRINTINGS_GAME_IDS.join(', ')}, all (other games are one printing per card)`)
      const results: string[] = []
      let failures = 0
      for (const gameId of games) {
        log(`\n${gameId}`)
        try {
          results.push(await buildPrintings(gameId, options))
        } catch (error) {
          failures += 1
          console.error(`  failed: ${error instanceof Error ? error.message : String(error)}`)
          results.push(`${gameId}/printings: FAILED`)
        }
      }
      console.log('\nsummary')
      for (const line of results) console.log(`  ${line}`)
      if (failures > 0) process.exit(1)
    })
}

program
  .command('status')
  .description('Show which catalogs are on disk')
  .action(async () => {
    const rows: string[][] = [['game', 'available', 'cards', 'sets', 'fetchedAt', 'size', 'languages']]
    for (const gameId of AVAILABLE_GAME_IDS) {
      const status = await catalogStatus(gameId)
      const size = Bun.file(catalogFilePath(gameId)).size
      const available = LANGUAGE_SOURCES[gameId]?.languages ?? []
      const languages =
        available.length === 0
          ? 'en only (no localized upstream)'
          : `${['en', ...status.languages].join(',')} of ${['en', ...available].join(',')}`
      const pending = PENDING_SOURCES[gameId]
      rows.push([
        gameId,
        status.available ? 'yes' : pending ? 'pending' : 'no',
        String(status.cardCount),
        String(status.setCount),
        status.fetchedAt ?? '-',
        status.available ? formatBytes(size) : '-',
        status.available ? languages : '-',
      ])
      if (status.error) rows.push(['', `error: ${status.error}`, '', '', '', '', ''])
      if (!status.available && pending) rows.push(['', `  ${pending}`, '', '', '', '', ''])
    }

    const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? '').length)))
    for (const row of rows) {
      console.log(row.map((cell, column) => (cell ?? '').padEnd(widths[column] ?? 0)).join('  ').trimEnd())
    }
    const lorcast = await loadLorcastCatalog().catch(() => null)
    if (lorcast) {
      console.log(`\nlorcana (Lorcast): ${lorcast.cards.length} cards, ${lorcast.sets.length} sets, ${lorcast.fetchedAt} — ${lorcastCatalogPath()}`)
    }
    console.log(`\nMissing one? bun run catalogs fetch <game>`)
    console.log(`Missing a language? bun run catalogs fetch <game> --lang all`)
  })

program
  .command('inspect')
  .argument('<game>', `${AVAILABLE_GAME_IDS.join(' | ')} | lorcana`)
  .argument('<query>', 'part of a card name, or an exact card id')
  .option('--limit <n>', 'how many matches to print', '10')
  .option('--lang <code>', 'show the card as this language renders it (needs the sidecar)')
  .description('Search a fetched catalog by name — a quick manual check of the normalization')
  .action(async (game: string, query: string, options: { limit: string; lang?: string }) => {
    const lorcana = game === 'lorcana'
    if (!lorcana && !isCatalogGameId(game)) fail(`Unknown game '${game}'. Use one of: ${AVAILABLE_GAME_IDS.join(', ')}, lorcana`)
    const catalog = lorcana ? await loadLorcastCatalog().catch(fail) : await loadCatalog(game as CatalogGameId).catch(fail)
    if (!catalog) fail(`No catalog for ${game}. Run: bun run catalogs fetch ${game}`)

    const translations =
      !lorcana && options.lang && options.lang !== 'en'
        ? await loadCatalogLanguage(game as CatalogGameId, options.lang).catch(fail)
        : null
    if (options.lang && options.lang !== 'en' && !translations) {
      fail(`No ${options.lang} sidecar for ${game}. Run: bun run catalogs fetch ${game} --lang ${options.lang}`)
    }

    const needle = query.trim().toLowerCase()
    const limit = Math.max(1, Number.parseInt(options.limit, 10) || 10)
    const matches = catalog.cards.filter(
      (card) =>
        card.id.toLowerCase() === needle ||
        card.name.toLowerCase().includes(needle) ||
        (card.subtitle ?? '').toLowerCase().includes(needle),
    )

    console.log(`${matches.length} match(es) for '${query}' in ${game} (${catalog.cards.length} cards)`)
    for (const card of matches.slice(0, limit)) {
      // Override field by field, exactly as the web app reads a sidecar: the
      // card's own fields, then the set name from the sidecar's `sets` map.
      const localizedSetName = translations?.sets?.[card.setCode]
      const localized = translations
        ? { ...card, ...(localizedSetName ? { setName: localizedSetName } : {}), ...translations.cards[card.id] }
        : card
      console.log(`\n${JSON.stringify(localized, null, 2)}`)
    }
    if (matches.length > limit) console.log(`\n... ${matches.length - limit} more (raise --limit)`)
  })

// prices and the image mirror's commands: ./private-sources.ts.
extensions?.registerCommands(program)

await program.parseAsync(process.argv)
