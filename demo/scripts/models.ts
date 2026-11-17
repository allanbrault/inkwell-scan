#!/usr/bin/env bun
/**
 * The released models: download, verify and install them where the demo (and
 * the benchmark, which drives the demo) reads them.
 *
 *   bun run models fetch                         every released model
 *   bun run models fetch --only riftbound        the recognizer Riftbound's bank needs (a game or a model id)
 *   bun run models fetch --detector              the card detector alone (with --only: added to it)
 *   bun run models fetch --dest <dir>            install elsewhere (default demo/public/models)
 *   bun run models fetch --from <dir>            install from a folder holding the release's archives
 *   bun run models fetch --force                 reinstall even when the files are already there
 *   bun run models list                          what the manifest holds, and what is installed
 *
 * models.json (the repository root) is the manifest: each model's release tag,
 * archive name, size and SHA-256, and the size and SHA-256 of every file in it.
 * An archive is downloaded from the repository's GitHub releases
 * (https://github.com/allanbrault/inkwell-scan/releases/download/<tag>/<asset>),
 * or read from --from / $INKWELL_MODELS_FROM, checked against the manifest,
 * and unpacked into <dest>/<model id>/. A model whose files are all present
 * with the right hashes is skipped. Nothing else is written, and an archive
 * holding anything but the files the manifest lists is refused.
 *
 * The detector is AGPL-3.0, the recognizers Apache-2.0: each directory carries
 * its LICENSE and a README.md (the model card). The recognizers also carry
 * weights.pt and recognizer.json, which recognizer/recog/bank.py --release reads
 * to build a game's bank from your own copy of the card art (see
 * recognizer/README.md). The banks themselves are not released.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export interface ModelFile {
  /** Relative to the model's directory. */
  path: string
  size: number
  sha256: string
}

export interface ReleasedModel {
  id: string
  kind: 'detector' | 'recognizer'
  /** SPDX id. */
  licence: string
  /** The GitHub release tag the archive is attached to. */
  release: string
  /** The archive's file name in that release (a .tar.gz holding `<dir>/...`). */
  asset: string
  sha256: string
  size: number
  /** The directory it unpacks to, under the destination: what the engine fetches as /models/<dir>/. */
  dir: string
  /** The games whose released bank recipe uses this model (recognizers). */
  games?: string[]
  files: ModelFile[]
}

/** How a game's bank is built from a released recognizer, and what it scored in the README benchmark. */
export interface BankRecipe {
  model: string
  accept: { tau: number; delta: number }
  grouping: 'art' | 'card' | 'name'
  cropMode?: 'quad' | 'box'
  rotationRetry?: boolean
  /** The README's suite v2 row for the game (percentages of scored faces; phantom names per frame). */
  benchmark?: Record<string, number | string>
}

export interface ModelManifest {
  /** https://github.com/<owner>/<repo>: archives are at <repository>/releases/download/<release>/<asset>. */
  repository: string
  models: ReleasedModel[]
  banks: Record<string, BankRecipe>
}

const REPO_ROOT = resolve(import.meta.dir, '../..')
export const MANIFEST_PATH = join(REPO_ROOT, 'models.json')
export const DEFAULT_DEST = join(REPO_ROOT, 'demo/public/models')

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export function loadManifest(path = MANIFEST_PATH): ModelManifest {
  return JSON.parse(readFileSync(path, 'utf8')) as ModelManifest
}

export function assetUrl(manifest: ModelManifest, model: ReleasedModel): string {
  return `${manifest.repository.replace(/\/$/, '')}/releases/download/${model.release}/${model.asset}`
}

/**
 * The models `--only` and `--detector` select: a token is a model id or a game
 * (the model its bank recipe names). Nothing selected means every model.
 */
export function selectModels(manifest: ModelManifest, only: string[], detector: boolean): ReleasedModel[] {
  const ids = new Set<string>()
  for (const token of only) {
    const byId = manifest.models.find((m) => m.id === token)
    const recipe = manifest.banks[token]
    if (byId) ids.add(byId.id)
    else if (recipe) ids.add(recipe.model)
    else {
      const known = [...manifest.models.map((m) => m.id), ...Object.keys(manifest.banks)].join(', ')
      throw new Error(`--only ${token}: not a released model or game (known: ${known})`)
    }
  }
  if (detector) for (const m of manifest.models) if (m.kind === 'detector') ids.add(m.id)
  return ids.size ? manifest.models.filter((m) => ids.has(m.id)) : manifest.models
}

/** Every file of the model present under dest with its size and hash. */
export function isInstalled(model: ReleasedModel, dest: string): boolean {
  return model.files.every((f) => {
    const file = join(dest, model.dir, f.path)
    if (!existsSync(file)) return false
    const bytes = readFileSync(file)
    return bytes.byteLength === f.size && sha256(bytes) === f.sha256
  })
}

/** The archive's bytes, from --from or the release; checked against the manifest. */
export async function readArchive(manifest: ModelManifest, model: ReleasedModel, from?: string): Promise<Uint8Array> {
  let bytes: Uint8Array
  let where: string
  if (from) {
    where = join(from, model.asset)
    if (!existsSync(where)) throw new Error(`${model.id}: no ${model.asset} in ${from}`)
    bytes = new Uint8Array(readFileSync(where))
  } else {
    where = assetUrl(manifest, model)
    const response = await fetch(where, { redirect: 'follow' })
    if (!response.ok) throw new Error(`${model.id}: ${response.status} ${response.statusText} for ${where}`)
    bytes = new Uint8Array(await response.arrayBuffer())
  }
  if (bytes.byteLength !== model.size || sha256(bytes) !== model.sha256) {
    throw new Error(`${model.id}: ${where} is not the released archive (size or SHA-256 differs from models.json)`)
  }
  return bytes
}

/** Unpack a verified archive into dest/<dir>/, refusing any entry the manifest does not list or whose hash differs. */
export async function unpack(model: ReleasedModel, archive: Uint8Array, dest: string): Promise<void> {
  const entries = await new Bun.Archive(archive).files()
  const expected = new Map(model.files.map((f) => [`${model.dir}/${f.path}`, f]))
  const contents = new Map<ModelFile, Uint8Array>()
  for (const [name, blob] of entries) {
    const file = expected.get(name.replace(/^\.\//, ''))
    if (!file) throw new Error(`${model.id}: unexpected entry ${JSON.stringify(name)} in ${model.asset}`)
    const bytes = new Uint8Array(await blob.arrayBuffer())
    if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256) {
      throw new Error(`${model.id}: ${name} in ${model.asset} does not match models.json`)
    }
    contents.set(file, bytes)
  }
  const missing = model.files.filter((f) => !contents.has(f))
  if (missing.length) throw new Error(`${model.id}: ${model.asset} lacks ${missing.map((f) => f.path).join(', ')}`)
  for (const [file, bytes] of contents) {
    const target = join(dest, model.dir, file.path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(`${target}.partial`, bytes)
    renameSync(`${target}.partial`, target)
  }
}

export interface FetchOptions {
  only?: string[]
  detector?: boolean
  dest?: string
  from?: string
  force?: boolean
  log?: (line: string) => void
}

/** Install the selected models; returns what was installed and what was already there. */
export async function fetchModels(manifest: ModelManifest, options: FetchOptions = {}) {
  const dest = resolve(options.dest ?? DEFAULT_DEST)
  const log = options.log ?? console.log
  const installed: string[] = []
  const skipped: string[] = []
  for (const model of selectModels(manifest, options.only ?? [], options.detector ?? false)) {
    if (!options.force && isInstalled(model, dest)) {
      log(`${model.id}: already installed and verified`)
      skipped.push(model.id)
      continue
    }
    log(`${model.id}: ${options.from ? `reading ${model.asset}` : `downloading ${assetUrl(manifest, model)}`} (${(model.size / 1e6).toFixed(1)} MB)`)
    await unpack(model, await readArchive(manifest, model, options.from), dest)
    log(`${model.id}: installed in ${join(dest, model.dir)} (${model.licence})`)
    installed.push(model.id)
  }
  return { dest, installed, skipped }
}

function usage(code: number): never {
  console.log(readFileSync(import.meta.path, 'utf8').split('\n').slice(5, 12).map((l) => l.replace(/^ \* ?/, '')).join('\n'))
  process.exit(code)
}

async function main(argv: string[]) {
  const value = (name: string) => {
    const i = argv.indexOf(name)
    if (i < 0) return undefined
    const v = argv[i + 1]
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`)
    return v
  }
  const [command] = argv.filter((a, i) => !a.startsWith('--') && !['--only', '--dest', '--from'].includes(argv[i - 1] ?? ''))
  if (argv.includes('--help') || argv.includes('-h')) usage(0)
  if (!command) usage(1)
  const manifest = loadManifest()
  const dest = resolve(value('--dest') ?? DEFAULT_DEST)

  if (command === 'list' || command === 'status') {
    for (const m of manifest.models) {
      const games = m.games?.length ? `  games: ${m.games.join(', ')}` : ''
      const state = isInstalled(m, dest) ? 'installed' : 'not installed'
      console.log(`${m.id.padEnd(32)} ${m.kind.padEnd(10)} ${m.licence.padEnd(14)} ${(m.size / 1e6).toFixed(1).padStart(5)} MB  ${m.release}  ${state}${games}`)
    }
    console.log(`\ndestination: ${dest}`)
    return
  }
  if (command !== 'fetch') usage(1)

  const only = (value('--only') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const { installed, skipped } = await fetchModels(manifest, {
    only,
    detector: argv.includes('--detector'),
    dest,
    from: value('--from') ?? process.env.INKWELL_MODELS_FROM,
    force: argv.includes('--force'),
  })
  console.log(`\n${installed.length} installed, ${skipped.length} already there, in ${dest}`)
  const recognizers = manifest.models.filter((m) => m.kind === 'recognizer' && [...installed, ...skipped].includes(m.id))
  if (recognizers.length) {
    console.log('\nA recognizer needs its game\'s bank, built from your copy of the art (recognizer/README.md, "A bank from a released model"):')
    for (const m of recognizers) for (const game of m.games ?? []) {
      console.log(`  ${game}:  cd recognizer && recog/.venv/bin/python recog/index.py --game ${game} && recog/.venv/bin/python recog/bank.py --game ${game} --release ${relative(join(REPO_ROOT, 'recognizer'), join(dest, m.dir))}`)
    }
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
