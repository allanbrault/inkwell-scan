/**
 * The card-embedding bank ("IWEB") and its matcher.
 *
 * The bank is what the learned recognizer matches against: one unit-length
 * embedding per print, built offline (`bank.py`) from reference card images.
 * The writer is the offline tools' `bankio.py` (not part of this package),
 * whose header spells the layout out in full; this reader (and the native
 * ports' readers) must agree with it byte for byte. Format version 2, in short:
 *
 *   offset  size  field
 *   0       4     magic, the ASCII bytes "IWEB"
 *   4       2     format version (uint16 LE) = 2
 *   6       1     dtype: 1 = float16, 2 = int8 + a float32 scale per row
 *   7       1     reserved
 *   8       4     dim (uint32 LE)
 *   12      4     count (uint32 LE)
 *   16      4     metadata length in bytes (uint32 LE)
 *   20      4     tables length in bytes (uint32 LE)
 *   24      8     reserved
 *   32      n     UTF-8 JSON: gameId, accept {tau, delta}, model, cropMode, ...
 *   ...           zero padding to a multiple of 16
 *   ...           tables: printIds, cardIds (string columns), groups, artGroups
 *                 (integer columns); see bankio.py for their encoding
 *   ...           zero padding to a multiple of 16
 *   ...           float16: count x dim float16 LE. int8: count float32 LE
 *                 scales, then count x dim int8; row = int8 values x scale,
 *                 unit length by construction
 *
 * Version 1 has no tables (bytes 20-31 reserved; printIds, cardIds, groups and
 * artGroups are metadata keys) and float16 vectors only. It is still read, and
 * `encodeEmbeddingBankV1` writes it for the readers that predate version 2:
 * older shipped clients fetch `/<game>/card_embeddings.bin` and reject
 * anything else, so a host publishes a version 1 copy under that name and
 * the version 2 file as `card_embeddings.v2.bin` (game-assets.ts
 * `getCardEmbeddingBankPath`).
 *
 * A match is the row with the highest cosine similarity. Its margin is that
 * score minus the best score of any row in a DIFFERENT identity group (a
 * reprint never competes with its original), and it is shown only when
 * score >= tau and margin >= delta: a lookalike makes the matcher abstain
 * instead of guess. The runtime embeds the card and its 180-degree rotation
 * (the detector's corner order is geometric) and keeps the better match.
 *
 * What a group is, is the bank's business (`grouping` in the metadata says how
 * bank.py built it): one picture (`art`), or every print sharing a name
 * (`name`), where an alternate art of the same card no longer eats the margin.
 * The answer is always the best ROW, so with name-level groups the print shown
 * is still the nearest artwork. `artGroups`, when present, keeps the
 * same-picture groups for the callers that mean "the same picture" (a set
 * filter, a registration cooldown).
 *
 * Two optional metadata fields choose how the runtime cuts the card for the
 * model, so a bank calibrated on one crop is always read with that crop:
 *
 *   cropMode       'quad' (absent: today's) warp the detection's four corners
 *                  upright; 'box' cut its axis-aligned box and squash it to the
 *                  card (embedding-crop.ts), no quad needed, no occluder paint.
 *   rotationRetry  true: when the upright look (and its 180) is not accepted,
 *                  embed the two quarter turns too and let all four compete
 *                  (chooseLook). Absent / false: upright and 180 only.
 *
 * Both are plain metadata keys: bankio.py `write_bank` writes whatever
 * `Bank.meta` holds, so no writer change is needed. A value this reader does
 * not know is an error, never a silent fallback to another crop.
 *
 * A third optional key tunes the scanners' per-track vote (scan-engine/vote.ts)
 * rather than the match:
 *
 *   confirm        {sureTau, sureReads, weakReads}: the FIRST name of a tracked
 *                  card needs a run of consecutive agreeing accepted reads,
 *                  `sureReads` long when every read in it scored >= sureTau,
 *                  else `weakReads`; a rejected read starts the run over.
 *                  Absent: the first accepted read names the card at once.
 *                  Other keys in it (`source`) are provenance and ignored.
 *                  Unlike the crop keys, a rule this reader cannot read is
 *                  ignored, not an error: without it the vote is the one every
 *                  client ran before the key existed, so an installed client
 *                  keeps loading a bank whose rule grew a shape it predates.
 *
 * A fourth optional key drives "which printing is it?" (print-choice.ts):
 *
 *   printChoice    {delta, minReads?, source?}: when a track's reads leave
 *                  several prints of one same-picture group (`artGroups`)
 *                  within `delta` of the best mean score (after at least
 *                  `minReads` reads, default 1), the scanner asks which
 *                  printing it is instead of naming the print preference's
 *                  pick. Absent: the feature is inactive for the game (the
 *                  pick is named, as before), unless the user asks to always
 *                  be asked. Lenient like `confirm`: a value this reader
 *                  cannot read is ignored (embeddingPrintChoice), never an
 *                  error; `source` is provenance.
 *
 * A fifth optional key drives the precise check that follows (print-check.ts):
 *
 *   printCheck     {scorer: "ncc-luma", zone: "setNumber", alpha, bSet, qmin,
 *                  gmin, minTiles?, autoGuard, pStar, autoLayouts?, tempered?,
 *                  pGuess?, unconfirmedCap?, pAuto?, autoMargin?, source?}:
 *                  the fitted constants that turn the photo's set-number
 *                  evidence and the recognizer's scores into a probability per
 *                  printing, and when the scanner may file one by itself.
 *                  Absent: the check is off for the game (the user chooses).
 *                  Lenient like `printChoice` (embeddingPrintCheck).
 *
 * The native ports' readers (EmbeddingBank.swift `printChoice`,
 * EmbeddingBank.kt `printChoice`) parse it with the same rule, pinned by the
 * shared fixture's `meta` cases.
 *
 * With peers asked for (`matchLook` / `matchEmbedding` `peers`), a match also
 * carries `artPeers`: every print of the matched row's same-picture group
 * (`artGroups`, else `groups`), one per print (its best row), scored on the
 * look that won. They are what a track's print tally is fed with.
 *
 * Dependency-free and DOM-free, like hash-db-binary.ts: a worker and a test
 * runner import the same definition.
 */

import { artPeersFromScores, parsePrintChoiceRule, rowsByGroup, type PrintCandidate, type PrintChoiceRule } from './print-choice'
import { parsePrintCheckRule, type PrintCheckRule } from './print-check/model'

export const EMBEDDING_BANK_MAGIC = 'IWEB'
export const EMBEDDING_BANK_VERSION = 2
const DTYPE_F16 = 1
const DTYPE_I8 = 2
const HEADER_BYTES = 32

export type EmbeddingCropMode = 'quad' | 'box'

export interface EmbeddingBankMeta {
  gameId?: string
  accept?: { tau: number; delta: number }
  model?: Record<string, unknown>
  builtAt?: string
  views?: number
  /** How the runtime cuts the card (absent: 'quad'). See the header. */
  cropMode?: EmbeddingCropMode
  /** Try the two quarter turns when the upright look is not accepted (absent: false). */
  rotationRetry?: boolean
  /** Same-picture group per row, when `groups` is coarser (bank.py `--grouping`). */
  artGroups?: number[]
  /** The vote's score-tiered first-name rule, as written (read it with embeddingConfirm). See the header. */
  confirm?: unknown
  /** The "which printing" near-tie rule, as written (read it with embeddingPrintChoice). See the header. */
  printChoice?: unknown
  /** The precise check's rule, as written (read it with embeddingPrintCheck). See the header. */
  printCheck?: unknown
  [key: string]: unknown
}

/** The bank's first-name rule for the scanners' vote (`confirm` in the metadata). */
export interface EmbeddingConfirm {
  /** A read scoring at least this is a sure one. */
  sureTau: number
  /** Agreeing reads in a row that name a card when every one of them is sure. */
  sureReads: number
  /** Agreeing reads in a row that name a card when any one of them is not. */
  weakReads: number
}

/** Whether `value` is a usable confirm rule (extra keys allowed). */
export function isEmbeddingConfirm(value: unknown): value is EmbeddingConfirm {
  if (typeof value !== 'object' || value === null) return false
  const { sureTau, sureReads, weakReads } = value as Record<string, unknown>
  const reads = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 1
  return typeof sureTau === 'number' && Number.isFinite(sureTau) && reads(sureReads) && reads(weakReads)
}

export interface EmbeddingBank {
  dim: number
  count: number
  /** count x dim, row-major, unit-length rows. */
  vectors: Float32Array
  printIds: string[]
  cardIds: string[]
  /** Identity group per row: rows with the same group are the same picture. */
  groups: Int32Array
  meta: EmbeddingBankMeta
}

export interface EmbeddingMatch {
  row: number
  printId: string
  cardId: string
  score: number
  margin: number
  /** True when the 180-degree rotation of the query matched better. */
  rotated: boolean
  /** Quarter turns counter-clockwise of the look that matched (0 upright, 2 the 180, 1 and 3 the retry's turns). */
  quarterTurns: number
  accepted: boolean
  /**
   * Only when peers were asked for: the prints of the matched row's
   * same-picture group, one per print, scored on this look (print-choice.ts
   * `artPeersFromScores`). Kept as is by `preferredPrint`.
   */
  artPeers?: PrintCandidate[]
}

function halfToFloat(h: number): number {
  const sign = h & 0x8000 ? -1 : 1
  const exp = (h >> 10) & 0x1f
  const frac = h & 0x3ff
  if (exp === 0) return sign * frac * 2 ** -24
  if (exp === 0x1f) return frac ? NaN : sign * Infinity
  return sign * (1 + frac / 1024) * 2 ** (exp - 15)
}

const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)

/** float -> IEEE half, round to nearest even (numpy's astype('<f2')). */
function floatToHalf(value: number): number {
  f32[0] = value
  const x = u32[0]!
  const sign = (x >>> 16) & 0x8000
  const exp = (x >>> 23) & 0xff
  const mant = x & 0x7fffff
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0)
  const e = exp - 127 + 15
  if (e >= 0x1f) return sign | 0x7c00
  if (e <= 0) {
    if (e < -10) return sign
    const m = mant | 0x800000
    const shift = 14 - e
    const half = m >>> shift
    const rest = m & ((1 << shift) - 1)
    const mid = 1 << (shift - 1)
    return sign | (half + (rest > mid || (rest === mid && half & 1) ? 1 : 0))
  }
  const half = (e << 10) | (mant >>> 13)
  const rest = mant & 0x1fff
  return sign | (half + (rest > 0x1000 || (rest === 0x1000 && half & 1) ? 1 : 0))
}

const pad16 = (n: number) => (16 - (n % 16)) % 16

/** Reads the tables of a version 2 bank (bankio.py `_string_column`, `_int_column`). */
class TableReader {
  at: number
  constructor(private bytes: Uint8Array, private view: DataView, at: number, private end: number) {
    this.at = at
  }

  private take(n: number): number {
    if (this.at + n > this.end) throw new Error('embedding bank is truncated')
    const at = this.at
    this.at += n
    return at
  }

  strings(count: number, printIds?: string[]): string[] {
    const at = this.take(8)
    const kind = this.bytes[at]!
    const form = this.bytes[at + 1]!
    const index = this.bytes[at + 2]!
    const entries = this.view.getUint32(at + 4, true)
    if (kind === 0) {
      if (!printIds) throw new Error('embedding bank printIds cannot refer to themselves')
      return printIds
    }
    if (kind !== 1 || (form !== 0 && form !== 1) || (index !== 0 && index !== 2 && index !== 4)) {
      throw new Error(`unsupported embedding bank string column ${kind}/${form}/${index}`)
    }
    const decoder = new TextDecoder()
    const pool = new Array<string>(entries)
    for (let i = 0; i < entries; i += 1) {
      let head = ''
      if (form === 1) {
        const u = this.take(16)
        let hex = ''
        for (let j = 0; j < 16; j += 1) hex += this.bytes[u + j]!.toString(16).padStart(2, '0')
        head = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
      }
      const length = this.bytes[this.take(1)]!
      pool[i] = length ? head + decoder.decode(this.bytes.subarray(this.take(length), this.at)) : head
    }
    if (index === 0) {
      if (entries !== count) throw new Error('embedding bank metadata does not match its row count')
      return pool
    }
    const start = this.take(count * index)
    const out = new Array<string>(count)
    for (let r = 0; r < count; r += 1) {
      const i = index === 2 ? this.view.getUint16(start + r * 2, true) : this.view.getUint32(start + r * 4, true)
      const id = pool[i]
      if (id === undefined) throw new Error('embedding bank string index out of range')
      out[r] = id
    }
    return out
  }

  ints(count: number): Int32Array | undefined {
    const width = this.bytes[this.take(4)]!
    if (width === 0) return undefined
    if (width !== 2 && width !== 4) throw new Error(`unsupported embedding bank integer column width ${width}`)
    const start = this.take(count * width)
    const out = new Int32Array(count)
    for (let r = 0; r < count; r += 1) {
      out[r] = width === 2 ? this.view.getUint16(start + r * 2, true) : this.view.getInt32(start + r * 4, true)
    }
    return out
  }
}

/** A bank without its vectors: what a server needs to answer "which card is this print". */
export type EmbeddingBankIndex = Omit<EmbeddingBank, 'vectors'> & {
  dtype: number
  /** Byte offset of the vector section. */
  vectorsStart: number
}

/** Header, metadata and per-row tables of a bank (either version), without decoding the vectors. */
export function decodeEmbeddingBankIndex(input: ArrayBuffer | Uint8Array): EmbeddingBankIndex {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < HEADER_BYTES) throw new Error('embedding bank is truncated')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)
  if (magic !== EMBEDDING_BANK_MAGIC) throw new Error('not an embedding bank (bad magic)')
  const version = view.getUint16(4, true)
  const dtype = view.getUint8(6)
  if (!((version === 1 && dtype === DTYPE_F16) || (version === 2 && (dtype === DTYPE_F16 || dtype === DTYPE_I8)))) {
    throw new Error(`unsupported embedding bank version ${version} / dtype ${dtype}`)
  }
  const dim = view.getUint32(8, true)
  const count = view.getUint32(12, true)
  const metaLength = view.getUint32(16, true)
  if (HEADER_BYTES + metaLength > bytes.byteLength) throw new Error('embedding bank is truncated')
  const metaJson = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_BYTES, HEADER_BYTES + metaLength))) as EmbeddingBankMeta & {
    printIds?: string[]; cardIds?: string[]; groups?: number[]
  }
  let start = HEADER_BYTES + metaLength
  start += pad16(start)
  let printIds: string[]
  let cardIds: string[]
  let groups: Int32Array
  let meta: EmbeddingBankMeta
  if (version === 1) {
    const { printIds: p, cardIds: c, groups: g, ...rest } = metaJson
    if (!p || !c || !g || p.length !== count || c.length !== count || g.length !== count) {
      throw new Error('embedding bank metadata does not match its row count')
    }
    printIds = p
    cardIds = c
    groups = Int32Array.from(g)
    meta = rest
  } else {
    const tablesLength = view.getUint32(20, true)
    const tables = new TableReader(bytes, view, start, Math.min(start + tablesLength, bytes.byteLength))
    printIds = tables.strings(count)
    cardIds = tables.strings(count, printIds)
    const g = tables.ints(count)
    const art = tables.ints(count)
    if (!g || tables.at !== start + tablesLength) throw new Error('embedding bank tables are malformed')
    groups = g
    meta = metaJson
    if (art) meta.artGroups = Array.from(art)
    start += tablesLength
    start += pad16(start)
  }
  if (meta.cropMode !== undefined && meta.cropMode !== 'quad' && meta.cropMode !== 'box') {
    throw new Error(`unsupported embedding bank cropMode ${JSON.stringify(meta.cropMode)}`)
  }
  if (meta.rotationRetry !== undefined && typeof meta.rotationRetry !== 'boolean') {
    throw new Error('embedding bank rotationRetry must be true or false')
  }
  if (meta.artGroups !== undefined && (!Array.isArray(meta.artGroups) || meta.artGroups.length !== count)) {
    throw new Error('embedding bank artGroups does not match its row count')
  }
  return { dim, count, printIds, cardIds, groups, meta, dtype, vectorsStart: start }
}

export function decodeEmbeddingBank(input: ArrayBuffer | Uint8Array): EmbeddingBank {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const { dtype, vectorsStart: start, ...index } = decodeEmbeddingBankIndex(bytes)
  const { count, dim } = index
  const n = count * dim
  const vectors = new Float32Array(n)
  if (dtype === DTYPE_F16) {
    if (start + n * 2 > bytes.byteLength) throw new Error('embedding bank is truncated')
    for (let i = 0; i < n; i += 1) vectors[i] = halfToFloat(view.getUint16(start + i * 2, true))
  } else {
    if (start + count * 4 + n > bytes.byteLength) throw new Error('embedding bank is truncated')
    const q = new Int8Array(bytes.buffer, bytes.byteOffset + start + count * 4, n)
    for (let r = 0; r < count; r += 1) {
      const scale = view.getFloat32(start + r * 4, true)
      const o = r * dim
      for (let d = 0; d < dim; d += 1) vectors[o + d] = q[o + d]! * scale
    }
  }
  return { ...index, vectors }
}

/**
 * A bank as a version 1 file (float16, the tables in the metadata), for the
 * readers that predate version 2. The vectors round to float16, so a bank read
 * from int8 comes back with the same values to within float16's precision.
 */
export function encodeEmbeddingBankV1(bank: EmbeddingBank): Uint8Array {
  const meta = { ...bank.meta, printIds: bank.printIds, cardIds: bank.cardIds, groups: Array.from(bank.groups) }
  const blob = new TextEncoder().encode(JSON.stringify(meta))
  const start = HEADER_BYTES + blob.byteLength + pad16(HEADER_BYTES + blob.byteLength)
  const out = new Uint8Array(start + bank.count * bank.dim * 2)
  const view = new DataView(out.buffer)
  out.set([0x49, 0x57, 0x45, 0x42])
  view.setUint16(4, 1, true)
  view.setUint8(6, DTYPE_F16)
  view.setUint32(8, bank.dim, true)
  view.setUint32(12, bank.count, true)
  view.setUint32(16, blob.byteLength, true)
  out.set(blob, HEADER_BYTES)
  for (let i = 0; i < bank.vectors.length; i += 1) view.setUint16(start + i * 2, floatToHalf(bank.vectors[i]!), true)
  return out
}

/** How the runtime cuts a card for this bank (absent: 'quad'). */
export function embeddingCropMode(bank: EmbeddingBank): EmbeddingCropMode {
  return bank.meta.cropMode === 'box' ? 'box' : 'quad'
}

/** Whether this bank asks for the quarter-turn retry (absent: no). */
export function embeddingRotationRetry(bank: EmbeddingBank): boolean {
  return bank.meta.rotationRetry === true
}

/** The bank's first-name rule for the vote, or null (none, or one this reader cannot read: the first accepted read names the card). */
export function embeddingConfirm(bank: Pick<EmbeddingBank, 'meta'>): EmbeddingConfirm | null {
  const { confirm } = bank.meta
  return isEmbeddingConfirm(confirm) ? { sureTau: confirm.sureTau, sureReads: confirm.sureReads, weakReads: confirm.weakReads } : null
}

/** The bank's "which printing" near-tie rule, or null (none, or one this reader cannot read: the feature is inactive for the game). */
export function embeddingPrintChoice(bank: Pick<EmbeddingBank, 'meta'>): PrintChoiceRule | null {
  return parsePrintChoiceRule(bank.meta.printChoice)
}

/** The bank's precise-check rule (`printCheck`), or null (none, or one this reader cannot read: the check is off for the game). */
export function embeddingPrintCheck(bank: Pick<EmbeddingBank, 'meta'>): PrintCheckRule | null {
  return parsePrintCheckRule(bank.meta.printCheck)
}

/** The same-picture group of a bank row (`artGroups`, else `groups`), what the vote's first-name run agrees on. */
export function embeddingArtGroup(bank: EmbeddingBank, row: number): number {
  return bank.meta.artGroups?.[row] ?? bank.groups[row]!
}

/** Best row and its margin over the best row of a different group, for one query. */
function bestWithMargin(bank: EmbeddingBank, query: Float32Array): { row: number; score: number; margin: number; scores: Float32Array } {
  const { dim, count, vectors, groups } = bank
  const scores = new Float32Array(count)
  let row = -1
  let score = -Infinity
  for (let r = 0; r < count; r += 1) {
    let s = 0
    const o = r * dim
    for (let d = 0; d < dim; d += 1) s += vectors[o + d]! * query[d]!
    scores[r] = s
    if (s > score) { score = s; row = r }
  }
  let other = -1
  const g = groups[row]
  for (let r = 0; r < count; r += 1) if (groups[r] !== g && scores[r]! > other) other = scores[r]!
  return { row, score, margin: score - other, scores }
}

/** The prints of `row`'s same-picture group (`artGroups`, else `groups`), scored by `scores` (one per row). */
function artPeers(bank: EmbeddingBank, row: number, scores: Float32Array): PrintCandidate[] {
  const artGroups = bank.meta.artGroups ?? bank.groups
  const rows = rowsByGroup(bank, artGroups).get(artGroups[row]!) ?? [row]
  return artPeersFromScores({ printIds: bank.printIds, cardIds: bank.cardIds, artGroups }, row, scores, null, rows)
}

type Accept = { tau: number; delta: number }

/** The bank's calibrated accept rule (score >= tau and margin >= delta), or the default for a bank without one. */
export function embeddingAccept(bank: EmbeddingBank): Accept {
  return bank.meta.accept ?? { tau: 0.6, delta: 0.05 }
}

const defaultAccept = embeddingAccept

/**
 * One look: the match of one embedding, taken at `quarterTurns` quarter turns
 * counter-clockwise from the upright crop. `peers`: also fill `artPeers`.
 */
export function matchLook(
  bank: EmbeddingBank,
  query: Float32Array,
  quarterTurns = 0,
  accept: Accept = defaultAccept(bank),
  peers = false,
): EmbeddingMatch | null {
  if (bank.count === 0) return null
  if (query.length !== bank.dim) throw new Error(`query has ${query.length} dims, bank has ${bank.dim}`)
  const best = bestWithMargin(bank, query)
  return {
    row: best.row,
    printId: bank.printIds[best.row]!,
    cardId: bank.cardIds[best.row]!,
    score: best.score,
    margin: best.margin,
    rotated: quarterTurns === 2,
    quarterTurns,
    accepted: best.score >= accept.tau && best.margin >= accept.delta,
    ...(peers ? { artPeers: artPeers(bank, best.row, best.scores) } : {}),
  }
}

/**
 * Match one card. `query` is the embedding of the upright warp, `rotated` (when
 * given) the embedding of the same warp turned 180 degrees; the better score
 * wins (the 180 only when strictly better). Defaults to the bank's own
 * calibrated accept rule.
 */
const reprintRowsCache = new WeakMap<EmbeddingBank, Map<number, number[]>>()

/** The rows of every same-artwork group (`artGroups`) holding more than one row, built once per bank. */
function reprintRows(bank: EmbeddingBank): Map<number, number[]> {
  const cached = reprintRowsCache.get(bank)
  if (cached) return cached
  const rows = new Map<number, number[]>()
  bank.meta.artGroups?.forEach((art, row) => {
    const list = rows.get(art)
    if (list) list.push(row)
    else rows.set(art, [row])
  })
  for (const [art, list] of rows) if (list.length < 2) rows.delete(art)
  reprintRowsCache.set(bank, rows)
  return rows
}

/**
 * `match` named as the preferred print of its artwork (as the native ports'
 * `preferredPrint` does): among the bank rows of the same picture (`artGroups`: a
 * Base Set card and its Base Set 2, Legendary Collection and Evolutions
 * reprints), the lowest `ranks` entry wins, the matched row keeping ties and
 * an unranked row ranking last. The art cannot tell those apart, so which one
 * matched is a coin flip; the ranks say which printing the scan most likely
 * holds (printed in the scan language, then the oldest set). Score, margin
 * and acceptance are the match's own.
 */
export function preferredPrint(bank: EmbeddingBank, match: EmbeddingMatch, ranks: ReadonlyMap<string, number> | null): EmbeddingMatch {
  const art = bank.meta.artGroups
  if (!ranks || !art) return match
  const rows = reprintRows(bank).get(art[match.row]!)
  if (!rows) return match
  let best = match.row
  let bestRank = ranks.get(bank.printIds[match.row]!) ?? Number.POSITIVE_INFINITY
  for (const row of rows) {
    const rank = ranks.get(bank.printIds[row]!) ?? Number.POSITIVE_INFINITY
    if (rank < bestRank) { best = row; bestRank = rank }
  }
  return best === match.row ? match : { ...match, row: best, printId: bank.printIds[best]!, cardId: bank.cardIds[best]! }
}

export function matchEmbedding(
  bank: EmbeddingBank,
  query: Float32Array,
  rotated?: Float32Array,
  accept: Accept = defaultAccept(bank),
  peers = false,
): EmbeddingMatch | null {
  const upright = matchLook(bank, query, 0, accept, peers)
  if (!upright || !rotated) return upright
  const turned = matchLook(bank, rotated, 2, accept, peers)!
  return turned.score > upright.score ? turned : upright
}

/**
 * The orientation rule of the quarter-turn retry, ported from riftsight-vision
 * (https://github.com/ryangswe/riftsight-vision, Apache-2.0)
 * `cardvision/recognize/accept.py` `choose_look`, with our first look being
 * the upright + 180 pair that matchEmbedding already scores:
 *
 * - `first` (matchEmbedding's answer) accepted: it is the answer, and the
 *   turned looks are never computed;
 * - otherwise `looks()` gives all four looks, indexed by quarter turns, and
 *   they compete: the accepted look with the highest score wins (on equal
 *   scores, the lower turn); if none is accepted, `first` stands unless a look
 *   scores strictly higher, and nothing is named either way.
 *
 * `looks` is called at most once, so the caller embeds the turns only when
 * they are needed.
 */
export function chooseLook(first: EmbeddingMatch, looks: () => readonly EmbeddingMatch[]): EmbeddingMatch {
  if (first.accepted) return first
  const all = looks()
  if (all.length !== 4) throw new Error(`expected four looks, got ${all.length}`)
  let best: EmbeddingMatch | null = null
  for (const look of all) if (look.accepted && (!best || look.score > best.score)) best = look
  if (best) return best
  best = first
  for (const look of all) if (look.score > best.score) best = look
  return best
}
