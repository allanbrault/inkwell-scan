/**
 * Star Wars: Unlimited — SWU-DB's public API, one request per set:
 *
 *   api.swu-db.com/cards/<set>       every printing of a set
 *   api.swuapi.com/metas/sets        the set list, with names and release dates
 *
 * ~9.1k rows across the main sets, ~5 MB: the standard printing of each
 * card (`VariantType` 'Normal', ~2.1k playable cards plus tokens) and its
 * reprints. The reprints with their own collector number and art are kept
 * as catalog cards of their own, like Riftbound's alternate arts: Hyperspace
 * (SOR 317 is SOR 051 Luke in the borderless frame), Showcase, Prestige and
 * the serialized Prestige, each flagged `extra.variant` ('Hyperspace'...).
 * The collection groups them with their standard card as versions (same
 * name, type, cost, aspects). The foil rows ('Foil', 'Hyperspace Foil',
 * 'Prestige Foil') are a finish of one of those, not a card, and are
 * dropped; the price build links only standard cards (src/prices/swu.ts).
 *
 * WHY NOT THE PUBLISHER'S OWN API. `admin.starwarsunlimited.com` is open,
 * uncredentialed and the only source of localized cards — but
 * starwarsunlimited.com's terms of use name scrapers explicitly ("you will
 * not transmit any ... bots, scrapers ... to the Star Wars: Unlimited
 * Website"), so this reads the community mirrors instead, the way Riftbound's
 * zh-CN goes through the licensed publisher rather than Riot. The mirrors are
 * English-only, which is why there is no `fetchSwuLanguages` and the registry
 * gives SWU `cardLanguages: false`. If FFG ever publishes terms that allow it,
 * the sidecar shape is a solved problem: their `/api/card-list?locale=<code>`
 * localizes name, subtitle, text and art for fr/de/es/it, joined on `cardUid`
 * — which is the `cid` this module already carries in `extra`.
 *
 * THE ID IS `SET_NNN`. Every tool in this game's ecosystem — SWUDB's JSON
 * deck export, SWUAPI's `collector_number`, SWU Stats' `leaderID`/`baseID` —
 * keys a card as `SOR_005`, uppercase set and zero-padded three-digit number.
 * Adopting it makes a pasted decklist resolve without a lookup table.
 *
 * TWO SHAPES FROM ONE API. The bulk `/cards/<set>` route wraps `Aspects` and
 * `Traits` in DynamoDB attribute-value form (`[{"S":"Cunning"}]`) while the
 * single-card route returns plain strings (`["Cunning"]`). `swuStrings` reads
 * both, because which one you get depends on the endpoint rather than the
 * set, and a source that quietly changed would otherwise blank every aspect.
 *
 * DUPLICATE ASPECTS ARE REAL. `SOR 155 Aggression` is `["Aggression",
 * "Aggression"]`, and the doubling is the whole point — an uncovered aspect
 * icon costs +2 resources each. `colors` is deduped because it drives the
 * identity chips, and `extra.aspects` keeps the multiset intact.
 *
 * LEADERS AND BASES ARE LANDSCAPE. A leader's front and every base are the
 * portrait card rotated 90°, and the overlays have a concept for that (see
 * `features.locationCards`), so they are flagged `extra.horizontal`.
 *
 * Everything above the `Network` heading is pure.
 */
import {
  compact,
  compactExtra,
  fetchJson,
  step,
  warn,
  writeRaw,
  type SourceOptions,
} from '../fetch'
import type { CatalogSet, GameCatalogFile, OverlayCard } from '../types'

const SWU_DB_URL = 'https://api.swu-db.com'
const SWUAPI_URL = 'https://api.swuapi.com'

export const SWU_SOURCE = {
  name: 'SWU-DB',
  url: 'https://www.swu-db.com',
  attribution:
    'Star Wars: Unlimited card data via SWU-DB and SWUAPI. © & ™ Lucasfilm Ltd. ' +
    '© Fantasy Flight Publishing, Inc. Inkwell Overlay is an unofficial fan project, ' +
    'not affiliated with or endorsed by Fantasy Flight Games, Asmodee or Lucasfilm Ltd.',
} as const

/**
 * The set list SWU-DB is asked for when `api.swuapi.com/metas/sets` cannot be
 * reached. Eight sets is the whole game as of Ashes of the Empire; a ninth
 * (Homeworlds) is expected, which is exactly why the live list is tried
 * first — this is the offline floor, not the source of truth.
 */
export const SWU_FALLBACK_SETS: readonly { code: string; name: string; releaseDate: string }[] = [
  { code: 'SOR', name: 'Spark of Rebellion', releaseDate: '2024-03-08' },
  { code: 'SHD', name: 'Shadows of the Galaxy', releaseDate: '2024-07-12' },
  { code: 'TWI', name: 'Twilight of the Republic', releaseDate: '2024-11-09' },
  { code: 'JTL', name: 'Jump to Lightspeed', releaseDate: '2025-03-14' },
  { code: 'LOF', name: 'Legends of the Force', releaseDate: '2025-07-11' },
  { code: 'SEC', name: 'Secrets of Power', releaseDate: '2025-11-07' },
  { code: 'LAW', name: 'A Lawless Time', releaseDate: '2026-03-13' },
  { code: 'ASH', name: 'Ashes of the Empire', releaseDate: '2026-07-31' },
] as const

/** The six aspects, lowercased into the identity option ids the web app uses. */
export const SWU_ASPECTS: readonly string[] = [
  'vigilance', 'command', 'aggression', 'cunning', 'heroism', 'villainy',
] as const

const ASPECT_SET = new Set(SWU_ASPECTS)

/**
 * The standard printing. Every other `VariantType` is a reprint of a Normal
 * card (the only rows with no `cid`): kept when it is its own picture
 * (SWU_CARD_VARIANTS), dropped when it is a foil of one.
 */
export const SWU_BASE_VARIANT = 'Normal'

/** Reprints kept as catalog cards: their own collector number and art. */
export const SWU_CARD_VARIANTS: ReadonlySet<string> = new Set(['Hyperspace', 'Showcase', 'Prestige', 'Serialized', 'Prestige Serialized'])

// ---------------------------------------------------------------------------
// Raw shapes
// ---------------------------------------------------------------------------

/** Bulk gives `[{"S":"Cunning"}]`, the single-card route gives `["Cunning"]`. */
export type SwuStringList = (string | { S?: string })[]

/** Every number is a string, and '' means the card does not print that stat. */
export interface SwuCard {
  Set: string
  /** Zero-padded three-digit collector number: '001', '029'. */
  Number: string
  Name: string
  Subtitle?: string
  Type: string
  Aspects?: SwuStringList
  Traits?: SwuStringList
  Arenas?: SwuStringList
  Keywords?: SwuStringList
  /** The 10-digit id shared with the publisher's `cardUid`; Normal rows only. */
  cid?: string
  Cost?: string
  Power?: string
  /** Unit/leader/upgrade health — and, on a Base, the damage it can take. */
  HP?: string
  FrontText?: string
  BackText?: string
  EpicAction?: string
  DoubleSided?: boolean
  Rarity?: string
  Unique?: boolean
  Artist?: string
  /** 'Normal' | 'Foil' | 'Hyperspace' | 'Hyperspace Foil' | 'Showcase' | ... */
  VariantType?: string
  FrontArt?: string
  BackArt?: string
  tcgplayerId?: string
}

/** `GET /cards/<set>` answers with an envelope, not a bare array. */
export interface SwuCardsResponse {
  total_cards?: number
  data?: SwuCard[]
}

export interface SwuMetaSet {
  code: string
  name: string
  releaseDate?: string
}

export interface SwuMetaSetsResponse {
  sets?: SwuMetaSet[]
}

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

/** Both list shapes, flattened to trimmed strings; order and repeats kept. */
export function swuStrings(value: SwuStringList | undefined): string[] {
  const out: string[] = []
  for (const entry of value ?? []) {
    const text = typeof entry === 'string' ? entry : (entry?.S ?? '')
    const trimmed = text.trim()
    if (trimmed !== '') out.push(trimmed)
  }
  return out
}

/** '5' -> 5; '' and anything non-numeric -> null. */
export function swuNumber(value: string | undefined): number | null {
  const trimmed = (value ?? '').trim()
  if (trimmed === '') return null
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isFinite(parsed) ? parsed : null
}

/** 'SOR' + '029' -> 'SOR_029', the id every SWU tool writes. */
export function swuCardId(setCode: string, number: string): string {
  return `${setCode.trim().toUpperCase()}_${number.trim()}`
}

/**
 * Leader fronts and bases are printed sideways — the same card rotated a
 * quarter turn, so one aspect ratio plus this flag describes both.
 */
export function swuIsLandscape(type: string): boolean {
  const value = type.trim().toLowerCase()
  return value === 'leader' || value === 'base'
}

export type SwuSkipReason = 'foil' | 'duplicate' | 'no_image' | 'no_number'

export function normalizeSwuCard(raw: SwuCard, setNames: ReadonlyMap<string, string> = new Map()): OverlayCard | SwuSkipReason {
  // A foil row is a finish of a card kept elsewhere; any other reprint is a card.
  const variantType = (raw.VariantType ?? SWU_BASE_VARIANT).trim() || SWU_BASE_VARIANT
  if (variantType !== SWU_BASE_VARIANT && !SWU_CARD_VARIANTS.has(variantType)) return 'foil'
  const variant = variantType === SWU_BASE_VARIANT ? undefined : variantType
  const setCode = (raw.Set ?? '').trim().toUpperCase()
  const number = (raw.Number ?? '').trim()
  if (setCode === '' || number === '') return 'no_number'
  const front = (raw.FrontArt ?? '').trim()
  if (front === '') return 'no_image'

  const aspects = swuStrings(raw.Aspects)
  // Deduped for the identity chips; the multiset lives on in `extra.aspects`,
  // because a doubled aspect is what makes a card cost more off-aspect.
  const colors = [...new Set(aspects.map((aspect) => aspect.toLowerCase()))].filter((id) => ASPECT_SET.has(id))
  const type = (raw.Type ?? '').trim() || 'Card'
  const landscape = swuIsLandscape(type)
  const hp = swuNumber(raw.HP)

  const extra = compactExtra({
    cid: raw.cid || undefined,
    variant,
    aspects: aspects.length > 0 ? aspects : undefined,
    traits: swuStrings(raw.Traits).length > 0 ? swuStrings(raw.Traits) : undefined,
    arenas: swuStrings(raw.Arenas).length > 0 ? swuStrings(raw.Arenas) : undefined,
    keywords: swuStrings(raw.Keywords).length > 0 ? swuStrings(raw.Keywords) : undefined,
    power: swuNumber(raw.Power) ?? undefined,
    hp: hp ?? undefined,
    // A base's HP is the damage it can absorb, i.e. the player's whole life
    // total for the game — which is per base, not a constant 30 (24 to 35).
    baseHp: type.toLowerCase() === 'base' && hp !== null ? hp : undefined,
    unique: raw.Unique === true ? true : undefined,
    doubleSided: raw.DoubleSided === true ? true : undefined,
    backArt: raw.BackArt?.trim() || undefined,
    backText: raw.BackText?.trim() || undefined,
    epicAction: raw.EpicAction?.trim() || undefined,
    horizontal: landscape ? true : undefined,
    // The shared convention the overlays read (see display-cards.ts):
    // `orientation` says the card is read sideways, `landscapeImage` says
    // the file already is — SWU-DB serves leaders and bases at 1560x1120,
    // so they need no quarter turn, unlike Flesh and Blood's.
    orientation: landscape ? 'landscape' : undefined,
    landscapeImage: landscape ? true : undefined,
    tcgplayerId: raw.tcgplayerId || undefined,
  })

  return compact<OverlayCard>({
    id: swuCardId(setCode, number),
    name: (raw.Name ?? '').trim(),
    subtitle: raw.Subtitle?.trim() || undefined,
    setCode,
    setName: setNames.get(setCode) ?? setCode,
    number,
    rarity: raw.Rarity?.trim() || undefined,
    type,
    subtypes: swuStrings(raw.Traits),
    cost: swuNumber(raw.Cost),
    colors,
    text: raw.FrontText?.trim() || undefined,
    artist: raw.Artist?.trim() || undefined,
    // SWU-DB serves exactly one rendition (1560px on the long edge); `-small`
    // and `-thumb` are 403, so the small URL is the large one.
    imageSmall: front,
    imageLarge: front,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

export function normalizeSwuSets(metaSets: readonly SwuMetaSet[], cards: readonly OverlayCard[]): CatalogSet[] {
  const counts = new Map<string, number>()
  for (const card of cards) counts.set(card.setCode, (counts.get(card.setCode) ?? 0) + 1)

  const byCode = new Map(metaSets.map((set) => [set.code.toUpperCase(), set]))
  const sets: CatalogSet[] = []
  for (const [code, cardCount] of counts) {
    const meta = byCode.get(code)
    sets.push(
      compact<CatalogSet>({
        code,
        name: meta?.name ?? code,
        releaseDate: meta?.releaseDate,
        cardCount,
        // No set symbol exists: SWU-DB's /images/sets is 403 and the
        // publisher's /api/expansions is 404. The code is the only label.
      }),
    )
  }
  return sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
}

export function normalizeSwu(
  rawCards: readonly SwuCard[],
  metaSets: readonly SwuMetaSet[],
  fetchedAt = new Date().toISOString(),
): { file: GameCatalogFile; skipped: Record<SwuSkipReason, number> } {
  const setNames = new Map(metaSets.map((set) => [set.code.toUpperCase(), set.name]))
  const cards: OverlayCard[] = []
  const skipped: Record<SwuSkipReason, number> = { foil: 0, duplicate: 0, no_image: 0, no_number: 0 }
  const seen = new Set<string>()

  for (const raw of rawCards) {
    const normalized = normalizeSwuCard(raw, setNames)
    if (typeof normalized === 'string') skipped[normalized] += 1
    else if (seen.has(normalized.id)) skipped.duplicate += 1
    else {
      seen.add(normalized.id)
      cards.push(normalized)
    }
  }

  return {
    file: {
      gameId: 'swu',
      version: 1,
      fetchedAt,
      source: { ...SWU_SOURCE },
      sets: normalizeSwuSets(metaSets, cards),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/**
 * The sets to fetch. SWUAPI publishes the eight (soon nine) main sets with
 * their release dates in 576 bytes, so a new set needs no code change; when
 * it is unreachable the fetch still runs off `SWU_FALLBACK_SETS` rather than
 * failing, and only loses whatever shipped after this file was written.
 */
export async function fetchSwuSets(): Promise<SwuMetaSet[]> {
  try {
    const response = await fetchJson<SwuMetaSetsResponse>(`${SWUAPI_URL}/metas/sets`, {
      label: 'swuapi sets',
      timeoutMs: 30_000,
    })
    const sets = (response.sets ?? []).filter((set) => typeof set.code === 'string' && set.code.trim() !== '')
    if (sets.length === 0) throw new Error('swuapi returned no sets')
    return sets
  } catch (error) {
    warn(`swuapi set list unavailable (${error instanceof Error ? error.message : String(error)}); using the built-in list`)
    return [...SWU_FALLBACK_SETS]
  }
}

export async function fetchSwu(options: SourceOptions = {}): Promise<GameCatalogFile> {
  const fetchedAt = new Date().toISOString()

  const metaSets = await fetchSwuSets()
  // `--source SOR,SHD` narrows the run; unknown codes are the caller's problem
  // and fail loudly on the request rather than being silently dropped.
  const requested = options.source
    ?.split(',')
    .map((code) => code.trim().toUpperCase())
    .filter((code) => code !== '')
  const sets = requested?.length ? metaSets.filter((set) => requested.includes(set.code.toUpperCase())) : metaSets
  if (sets.length === 0) throw new Error(`No SWU set matched '${options.source}'`)
  step(`${sets.length} set(s): ${sets.map((set) => set.code).join(', ')}`)

  const rawCards: SwuCard[] = []
  for (const set of sets) {
    const code = set.code.toLowerCase()
    const response = await fetchJson<SwuCardsResponse>(`${SWU_DB_URL}/cards/${code}`, {
      label: `swu-db ${set.code}`,
      timeoutMs: 120_000,
    })
    const rows = response.data ?? []
    if (rows.length === 0) {
      // An announced-but-unreleased set answers 200 with nothing in it.
      warn(`${set.code}: no cards yet`)
      continue
    }
    step(`${set.code}: ${rows.length} rows`)
    rawCards.push(...rows)
  }
  if (rawCards.length === 0) throw new Error('SWU-DB returned no cards')

  await writeRaw('swu', 'swu-db-cards.json', JSON.stringify(rawCards))
  await writeRaw('swu', 'swuapi-sets.json', JSON.stringify(metaSets))

  const { file, skipped } = normalizeSwu(rawCards, metaSets, fetchedAt)
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  const undated = file.sets.filter((set) => !set.releaseDate).length
  if (undated > 0) warn(`${undated} set(s) have no release date upstream; they sort last`)
  return file
}
