/**
 * Packed binary encoding of a card hash database.
 *
 * The JSON form stores each 256-bit hash as 64 hex characters — two ASCII
 * bytes per byte of signal — and repeats eight field names per card, then
 * carries three reverse indexes that are pure derivations of the per-card
 * hashes. At Lorcana's 3,244 cards that waste is affordable. At MTG's 49,324
 * it is 76.8 MB, which the recognition worker would have to download and
 * JSON.parse before a single frame could be matched.
 *
 * So the wire format carries only what cannot be recomputed: the card ids, the
 * raw hash bytes, and (for games where a print is not a catalog card) the
 * print -> card mapping. `decodeHashDatabase` rebuilds the exact object shape
 * the worker already consumes, reverse indexes included, so nothing downstream
 * changes.
 *
 *            JSON      packed
 *   lorcana   3.9 MB    0.8 MB
 *   riftbound 1.5 MB    0.3 MB
 *   pokemon  24.2 MB    5.0 MB
 *   mtg      76.8 MB   12.6 MB
 *
 * This module is deliberately dependency-free and DOM-free: it is imported by
 * the offline generator (running in Bun) and by the
 * recognition worker (running in a browser), and a single definition of the
 * format is the only thing that keeps those two from drifting.
 */

/** File magic: "IWHB" — Inkwell Hash Binary. */
export const HASH_DB_MAGIC = 0x49574842
export const HASH_DB_FORMAT_VERSION = 1

/** Byte offset where the variable-length sections begin. */
const HEADER_BYTES = 24

const FLAG_HAS_PRINTS = 1 << 0

/** Hash modes, encoded as one byte. Order is part of the format — append only. */
const HASH_MODES = ['dhash_only', 'phash_only', 'dual', 'ahash_only'] as const
export type HashDbMode = (typeof HASH_MODES)[number]

/**
 * The eight hash variants per card, in the order the generator emits them.
 * This order IS the format: the packed hash block is variants in this sequence
 * for each card, so reordering silently misreads every database ever written.
 */
export const HASH_VARIANTS = [
  'hash',
  'hash_flipped',
  'hash_zoom2',
  'hash_zoom2_flipped',
  'hash_zoom4',
  'hash_zoom4_flipped',
  'top_hash',
  'left_hash',
] as const

export type HashVariant = (typeof HASH_VARIANTS)[number]

export type CardHashRecord = Record<HashVariant, string>

export interface HashDatabaseShape {
  cards: Record<string, CardHashRecord>
  full_hashes: Record<string, string[]>
  top_hashes: Record<string, string[]>
  left_hashes: Record<string, string[]>
  hashMode: HashDbMode
  hashSize: number
  hashBitLength: number
  generatedAt: string
  version: string
  gameId?: string
  prints?: Record<string, string>
}

/** What the encoder needs; a superset is fine (the JSON database qualifies). */
export interface EncodableHashDatabase {
  cards: Record<string, Partial<CardHashRecord>>
  hashMode: string
  hashSize: number
  hashBitLength: number
  generatedAt: string
  version: string
  gameId?: string
  prints?: Record<string, string>
}

// ---------------------------------------------------------------------------
// Hex <-> bytes
//
// Built once. Recognition databases run to 49k cards x 8 variants x 32 bytes,
// so this conversion is on the critical path of the worker's startup.
// ---------------------------------------------------------------------------

const HEX_BY_BYTE: string[] = Array.from({ length: 256 }, (_, index) =>
  index.toString(16).padStart(2, '0'),
)

/** -1 for any non-hex character, so a malformed hash is detectable, not silent. */
const NIBBLE_BY_CHAR: Int8Array = (() => {
  const table = new Int8Array(128).fill(-1)
  for (let index = 0; index < 10; index += 1) table[0x30 + index] = index
  for (let index = 0; index < 6; index += 1) {
    table[0x61 + index] = 10 + index
    table[0x41 + index] = 10 + index
  }
  return table
})()

export function hexToBytes(hex: string, out: Uint8Array, offset: number): void {
  for (let index = 0; index < hex.length; index += 2) {
    const high = NIBBLE_BY_CHAR[hex.charCodeAt(index)] ?? -1
    const low = NIBBLE_BY_CHAR[hex.charCodeAt(index + 1)] ?? -1
    if (high < 0 || low < 0) throw new Error(`non-hex character in hash at index ${index}: ${JSON.stringify(hex)}`)
    out[offset + index / 2] = (high << 4) | low
  }
}

export function bytesToHex(bytes: Uint8Array, offset: number, length: number): string {
  let hex = ''
  for (let index = 0; index < length; index += 1) hex += HEX_BY_BYTE[bytes[offset + index]!]
  return hex
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

function encodeStrings(values: string[]): { bytes: Uint8Array; length: number } {
  const encoder = new TextEncoder()
  const encoded = values.map((value) => encoder.encode(value))
  let total = 0
  for (const item of encoded) {
    if (item.byteLength > 0xffff) throw new Error(`string too long for the format (${item.byteLength} bytes)`)
    total += 2 + item.byteLength
  }
  const bytes = new Uint8Array(total)
  const view = new DataView(bytes.buffer)
  let offset = 0
  for (const item of encoded) {
    view.setUint16(offset, item.byteLength, true)
    bytes.set(item, offset + 2)
    offset += 2 + item.byteLength
  }
  return { bytes, length: total }
}

/**
 * Pack a database. Card order is the JSON key order, which the generator
 * already sorts, and the decoder preserves it — so encode/decode is a true
 * round trip rather than merely an equivalent one.
 */
export function encodeHashDatabase(database: EncodableHashDatabase): Uint8Array {
  const cardIds = Object.keys(database.cards)
  const modeIndex = HASH_MODES.indexOf(database.hashMode as HashDbMode)
  if (modeIndex < 0) throw new Error(`unknown hash mode '${database.hashMode}'`)

  const bitLength = database.hashBitLength
  if (!Number.isInteger(bitLength) || bitLength <= 0 || bitLength % 8 !== 0) {
    throw new Error(`hashBitLength must be a positive multiple of 8, got ${bitLength}`)
  }
  const bytesPerHash = bitLength / 8
  const hexLength = bytesPerHash * 2

  const prints = database.prints
  const hasPrints = prints !== undefined
  if (hasPrints) {
    for (const cardId of cardIds) {
      if (prints[cardId] === undefined) throw new Error(`prints map is missing an entry for '${cardId}'`)
    }
  }

  const meta = JSON.stringify({
    gameId: database.gameId ?? null,
    generatedAt: database.generatedAt,
    version: database.version,
  })
  const metaBytes = new TextEncoder().encode(meta)

  const ids = encodeStrings(cardIds)
  const printTargets = hasPrints ? encodeStrings(cardIds.map((cardId) => prints[cardId]!)) : null
  const hashBytes = cardIds.length * HASH_VARIANTS.length * bytesPerHash

  const total =
    HEADER_BYTES + metaBytes.byteLength + ids.length + (printTargets?.length ?? 0) + hashBytes
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)

  view.setUint32(0, HASH_DB_MAGIC, false)
  view.setUint16(4, HASH_DB_FORMAT_VERSION, true)
  view.setUint8(6, HASH_VARIANTS.length)
  view.setUint8(7, modeIndex)
  view.setUint16(8, database.hashSize, true)
  view.setUint16(10, bytesPerHash, true)
  view.setUint32(12, cardIds.length, true)
  view.setUint8(16, hasPrints ? FLAG_HAS_PRINTS : 0)
  // 17..19 reserved, left zero.
  view.setUint32(20, metaBytes.byteLength, true)

  let offset = HEADER_BYTES
  out.set(metaBytes, offset)
  offset += metaBytes.byteLength
  out.set(ids.bytes, offset)
  offset += ids.length
  if (printTargets) {
    out.set(printTargets.bytes, offset)
    offset += printTargets.length
  }

  for (const cardId of cardIds) {
    const card = database.cards[cardId]!
    for (const variant of HASH_VARIANTS) {
      const hex = card[variant]
      if (typeof hex !== 'string' || hex.length !== hexLength) {
        throw new Error(
          `card '${cardId}' variant '${variant}': expected ${hexLength} hex chars, got ${
            typeof hex === 'string' ? hex.length : typeof hex
          }`,
        )
      }
      hexToBytes(hex, out, offset)
      offset += bytesPerHash
    }
  }

  return out
}

// ---------------------------------------------------------------------------
// Decode
// ---------------------------------------------------------------------------

class BinaryFormatError extends Error {}

function decodeStrings(bytes: Uint8Array, view: DataView, offset: number, count: number): { values: string[]; offset: number } {
  const decoder = new TextDecoder()
  const values: string[] = new Array(count)
  let cursor = offset
  for (let index = 0; index < count; index += 1) {
    if (cursor + 2 > bytes.byteLength) throw new BinaryFormatError('truncated string table')
    const length = view.getUint16(cursor, true)
    cursor += 2
    if (cursor + length > bytes.byteLength) throw new BinaryFormatError('truncated string table')
    values[index] = decoder.decode(bytes.subarray(cursor, cursor + length))
    cursor += length
  }
  return { values, offset: cursor }
}

/**
 * Unpack into the exact shape the recognition worker consumes, reverse indexes
 * and all. Rebuilding those here rather than shipping them is most of the size
 * win: they are three more copies of the same hex strings.
 */
export function decodeHashDatabase(input: ArrayBuffer | Uint8Array): HashDatabaseShape {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (bytes.byteLength < HEADER_BYTES) throw new BinaryFormatError('file is too short to be a hash database')
  if (view.getUint32(0, false) !== HASH_DB_MAGIC) {
    throw new BinaryFormatError('not a packed hash database (bad magic)')
  }
  const formatVersion = view.getUint16(4, true)
  if (formatVersion !== HASH_DB_FORMAT_VERSION) {
    throw new BinaryFormatError(
      `unsupported format version ${formatVersion} (this build reads ${HASH_DB_FORMAT_VERSION}) — regenerate it with the offline hash generator`,
    )
  }
  const variantCount = view.getUint8(6)
  if (variantCount !== HASH_VARIANTS.length) {
    throw new BinaryFormatError(`database has ${variantCount} hash variants, this build expects ${HASH_VARIANTS.length}`)
  }
  const hashMode = HASH_MODES[view.getUint8(7)]
  if (!hashMode) throw new BinaryFormatError(`unknown hash mode code ${view.getUint8(7)}`)

  const hashSize = view.getUint16(8, true)
  const bytesPerHash = view.getUint16(10, true)
  const cardCount = view.getUint32(12, true)
  const hasPrints = (view.getUint8(16) & FLAG_HAS_PRINTS) !== 0
  const metaLength = view.getUint32(20, true)

  let offset = HEADER_BYTES
  if (offset + metaLength > bytes.byteLength) throw new BinaryFormatError('truncated metadata')
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(offset, offset + metaLength))) as {
    gameId: string | null
    generatedAt: string
    version: string
  }
  offset += metaLength

  const idsResult = decodeStrings(bytes, view, offset, cardCount)
  offset = idsResult.offset
  const cardIds = idsResult.values

  let prints: Record<string, string> | undefined
  if (hasPrints) {
    const printsResult = decodeStrings(bytes, view, offset, cardCount)
    offset = printsResult.offset
    prints = {}
    for (let index = 0; index < cardCount; index += 1) prints[cardIds[index]!] = printsResult.values[index]!
  }

  const expected = cardCount * variantCount * bytesPerHash
  if (bytes.byteLength - offset !== expected) {
    throw new BinaryFormatError(
      `hash block is ${bytes.byteLength - offset} bytes, expected ${expected} for ${cardCount} cards`,
    )
  }

  const cards: Record<string, CardHashRecord> = Object.create(null)
  const full_hashes: Record<string, string[]> = Object.create(null)
  const top_hashes: Record<string, string[]> = Object.create(null)
  const left_hashes: Record<string, string[]> = Object.create(null)

  const index = (table: Record<string, string[]>, hash: string, cardId: string): void => {
    const bucket = table[hash]
    if (bucket === undefined) table[hash] = [cardId]
    else if (!bucket.includes(cardId)) bucket.push(cardId)
  }

  for (let cardIndex = 0; cardIndex < cardCount; cardIndex += 1) {
    const cardId = cardIds[cardIndex]!
    const record = {} as CardHashRecord
    for (let variantIndex = 0; variantIndex < variantCount; variantIndex += 1) {
      const variant = HASH_VARIANTS[variantIndex]!
      const hex = bytesToHex(bytes, offset, bytesPerHash)
      offset += bytesPerHash
      record[variant] = hex
      if (variant === 'top_hash') index(top_hashes, hex, cardId)
      else if (variant === 'left_hash') index(left_hashes, hex, cardId)
      else index(full_hashes, hex, cardId)
    }
    cards[cardId] = record
  }

  return {
    cards,
    full_hashes,
    top_hashes,
    left_hashes,
    hashMode,
    hashSize,
    hashBitLength: bytesPerHash * 8,
    generatedAt: meta.generatedAt,
    version: meta.version,
    ...(meta.gameId ? { gameId: meta.gameId } : {}),
    ...(prints ? { prints } : {}),
  }
}
