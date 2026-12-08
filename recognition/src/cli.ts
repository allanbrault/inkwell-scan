#!/usr/bin/env bun
/**
 * `bun run recognition <command>` — the card-recognition pipeline, for every
 * game. Three stages, each runnable per game:
 *
 *   recognition prints <game|all>    list the distinct artworks to recognize
 *   recognition images <game|all>    download and re-encode them
 *   recognition hashes <game|all>    hash them into a matcher database
 *   recognition languages <game|all> build the card-language template database
 *   recognition status               what is on disk, per game
 *
 * Card art is large (MTG alone is roughly 5 GB of source images), so images
 * can go to an external drive (RECOGNITION_IMAGE_DIR, or one listed in
 * external-drives.json when mounted); see ./paths. The print
 * index and the hash database are small and stay under data/<game>/recognition.
 *
 * Lorcana is a pass-through for the image stage: its art is downloaded by
 * `bun run lorcana images` and its prints point straight at those files.
 * Without that pipeline's catalog its prints come from Lorcast instead
 * (`catalogs fetch lorcana`) and download like any other game's.
 *
 * `images` is the resumable stage — it is the long one, it runs against
 * someone else's CDN, and it will be interrupted, so every file already on
 * disk is skipped. `hashes` is not checkpointed and restarts from scratch;
 * that is deliberate, because it is local, CPU-bound and finishes the largest
 * corpus (MTG) in about five minutes, so a checkpoint would cost more
 * complexity than the restart it saves. Its output is written atomically, so
 * an interrupted run leaves the previous database intact.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Command } from 'commander'
import { downloadPrints } from './download'
import { decodeHashDatabase, type HashDatabaseShape } from '@inkwell/scan-core/hash-db-binary'
import { hashPrints, mergeHashDatabases, writeHashDatabase } from './hash'
import {
  LANGUAGE_REFERENCE_SOURCES,
  buildLanguageDatabase,
  languageDatabasePath,
  writeLanguageDatabase,
} from './languages'
import {
  gameImageDir,
  hashDatabasePath,
  packedDatabasePath,
  imageRoot,
  isExternalRoot,
  printIndexPath,
  recognitionDir,
} from './paths'
import { getGame, resolveGames } from './registry'
import {
  PRINT_INDEX_VERSION,
  RECOGNITION_GAME_IDS,
  type ListPrintsOptions,
  type PrintIndex,
  type RecognitionGameId,
} from './types'

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

function fail(error: unknown): never {
  console.error(`\nerror: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

function parseSets(value: string | undefined): string[] | undefined {
  if (!value) return undefined
  const sets = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return sets.length > 0 ? sets : undefined
}

function parseLimit(value: string | undefined): number | undefined {
  if (!value) return undefined
  const limit = Number.parseInt(value, 10)
  if (!Number.isFinite(limit) || limit <= 0) throw new Error(`--limit must be a positive integer, got '${value}'`)
  return limit
}

/**
 * A progress line that overwrites itself on a TTY and prints every 250 items
 * otherwise, so a piped log from a 48k-image run stays readable.
 */
function progressReporter(label: string, total: number) {
  const started = Date.now()
  let lastDrawn = 0
  const interactive = process.stdout.isTTY === true
  return (done: number, _total?: number, bytes?: number) => {
    const finished = done >= total
    if (!finished && !interactive && done - lastDrawn < 250) return
    if (!finished && interactive && Date.now() - lastDrawn < 100 && done !== 0) return
    lastDrawn = interactive ? Date.now() : done
    const elapsed = Date.now() - started
    const rate = done > 0 ? done / (elapsed / 1000) : 0
    const remaining = rate > 0 ? ((total - done) / rate) * 1000 : 0
    const parts = [
      `  ${label} ${done}/${total}`,
      `${((done / Math.max(1, total)) * 100).toFixed(1)}%`,
      `${rate.toFixed(1)}/s`,
    ]
    if (bytes !== undefined && bytes > 0) parts.push(formatBytes(bytes))
    if (!finished) parts.push(`eta ${formatDuration(remaining)}`)
    const line = parts.join('  ')
    if (interactive) process.stdout.write(`\r${line.padEnd(90)}${finished ? '\n' : ''}`)
    else console.log(line)
  }
}

// ---------------------------------------------------------------------------
// The print index — stage one, and the input to the other two
// ---------------------------------------------------------------------------

async function writePrintIndex(index: PrintIndex): Promise<{ path: string; bytes: number }> {
  const target = printIndexPath(index.gameId)
  await mkdir(path.dirname(target), { recursive: true })
  const json = JSON.stringify(index)
  // Qualified by pid: two overlapping runs sharing one `<target>.tmp` can
  // rename each other's half-written payload over the real file.
  const tmp = `${target}.${process.pid}.tmp`
  try {
    await writeFile(tmp, json)
    await rename(tmp, target)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
  return { path: target, bytes: Buffer.byteLength(json) }
}

async function readPrintIndex(gameId: RecognitionGameId): Promise<PrintIndex | null> {
  const target = printIndexPath(gameId)
  if (!existsSync(target)) return null
  try {
    return JSON.parse(await readFile(target, 'utf8')) as PrintIndex
  } catch (error) {
    throw new Error(`${target} is unreadable (${error instanceof Error ? error.message : String(error)}). Re-run: bun run recognition prints ${gameId}`)
  }
}

/**
 * Always builds the COMPLETE corpus. `--set` / `--limit` narrow what a run
 * operates on, never what gets persisted: the index is shared state that later
 * unfiltered runs trust, so a smoke run must not be able to shrink it.
 */
async function buildPrintIndex(gameId: RecognitionGameId, options: ListPrintsOptions): Promise<PrintIndex> {
  const game = getGame(gameId)
  const prints = await game.listPrints({ force: options.force, source: options.source })
  if (prints.length === 0) throw new Error(`${gameId}: no prints found — refusing to write an empty index`)
  return {
    gameId,
    version: PRINT_INDEX_VERSION,
    builtAt: new Date().toISOString(),
    source: game.source,
    prints,
  }
}

/**
 * Stages two and three both need a print list. Use the cached index when it is
 * there so `images` and `hashes` describe the same corpus, and build one on
 * demand otherwise rather than making the user run three commands in order.
 */
async function loadOrBuildPrints(gameId: RecognitionGameId, options: ListPrintsOptions): Promise<PrintIndex> {
  const existing = await readPrintIndex(gameId)
  if (existing && !options.force) {
    console.log(`  using cached print index (${existing.prints.length} prints, built ${existing.builtAt})`)
    return describeFiltered(applyFilters(existing, options), existing)
  }
  const built = await buildPrintIndex(gameId, options)
  const written = await writePrintIndex(built)
  console.log(`  wrote ${written.path} — ${built.prints.length} prints, ${formatBytes(written.bytes)}`)
  return describeFiltered(applyFilters(built, options), built)
}

/** `--set` / `--limit` narrowing the current run, applied to the full index. */
function applyFilters(index: PrintIndex, options: ListPrintsOptions): PrintIndex {
  let prints = index.prints
  if (options.sets && options.sets.length > 0) {
    const wanted = new Set(options.sets.map((code) => code.toLowerCase()))
    prints = prints.filter((print) => print.setCode && wanted.has(print.setCode.toLowerCase()))
  }
  if (options.limit !== undefined) prints = prints.slice(0, options.limit)
  return prints === index.prints ? index : { ...index, prints }
}

/**
 * The committed (packed) hash database a game ships, or null when it has none
 * yet. `--only-new` measures "new" against it: it is the one copy of the
 * corpus a fresh checkout has, since the art itself never is.
 */
async function shippedDatabase(gameId: RecognitionGameId, outputRoot?: string): Promise<HashDatabaseShape | null> {
  const packed = packedDatabasePath(hashDatabasePath(gameId, outputRoot))
  if (!existsSync(packed)) return null
  return decodeHashDatabase(await readFile(packed))
}

/** Prints the daily check found without art upstream (data/<game>/recognition/no-art.json); empty without the file. */
function knownNoArt(gameId: RecognitionGameId): Set<string> {
  try {
    return new Set(JSON.parse(readFileSync(path.join(path.dirname(printIndexPath(gameId)), 'no-art.json'), 'utf8')) as string[])
  } catch {
    return new Set()
  }
}

/** The prints the shipped database does not hold yet (`--only-new`). */
function onlyNew(index: PrintIndex, shipped: HashDatabaseShape | null): PrintIndex {
  if (!shipped) return index
  const prints = index.prints.filter((print) => !(print.printId in shipped.cards))
  console.log(`  ${prints.length} new of ${index.prints.length} prints (the shipped database holds ${Object.keys(shipped.cards).length})`)
  return { ...index, prints }
}

/** Say so out loud when a run covers less than the full corpus. */
function describeFiltered(filtered: PrintIndex, full: PrintIndex): PrintIndex {
  if (filtered.prints.length !== full.prints.length) {
    console.log(`  filtered to ${filtered.prints.length} of ${full.prints.length} prints for this run`)
  }
  return filtered
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * `--prints <file>`: print ids, one per line (`#` comments allowed), a JSON
 * array of ids, or a frozen benchmark suite's game file, whose `drawn` maps
 * indexes to `[printId, cardId, name, set]`.
 */
async function readPrintIdList(file: string): Promise<Set<string>> {
  const text = await readFile(file, 'utf8')
  const trimmed = text.trimStart()
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const doc = JSON.parse(text) as unknown
    if (Array.isArray(doc)) return new Set(doc.map(String))
    const drawn = (doc as { drawn?: Record<string, unknown[]> }).drawn
    if (drawn) return new Set(Object.values(drawn).map((entry) => String(entry[0])))
    throw new Error(`${file}: expected a JSON array of print ids or a suite file with "drawn"`)
  }
  return new Set(
    text
      .split('\n')
      .map((line) => line.replace(/#.*/, '').trim())
      .filter(Boolean),
  )
}

const program = new Command()
program
  .name('recognition')
  .description('Download card art and build the perceptual-hash databases that power card recognition')

program
  .command('prints')
  .argument('<game>', `${RECOGNITION_GAME_IDS.join(' | ')} | all`)
  .option('--force', 're-download the upstream list instead of reusing the cached raw copy')
  .option('--source <name>', "alternate upstream (lorcana: 'lorcast', the default when the toolkit's catalog is absent)")
  // No --set / --limit here on purpose: the index is the full corpus that
  // later runs trust. Narrow a single run with those flags on `images`/`hashes`.
  .description('Build data/<game>/recognition/prints.json — the distinct artworks to recognize')
  .action(async (game: string, options: { force?: boolean; source?: string }) => {
    let games: RecognitionGameId[]
    try {
      games = resolveGames(game)
    } catch (error) {
      fail(error)
    }

    let failures = 0
    for (const gameId of games) {
      console.log(`\n${gameId}`)
      try {
        const index = await buildPrintIndex(gameId, { force: options.force, source: options.source })
        const written = await writePrintIndex(index)
        const distinctCards = new Set(index.prints.map((print) => print.cardId)).size
        console.log(
          `  ${index.prints.length} prints over ${distinctCards} cards — ${written.path} (${formatBytes(written.bytes)})`,
        )
      } catch (error) {
        failures += 1
        console.error(`  failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (failures > 0) process.exit(1)
  })

program
  .command('images')
  .argument('<game>', `${RECOGNITION_GAME_IDS.join(' | ')} | all`)
  .option('--force', 're-download images that are already on disk')
  .option('--image-dir <path>', 'where to store card art (default: $RECOGNITION_IMAGE_DIR, else a mounted drive from external-drives.json, else data/recognition-images)')
  .option('--set <codes>', 'comma-separated set codes to restrict to')
  .option('--limit <n>', 'stop after n prints (smoke runs)')
  .option('--concurrency <n>', 'override the per-game parallel download count')
  .option('--only-new', 'only the prints the existing hash database does not hold (an incremental update)')
  .option(
    '--prints <file>',
    "only these print ids: one per line, a JSON array, or a frozen benchmark suite's game file (its drawn prints)",
  )
  .description('Download and re-encode card art for a game. Resumable: existing files are skipped')
  .action(
    async (
      game: string,
      options: {
        force?: boolean
        imageDir?: string
        set?: string
        limit?: string
        concurrency?: string
        onlyNew?: boolean
        prints?: string
      },
    ) => {
      let games: RecognitionGameId[]
      let listOptions: ListPrintsOptions
      let only: Set<string> | null = null
      try {
        games = resolveGames(game)
        listOptions = { sets: parseSets(options.set), limit: parseLimit(options.limit) }
        if (options.prints) only = await readPrintIdList(options.prints)
      } catch (error) {
        fail(error)
      }

      const root = imageRoot(options.imageDir)
      console.log(`image root: ${root}${isExternalRoot(root) ? '  (external)' : '  (repo tree)'}`)

      let failures = 0
      for (const gameId of games) {
        const game = getGame(gameId)
        console.log(`\n${gameId} — ${game.source}`)
        try {
          const full = await loadOrBuildPrints(gameId, listOptions)
          let index = options.onlyNew ? onlyNew(full, await shippedDatabase(gameId)) : full
          if (only) {
            const wanted = only
            const listed = index.prints.filter((print) => wanted.has(print.printId))
            const absent = wanted.size - listed.length
            console.log(`  ${listed.length} of the ${wanted.size} listed prints${absent ? ` (${absent} not in this print list)` : ''}`)
            index = { ...index, prints: listed }
          }
          if (index.prints.length === 0) continue
          const report = progressReporter('downloaded', index.prints.length)
          const result = await downloadPrints({
            gameId,
            prints: index.prints,
            knownMissing: knownNoArt(gameId),
            requestIntervalMs: game.requestIntervalMs,
            concurrency: options.concurrency ? Number.parseInt(options.concurrency, 10) : game.concurrency,
            width: game.hashWidth,
            imageFormat: game.imageFormat,
            imageDir: options.imageDir,
            force: options.force,
            onProgress: report,
            // The summary and the failure list below are this command's job.
            quiet: true,
          })
          console.log(
            `  ${result.downloaded} downloaded, ${result.skipped} already present, ${result.failed} failed` +
              ` — ${formatBytes(result.bytes)} in ${formatDuration(result.elapsedMs)}`,
          )
          for (const failure of result.failures.slice(0, 10)) {
            console.error(`    ${failure.printId}: ${failure.error}`)
          }
          if (result.failures.length > 10) console.error(`    ... ${result.failures.length - 10} more`)
          if (result.failed > 0) failures += 1
        } catch (error) {
          failures += 1
          console.error(`  failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (failures > 0) process.exit(1)
    },
  )

program
  .command('hashes')
  .argument('<game>', `${RECOGNITION_GAME_IDS.join(' | ')} | all`)
  .option('--image-dir <path>', 'where the card art lives (default: as for `images`)')
  .option('--out <path>', 'output file for a single game (not valid with `all`)')
  .option('--out-dir <path>', 'write <path>/<game>/card_hashes_complete.json (env: RECOGNITION_OUTPUT_DIR)')
  .option('--set <codes>', 'comma-separated set codes to restrict to')
  .option('--limit <n>', 'stop after n prints (smoke runs)')
  .option('--concurrency <n>', 'parallel hash workers (CPU-bound; default 4)')
  .option('--only-new', 'hash only the prints the existing database lacks and merge them into it (an incremental update)')
  .description('Hash the downloaded art into a matcher database')
  .action(
    async (
      game: string,
      options: {
        imageDir?: string
        out?: string
        outDir?: string
        set?: string
        limit?: string
        concurrency?: string
        onlyNew?: boolean
      },
    ) => {
      let games: RecognitionGameId[]
      let listOptions: ListPrintsOptions
      try {
        games = resolveGames(game)
        listOptions = { sets: parseSets(options.set), limit: parseLimit(options.limit) }
      } catch (error) {
        fail(error)
      }
      // --out names one file; with several games every one would overwrite the
      // last, leaving a database silently belonging to whichever ran last.
      if (options.out && games.length > 1) {
        fail(`--out names a single file but '${game}' covers ${games.length} games. Use --out-dir instead.`)
      }

      const outputRoot = options.outDir ?? process.env.RECOGNITION_OUTPUT_DIR
      if (outputRoot) console.log(`output root: ${path.resolve(outputRoot)}`)

      let failures = 0
      for (const gameId of games) {
        const game = getGame(gameId)
        console.log(`\n${gameId}`)
        try {
          const full = await loadOrBuildPrints(gameId, listOptions)
          const shipped = options.onlyNew ? await shippedDatabase(gameId, outputRoot) : null
          if (options.onlyNew && !shipped) {
            throw new Error(`--only-new needs a shipped database to add to; none at ${packedDatabasePath(hashDatabasePath(gameId, outputRoot))}`)
          }
          const index = shipped ? onlyNew(full, shipped) : full
          if (shipped && index.prints.length === 0) continue
          const report = progressReporter('hashed', index.prints.length)
          const result = await hashPrints({
            gameId,
            prints: index.prints,
            hashMode: game.hashMode,
            crops: game.crops,
            imageDir: options.imageDir,
            imageFormat: game.imageFormat,
            concurrency: options.concurrency ? Number.parseInt(options.concurrency, 10) : undefined,
            onProgress: report,
          })
          if (result.hashed === 0 && shipped) {
            // --only-new: the new prints have no art on disk (the source does not serve it yet).
            console.log(`  nothing to add: none of the ${index.prints.length} new prints has art on disk`)
            continue
          }
          if (result.hashed === 0) {
            throw new Error(
              `no images hashed (${result.missing} missing on disk). Run: bun run recognition images ${gameId}`,
            )
          }
          // A partial database is still worth publishing — it is strictly more
          // than what was there — but the command must not report success, or
          // automation will treat a half-built corpus as a finished one.
          if (result.failed > 0) failures += 1
          const written = await writeHashDatabase(
            gameId,
            shipped ? mergeHashDatabases(shipped, result.database) : result.database,
            options.out ?? (outputRoot ? hashDatabasePath(gameId, outputRoot) : undefined),
          )
          console.log(
            `  ${result.hashed} hashed, ${result.missing} missing, ${result.failed} failed` +
              ` in ${formatDuration(result.elapsedMs)}`,
          )
          console.log(
            `  wrote ${written.path} — ${formatBytes(written.bytes)}` +
              ` (${Math.round(written.bytes / Math.max(1, written.cards))} B/card)`,
          )
          console.log(
            `  wrote ${written.packedPath} — ${formatBytes(written.packedBytes)}` +
              ` (${(written.bytes / Math.max(1, written.packedBytes)).toFixed(1)}x smaller; this is what the browser fetches)`,
          )
          for (const failure of result.failures.slice(0, 10)) {
            console.error(`    ${failure.printId}: ${failure.error}`)
          }
        } catch (error) {
          failures += 1
          console.error(`  failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (failures > 0) process.exit(1)
    },
  )

program
  .command('languages')
  .argument('<game>', `${RECOGNITION_GAME_IDS.join(' | ')} | all`)
  .option('--set <codes>', 'comma-separated set codes to restrict to')
  .option('--limit <n>', 'stop after n cards (smoke runs)')
  .option('--verbose', 'list every reference dropped as a copy of another language')
  .description('Build the card-language template database the scan engine reads')
  .action(async (game: string, options: { set?: string; limit?: string; verbose?: boolean }) => {
    let games: RecognitionGameId[]
    let listOptions: ListPrintsOptions
    try {
      games = resolveGames(game)
      listOptions = { sets: parseSets(options.set), limit: parseLimit(options.limit) }
    } catch (error) {
      fail(error)
    }

    let failures = 0
    for (const gameId of games) {
      console.log(`\n${gameId}`)
      const source = LANGUAGE_REFERENCE_SOURCES[gameId]
      if (!source) {
        console.log('  skipped: no per-language reference art for this game')
        continue
      }
      try {
        const references = await source(listOptions)
        const multilingual = references.filter((reference) => Object.keys(reference.scans).length > 1).length
        console.log(`  ${references.length} cards with reference scans, ${multilingual} in more than one language`)
        const report = progressReporter('templated', references.length)
        const result = await buildLanguageDatabase({ references, onProgress: report })
        if (result.cards === 0) throw new Error('no templates built')
        if (result.failures.length > 0) failures += 1

        const target = languageDatabasePath(gameId)
        await mkdir(path.dirname(target), { recursive: true })
        await writeLanguageDatabase(target, result.bytes)

        const droppedTotal = Object.values(result.droppedByLanguage).reduce((a, b) => a + b, 0)
        console.log(
          `  ${result.cards} cards, ${result.templates} templates, ${result.singleLanguage} single-language,` +
            ` ${droppedTotal} references dropped as copies` +
            (droppedTotal > 0
              ? ` (${Object.entries(result.droppedByLanguage)
                  .map(([language, count]) => `${language} ${count}`)
                  .join(', ')})`
              : '') +
            ` in ${formatDuration(result.elapsedMs)}`,
        )
        for (const [language, share] of Object.entries(result.copyShare)) {
          const percent = Math.round((100 * share.copies) / Math.max(1, share.references))
          const excluded = result.excludedLanguages.includes(language)
          console.log(
            `  ${language}: ${share.copies}/${share.references} references at copy level against English (${percent}%)` +
              (excluded ? ' — language dropped: this tree is not that language' : ''),
          )
        }
        console.log(
          `  wrote ${target} — ${formatBytes(result.bytes.byteLength)}` +
            ` (${Math.round(result.bytes.byteLength / Math.max(1, result.cards))} B/card; this is what the browser fetches)`,
        )
        if (options.verbose) {
          for (const drop of result.dropped) {
            console.log(`    ${drop.cardId}: ${drop.language} is a copy of ${drop.duplicateOf} (${drop.score.toFixed(3)})`)
          }
        }
        for (const failure of result.failures.slice(0, 10)) {
          console.error(`    ${failure.cardId}: ${failure.error}`)
        }
      } catch (error) {
        failures += 1
        console.error(`  failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (failures > 0) process.exit(1)
  })

program
  .command('status')
  .option('--image-dir <path>', 'image root to inspect')
  .option('--out-dir <path>', 'hash-database root to inspect (env: RECOGNITION_OUTPUT_DIR)')
  .description('Show the print index, downloaded image count and hash database for each game')
  .action(async (options: { imageDir?: string; outDir?: string }) => {
    const root = imageRoot(options.imageDir)
    console.log(`image root: ${root}${isExternalRoot(root) ? '  (external)' : '  (repo tree)'}`)
    console.log(`data root:  ${recognitionDir('lorcana').replace(/lorcana\/recognition$/, '<game>/recognition')}\n`)

    const rows: string[][] = [['game', 'prints', 'images', 'image bytes', 'hash db', 'packed', 'languages', 'built']]
    for (const gameId of RECOGNITION_GAME_IDS) {
      const index = await readPrintIndex(gameId).catch(() => null)
      const dir = gameImageDir(gameId, options.imageDir)
      let images = 0
      let bytes = 0
      if (existsSync(dir)) {
        const glob = new Bun.Glob('*.webp')
        for (const file of glob.scanSync({ cwd: dir, absolute: true })) {
          images += 1
          try {
            bytes += statSync(file).size
          } catch {
            // Raced with a concurrent download; the count is advisory.
          }
        }
      }
      const dbPath = hashDatabasePath(gameId, options.outDir)
      const dbSize = existsSync(dbPath) ? statSync(dbPath).size : 0
      const packedPath = packedDatabasePath(dbPath)
      const packedSize = existsSync(packedPath) ? statSync(packedPath).size : 0
      const languagesPath = languageDatabasePath(gameId)
      const languagesSize = existsSync(languagesPath) ? statSync(languagesPath).size : 0
      rows.push([
        gameId,
        index ? String(index.prints.length) : '-',
        images > 0 ? String(images) : gameId === 'lorcana' ? 'local' : '-',
        bytes > 0 ? formatBytes(bytes) : '-',
        dbSize > 0 ? formatBytes(dbSize) : '-',
        packedSize > 0 ? formatBytes(packedSize) : '-',
        languagesSize > 0 ? formatBytes(languagesSize) : '-',
        index?.builtAt?.slice(0, 19).replace('T', ' ') ?? '-',
      ])
    }

    const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? '').length)))
    for (const row of rows) {
      console.log(row.map((cell, column) => (cell ?? '').padEnd(widths[column] ?? 0)).join('  ').trimEnd())
    }
    console.log('\nNext: bun run recognition prints <game> | images <game> | hashes <game> | languages <game>')
  })

await program.parseAsync(process.argv)
