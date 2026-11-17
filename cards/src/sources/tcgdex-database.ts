/**
 * TCGdex's open card database (github.com/tcgdex/cards-database, MIT), read
 * out of its GitHub tarball: one ~15 MB request for every card and set file,
 * cached in data/pokemon/raw/ for a day.
 *
 * The card files are TypeScript object literals. They are read with the small
 * literal parser below, never executed. Each card file records its printings
 * (`variants[]`: reverse holo, Poké Ball pattern, stamps, 1st edition...),
 * which is what the printings build (src/printings/pokemon.ts) needs; the
 * GraphQL API the catalog fetch uses (./pokemon.ts) does not expose them.
 *
 * Pure above the `Network` heading.
 */
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fetchBytes, fileAgeMs, formatBytes, formatDuration, step, warn, writeAtomic } from '../fetch'
import { catalogRawDir } from '../paths'

// ---------------------------------------------------------------------------
// A tiny object-literal reader for the database's .ts files
// ---------------------------------------------------------------------------

/** A parsed literal value; an identifier (`set: Set`) reads as `{ $ref }`. */
export type Literal = string | number | boolean | null | undefined | { $ref: string } | Literal[] | { [key: string]: Literal }

class LiteralReader {
  private index: number

  constructor(
    private readonly src: string,
    start: number,
  ) {
    this.index = start
  }

  private skip(): void {
    const src = this.src
    for (;;) {
      const char = src[this.index]
      if (char === undefined) return
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === ',') {
        this.index += 1
      } else if (char === '/' && src[this.index + 1] === '/') {
        const end = src.indexOf('\n', this.index)
        this.index = end === -1 ? src.length : end
      } else if (char === '/' && src[this.index + 1] === '*') {
        const end = src.indexOf('*/', this.index + 2)
        this.index = end === -1 ? src.length : end + 2
      } else {
        return
      }
    }
  }

  value(): Literal {
    this.skip()
    const char = this.src[this.index]
    if (char === '{') return this.object()
    if (char === '[') return this.array()
    if (char === '"' || char === "'" || char === '`') {
      // "a" + "b": a few long effect texts are split across lines.
      let text = this.string()
      for (;;) {
        this.skip()
        if (this.src[this.index] !== '+') return text
        this.index += 1
        const next = this.value()
        text += typeof next === 'string' ? next : ''
      }
    }
    const match = /^(-?\d+(?:\.\d+)?|[A-Za-z_$][\w$.]*)/.exec(this.src.slice(this.index, this.index + 200))
    if (!match) throw new Error(`unexpected ${JSON.stringify(char)} at ${this.index}`)
    this.index += match[0].length
    const token = match[0]
    if (/^-?\d/.test(token)) return Number(token)
    if (token === 'true') return true
    if (token === 'false') return false
    if (token === 'null') return null
    if (token === 'undefined') return undefined
    return { $ref: token }
  }

  private string(): string {
    const quote = this.src[this.index]!
    let out = ''
    this.index += 1
    for (;;) {
      const char = this.src[this.index]
      if (char === undefined) throw new Error('unterminated string')
      this.index += 1
      if (char === quote) return out
      if (char === '\\') {
        const next = this.src[this.index] ?? ''
        this.index += 1
        if (next === 'n') out += '\n'
        else if (next === 't') out += '\t'
        else if (next === 'u') {
          out += String.fromCharCode(Number.parseInt(this.src.slice(this.index, this.index + 4), 16))
          this.index += 4
        } else out += next
      } else {
        out += char
      }
    }
  }

  private array(): Literal[] {
    const out: Literal[] = []
    this.index += 1
    for (;;) {
      this.skip()
      if (this.src[this.index] === ']') {
        this.index += 1
        return out
      }
      if (this.index >= this.src.length) throw new Error('unterminated array')
      out.push(this.value())
    }
  }

  private object(): { [key: string]: Literal } {
    const out: { [key: string]: Literal } = {}
    this.index += 1
    for (;;) {
      this.skip()
      const char = this.src[this.index]
      if (char === '}') {
        this.index += 1
        return out
      }
      if (char === undefined) throw new Error('unterminated object')
      let key: string
      if (char === '"' || char === "'") key = this.string()
      else {
        const match = /^[A-Za-z_$][\w$-]*/.exec(this.src.slice(this.index, this.index + 100))
        if (!match) throw new Error(`bad key at ${this.index}`)
        key = match[0]
        this.index += key.length
      }
      this.skip()
      if (this.src[this.index] === ':') {
        this.index += 1
        out[key] = this.value()
      } else {
        // Shorthand property (`{ set }`).
        out[key] = { $ref: key }
      }
    }
  }
}

/**
 * The object literal a database file exports: the first `{` after the
 * `const <name>: <Type> = ` declaration. Throws on a file it cannot read.
 */
export function readExportedLiteral(src: string): { [key: string]: Literal } {
  const declaration = /\bconst\s+[\w$]+\s*(?::\s*[\w$.<>]+)?\s*=\s*\{/.exec(src)
  if (!declaration) throw new Error('no exported object literal')
  const value = new LiteralReader(src, declaration.index + declaration[0].length - 1).value()
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object literal')
  return value as { [key: string]: Literal }
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

export interface TcgdexDatabaseFile {
  /** Path relative to the database's `data/` directory: `Serie/Set.ts` or `Serie/Set/<localId>.ts`. */
  path: string
  text: string
}

/**
 * The international half of the database (`data/`, not `data-asia/`) ->
 * every card file's literal, keyed by card id, plus each set's literal. A
 * card's id is `<set id>-<file name>`, exactly how TCGdex builds the ids our
 * catalog uses. Unreadable files are counted, not fatal. Shared by the printings
 * build (src/printings/pokemon.ts) and anything else that reads the database.
 */
export function readTcgdexDatabase(files: Iterable<TcgdexDatabaseFile>): {
  cards: Map<string, { [key: string]: Literal }>
  sets: Map<string, { [key: string]: Literal }>
  errors: string[]
} {
  const setFiles = new Map<string, string>()
  const cardFiles: TcgdexDatabaseFile[] = []
  for (const file of files) {
    if (!file.path.endsWith('.ts')) continue
    const parts = file.path.split('/')
    if (parts.length === 2) setFiles.set(file.path.slice(0, -3), file.text)
    else if (parts.length === 3) cardFiles.push(file)
  }

  const errors: string[] = []
  const sets = new Map<string, { [key: string]: Literal }>()
  const setIdByDir = new Map<string, string>()
  for (const [dir, text] of setFiles) {
    try {
      const literal = readExportedLiteral(text)
      if (typeof literal.id !== 'string') continue
      setIdByDir.set(dir, literal.id)
      sets.set(literal.id, literal)
    } catch (error) {
      errors.push(`${dir}.ts: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const cards = new Map<string, { [key: string]: Literal }>()
  for (const file of cardFiles) {
    const slash = file.path.lastIndexOf('/')
    const setId = setIdByDir.get(file.path.slice(0, slash))
    if (!setId) continue
    const localId = file.path.slice(slash + 1, -3)
    try {
      cards.set(`${setId}-${localId}`, readExportedLiteral(file.text))
    } catch (error) {
      errors.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { cards, sets, errors }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

const CARDS_DATABASE_TARBALL = 'https://codeload.github.com/tcgdex/cards-database/tar.gz/refs/heads/master'
/** The database changes a few times a week; a day-old copy is fine. */
const DATABASE_MAX_AGE_MS = 24 * 60 * 60 * 1000

function cString(bytes: Uint8Array, start: number, length: number): string {
  const slice = bytes.subarray(start, start + length)
  const end = slice.indexOf(0)
  return new TextDecoder().decode(end === -1 ? slice : slice.subarray(0, end))
}

/** The regular files of a (ustar / pax) tar archive. */
export function* readTar(bytes: Uint8Array): Generator<{ path: string; data: Uint8Array }> {
  let offset = 0
  let longPath: string | null = null
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) return
    const name = cString(header, 0, 100)
    const size = Number.parseInt(cString(header, 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(header[156] ?? 0)
    const prefix = cString(header, 345, 155)
    const start = offset + 512
    const data = bytes.subarray(start, start + size)
    offset = start + Math.ceil(size / 512) * 512
    if (type === 'x') {
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(data))
      longPath = match?.[1] ?? null
      continue
    }
    if (type === 'L') {
      longPath = cString(data, 0, size)
      continue
    }
    if (type === 'g') continue
    const filePath = longPath ?? (prefix ? `${prefix}/${name}` : name)
    longPath = null
    if (type === '0' || type === '\0') yield { path: filePath, data }
  }
}

/** The database's `data/` card and set files out of the GitHub tarball. */
export function tcgdexFilesFromTarball(gzipped: Uint8Array): TcgdexDatabaseFile[] {
  const files: TcgdexDatabaseFile[] = []
  const decoder = new TextDecoder()
  for (const entry of readTar(gunzipSync(gzipped))) {
    // "cards-database-master/data/Scarlet & Violet/151/199.ts"
    const match = /^[^/]+\/data\/(.+\.ts)$/.exec(entry.path)
    if (match) files.push({ path: match[1]!, text: decoder.decode(entry.data) })
  }
  return files
}

/**
 * The cards-database tarball's `data/` files, cached in data/pokemon/raw/ for
 * a day. Offline, a stale copy is used; with no copy at all, null.
 */
export async function fetchTcgdexDatabaseFiles({ force = false } = {}): Promise<TcgdexDatabaseFile[] | null> {
  const file = path.join(catalogRawDir('pokemon'), 'tcgdex-cards-database.tar.gz')
  const age = await fileAgeMs(file)
  if (force || age === null || age >= DATABASE_MAX_AGE_MS) {
    try {
      const started = Date.now()
      const bytes = await fetchBytes(CARDS_DATABASE_TARBALL, { label: 'tcgdex cards-database tarball', timeoutMs: 300_000 })
      await mkdir(path.dirname(file), { recursive: true })
      await writeAtomic(file, bytes)
      step(`downloaded tcgdex cards-database: ${formatBytes(bytes.byteLength)} in ${formatDuration(Date.now() - started)}`)
    } catch (error) {
      warn(`tcgdex cards-database: ${error instanceof Error ? error.message : String(error)}`)
      if (age === null) return null
    }
  } else {
    step(`reusing tcgdex cards-database (${formatDuration(age)} old)`)
  }
  return tcgdexFilesFromTarball(new Uint8Array(await readFile(file)))
}
