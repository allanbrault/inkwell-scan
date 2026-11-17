/**
 * Hash-debug matching primitives, for a hash-debug endpoint.
 *
 * Everything here is pure so the endpoint's semantics — accepted hash
 * lengths, per-hash-type scan, similarity formula, "database not regenerated"
 * warning — can be unit-tested without touching the 30MB hash database or the
 * DB. The host's endpoint only supplies the data.
 */
import { hammingDistanceHexCapped } from './hashing'

/** Hash types stored per card in card_hashes_complete.json, in report order. */
export const DEBUG_HASH_TYPES = [
  'hash',
  'hash_flipped',
  'hash_zoom2',
  'hash_zoom2_flipped',
  'hash_zoom4',
  'hash_zoom4_flipped',
  'top_hash',
  'left_hash',
] as const

export type DebugHashType = (typeof DEBUG_HASH_TYPES)[number]

/** 64 = current 16x16 single (pHash). 128/288 = legacy dual-mode hashes. */
export const CURRENT_HASH_LENGTH = 64
export const LEGACY_HASH_LENGTHS = [128, 288] as const

export interface DebugHashMatch {
  cardId: string
  cardName: string
  distance: number
  similarity: number
  matchedHash: string
}

export interface DebugHashTypeResults {
  hashType: string
  matches: DebugHashMatch[]
  totalCandidates: number
}

export interface DebugHashResponse {
  queryHash: string
  hashLength: number
  hashMode: 'single' | 'dual'
  maxDistance: number
  results: DebugHashTypeResults[]
  warning?: string
}

export type HashDbEntry = Record<string, unknown>
export type HashDb = Record<string, HashDbEntry>

export class DebugHashError extends Error {}

/** Normalises + validates the query hash, throwing DebugHashError on refusal. */
export function validateDebugHash(hash: unknown): string {
  if (typeof hash !== 'string' || hash.length === 0) {
    throw new DebugHashError('Hash string is required')
  }
  if (!/^[0-9a-fA-F]+$/.test(hash)) {
    throw new DebugHashError('Invalid hash format. Must be hexadecimal string.')
  }
  const accepted: number[] = [CURRENT_HASH_LENGTH, ...LEGACY_HASH_LENGTHS]
  if (!accepted.includes(hash.length)) {
    throw new DebugHashError(
      `Hash length ${hash.length} is not supported. Expected: ${CURRENT_HASH_LENGTH} ` +
        `(16x16 single), ${LEGACY_HASH_LENGTHS[0]} (16x16 dual legacy), or ` +
        `${LEGACY_HASH_LENGTHS[1]} (24x24 dual legacy).`,
    )
  }
  return hash
}

export function hashModeFor(hash: string): 'single' | 'dual' {
  return (LEGACY_HASH_LENGTHS as readonly number[]).includes(hash.length) ? 'dual' : 'single'
}

/** Length of the `hash` field of the first DB entry (0 when unknown). */
export function databaseHashLength(cards: HashDb): number {
  for (const entry of Object.values(cards)) {
    const value = entry?.hash
    if (typeof value === 'string') return value.length
  }
  return 0
}

/**
 * Scan every hash type against the database.
 *
 * Cards whose stored hash has a different length are skipped (the DB has not
 * been regenerated for this hash configuration); when that skips *everything*
 * the caller gets a `warning` instead of silently empty results.
 * Similarity is `100 - distance / (4 * hexLength) * 100` — 4 bits per hex char.
 */
export function matchDebugHash(options: {
  hash: string
  cards: HashDb
  cardNames?: Map<string, string>
  maxResults?: number
  maxDistance?: number
}): DebugHashResponse {
  const { hash, cards, cardNames, maxResults = 10, maxDistance = 120 } = options
  const maxPossibleDistance = hash.length * 4
  const results: DebugHashTypeResults[] = []

  for (const hashType of DEBUG_HASH_TYPES) {
    const matches: DebugHashMatch[] = []
    let totalCandidates = 0

    for (const [cardId, entry] of Object.entries(cards)) {
      const candidate = entry?.[hashType]
      if (typeof candidate !== 'string') continue
      if (candidate.length !== hash.length) continue

      totalCandidates++
      const distance = hammingDistanceHexCapped(hash, candidate, maxDistance)
      if (distance > maxDistance) continue

      const similarity = 100 - (distance / maxPossibleDistance) * 100
      matches.push({
        cardId,
        cardName: cardNames?.get(cardId) ?? cardId,
        distance,
        similarity: Math.round(similarity * 100) / 100,
        matchedHash: candidate,
      })
    }

    matches.sort((a, b) => a.distance - b.distance || a.cardId.localeCompare(b.cardId))
    results.push({ hashType, matches: matches.slice(0, maxResults), totalCandidates })
  }

  const totalChecked = results.reduce((sum, r) => sum + r.totalCandidates, 0)
  const dbLength = databaseHashLength(cards)

  return {
    queryHash: hash,
    hashLength: hash.length,
    hashMode: hashModeFor(hash),
    maxDistance,
    results,
    ...(totalChecked === 0
      ? {
          warning:
            `No candidates checked. Database hash length (${dbLength}) doesn't match query ` +
            `hash length (${hash.length}). Please regenerate the database with the new hash ` +
            `configuration.`,
        }
      : {}),
  }
}

// --- worker thresholds (surfaced in the match panel) ------------------------

/** cardRecognitionWorker: full-hash tiers, ~20% of 256 bits. */
export const FULL_HASH_DISTANCE_THRESHOLD = 50
/** cardRecognitionWorker: partial (top/bottom) crops, ~18%. */
export const PARTIAL_HASH_DISTANCE_THRESHOLD = 45

export function thresholdForHashType(hashType: string): number {
  return hashType === 'top_hash' || hashType === 'bottom_hash'
    ? PARTIAL_HASH_DISTANCE_THRESHOLD
    : FULL_HASH_DISTANCE_THRESHOLD
}
