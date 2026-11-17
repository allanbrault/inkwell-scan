/**
 * Riftbound (League of Legends TCG) — Riot's own public card-gallery feed,
 * the same unauthenticated endpoint playriftbound.com/cards reads:
 *
 *   .../channel/riftbound_website/list/riftbound_gallery_cards?locale=en_US
 *   .../channel/riftbound_website/list/riftbound_gallery_sets?locale=en_US
 *
 * ~1.2k cards, ~3 MB. Card art is served by Riot's Sanity CDN, which does
 * on-the-fly transforms, so the overlays hotlink webp renditions instead of
 * the 744x1039 PNG masters.
 *
 * The sets feed carries no release dates (only `collectorNumberMax`), so they
 * come from RIFTBOUND_RELEASE_DATES below — the web app sorts sets newest
 * first by that field, and an undated set sorts last.
 *
 * `--source riftseer` swaps the upstream for api.riftseer.com, a
 * Scryfall-shaped community mirror, as a fallback when Riot's feed is down.
 * It is also used automatically when the Riot feed fails outright; ids stay
 * the same because riftseer carries Riot's id in `external_ids.riftbound_id`.
 *
 * LANGUAGES. Riot's gallery feed takes a `locale`, but it localizes the UI
 * chrome only — field labels and taxonomy. Ask it for zh_CN and every card
 * comes back with its English name, its English rules text and the same
 * English image file, so the feed is a dead end for a sidecar.
 *
 * The Simplified Chinese release is published under Riot license by 闪魂
 * (Shining Soul) as 符文战场, and its site has an unauthenticated JSON API
 * (one POST, ~1.3 MB, 1261 cards) carrying real localized card faces. That is
 * where `fetchRiftboundLanguages` gets `zhs` from. Its rows have no id in
 * common with Riot's, so they are joined on the printed (set, number) parsed
 * out of `cardNo` — see `parseRiftboundCardNo`.
 *
 * CAVEAT, and it is the real weakness of this source: those images live on
 * cdn.playloltcg.com, which is hosted in mainland China. Unlike Scryfall,
 * TCGdex and Riot's Sanity CDN, it has no global edge — a single card face
 * measured 1.5-2.4s from the US west coast on 2026-09-06, where the other
 * games' CDNs answer in tens of milliseconds — so these images will load
 * slower and fail more often for US/EU viewers than any other game's. The
 * sidecar is still worth shipping: it is the only Chinese art that exists.
 * But do not treat this CDN as the equal of the others, and expect an
 * overlay showing zhs Riftbound cards to need its image fallback.
 *
 * Everything below the `normalize*` headings is pure.
 */
import {
  decodeEntities,
  compact,
  compactExtra,
  fetchJson,
  fileAgeMs,
  formatBytes,
  formatDuration,
  postJson,
  rawPath,
  step,
  urlOk,
  warn,
  writeRaw,
  RAW_CACHE_MAX_AGE_MS,
  type SourceOptions,
} from '../fetch'
import { GAME_CATALOG_LANGUAGE_FILE_VERSION } from '../types'
import type {
  CatalogLanguageFile,
  CatalogSet,
  CatalogTranslation,
  GameCatalogFile,
  OverlayCard,
} from '../types'

const RIOT_FEED = 'https://content.publishing.riotgames.com/publishing-content/v2.0/public/channel/riftbound_website/list'
const RIOT_PAGE_SIZE = 2000
const RIFTSEER_API = 'https://api.riftseer.com/api/v1'

export const RIFTBOUND_SOURCE = {
  name: 'Riot Games public card gallery',
  url: 'https://playriftbound.com',
  license: 'Riot Games Legal Jibber Jabber',
  attribution: 'Card data and images from Riot Games. Riftbound is © Riot Games.',
} as const

export const RIFTSEER_SOURCE = {
  name: 'Riftseer',
  url: 'https://riftseer.com',
  license: 'Community API — card data © Riot Games',
  attribution: 'Card data from Riftseer. Riftbound is © Riot Games.',
} as const

/** The licensed Simplified Chinese publisher; the only source of Chinese card faces. */
export const RIFTBOUND_ZHS_SOURCE = {
  name: '符文战场 (playloltcg.com) — 闪魂 / Shining Soul',
  url: 'https://playloltcg.com',
  license: 'Published under Riot Games license — card data © Riot Games',
  attribution: 'Simplified Chinese card data and images from 符文战场 (playloltcg.com). Riftbound is © Riot Games.',
} as const

/**
 * Release dates the Riot sets feed does not carry, verified 2026-09-06 against
 * api.riftseer.com/api/v1/sets. Add a row when a new set ships.
 */
export const RIFTBOUND_RELEASE_DATES: Record<string, string> = {
  OGN: '2025-10-31',
  OGS: '2025-10-31',
  PR: '2025-10-31',
  OPP: '2025-10-31',
  JDG: '2025-11-11',
  SFD: '2026-02-13',
  UNL: '2026-05-08',
  VEN: '2026-07-31',
  RAD: '2026-10-23',
}

/** Set names for codes the feeds may omit (promo sets are not in the gallery). */
export const RIFTBOUND_SET_NAMES: Record<string, string> = {
  OGN: 'Origins',
  OGS: 'Origins: Proving Grounds',
  SFD: 'Spiritforged',
  UNL: 'Unleashed',
  VEN: 'Vendetta',
  OPP: 'Organized Play Promos',
  PR: 'Promotional Cards',
  JDG: 'Judge Promos',
}

/** The identity ids the web app's game registry knows for Riftbound. */
const RIFTBOUND_DOMAINS = new Set(['fury', 'calm', 'mind', 'body', 'chaos', 'order'])

/** Types whose domain is a resource, not a deck identity. */
const IDENTITY_IGNORED_TYPES = new Set(['rune', 'battlefield'])

// ---------------------------------------------------------------------------
// Raw shapes — Riot feed
// ---------------------------------------------------------------------------

interface RiotLabelled {
  id?: string | number
  label?: string
  icon?: { colors?: { primary?: string; secondary?: string } }
}

export interface RiotCard {
  id: string
  collectorNumber?: number
  name: string
  publicCode?: string
  set?: { value?: { id?: string; label?: string } }
  cardType?: { type?: RiotLabelled[]; superType?: RiotLabelled[] | RiotLabelled }
  rarity?: { value?: RiotLabelled }
  domain?: { values?: RiotLabelled[] }
  cardImage?: { url?: string; dimensions?: { width?: number; height?: number } }
  orientation?: string
  illustrator?: { values?: RiotLabelled[] }
  energy?: { value?: { id?: number } }
  might?: { value?: { id?: number } }
  power?: { value?: { id?: number } }
  tags?: { tags?: string[] }
  text?: { richText?: { type?: string; body?: string } }
}

export interface RiotSet {
  id: string
  name?: string
  collectorNumberMax?: number
}

interface RiotListResponse<T> {
  data?: T[]
  metadata?: { totalItems?: number; from?: number; limit?: number }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// Riot's feed is not the only source that ships HTML entities in plain text
// fields, so the decoder lives in ../fetch; re-exported here because this
// module's helpers are the ones tested against Riot's own payloads.
export { decodeEntities }

/** Riot ships card text as HTML; the overlays want plain text with newlines. */
export function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|li|h[1-6])\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '• ')
  return decodeEntities(withBreaks.replace(/<[^>]*>/g, ''))
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * The printed collector number. `collectorNumber` is an integer, so the 162
 * variant printings (VEN-135a, SFD-227 with a star, UNL-T01) would collide on
 * it; the number inside `publicCode` is unique within a set.
 */
export function riftboundNumber(publicCode: string | undefined, setCode: string, collectorNumber?: number): string {
  if (publicCode) {
    const withoutSet = publicCode.replace(new RegExp(`^${setCode}-`, 'i'), '')
    const printed = (withoutSet.split('/')[0] ?? '').trim()
    if (printed !== '') return printed
  }
  return collectorNumber === undefined ? '' : String(collectorNumber)
}

/** Sanity CDN transform: a webp rendition instead of the PNG master. */
export function riftboundImageUrl(url: string, width: number, quality: number): string {
  const base = url.split('?')[0] ?? url
  return `${base}?w=${width}&fm=webp&q=${quality}`
}

function labels(value: RiotLabelled[] | RiotLabelled | undefined): string[] {
  if (!value) return []
  const list = Array.isArray(value) ? value : [value]
  return list.map((entry) => (entry.label ?? '').trim()).filter((label) => label !== '')
}

// ---------------------------------------------------------------------------
// Pure normalization — Riot feed
// ---------------------------------------------------------------------------

export type RiftboundSkipReason = 'no_image' | 'no_set' | 'no_type'

export interface RiftboundNormalizeOptions {
  /** False falls back to the raw PNG masters (used when the CDN transform 404s). */
  transformImages?: boolean
  /**
   * Champion names known from the rest of the catalog ("Kennen" from the unit
   * "Kennen, Keeper of Balance"). A Legend's tags mix species/region and the
   * champion ("Yordle", "Kennen"); this picks the champion.
   */
  championNames?: ReadonlySet<string>
}

/** Champion names: the part before the comma of every "Champion, Title" unit name. */
export function championNamesFrom(names: Iterable<string>): Set<string> {
  const champions = new Set<string>()
  for (const name of names) {
    const match = /^([^,]+),\s+\S/.exec(name)
    if (match) champions.add(match[1].trim())
  }
  return champions
}

/** The champion a Legend belongs to: the tag that names a known champion, else the last tag. */
export function legendChampion(tags: readonly string[], championNames?: ReadonlySet<string>): string | undefined {
  if (tags.length === 0) return undefined
  if (championNames) {
    const known = tags.find((tag) => championNames.has(tag))
    if (known) return known
  }
  return tags[tags.length - 1]
}

export function normalizeRiftboundCard(
  raw: RiotCard,
  { transformImages = true, championNames }: RiftboundNormalizeOptions = {},
): OverlayCard | RiftboundSkipReason {
  const imageUrl = (raw.cardImage?.url ?? '').trim()
  if (imageUrl === '') return 'no_image'
  const setCode = (raw.set?.value?.id ?? '').trim()
  if (setCode === '') return 'no_set'

  const superTypes = labels(raw.cardType?.superType)
  // A handful of token printings carry no card type; their supertype is the type.
  const type = labels(raw.cardType?.type)[0] ?? superTypes[0] ?? ''
  if (type === '') return 'no_type'

  const tags = raw.tags?.tags ?? []
  const subtypes = [...new Set([...superTypes, ...tags])]
  const domains = (raw.domain?.values ?? [])
    .map((value) => String(value.id ?? '').toLowerCase())
    .filter((id) => RIFTBOUND_DOMAINS.has(id))

  const domainColors = raw.domain?.values?.[0]?.icon?.colors

  // Riot ships a sideways card as a genuinely landscape file, so the art is
  // already upright and the overlays must not turn it. The two facts are kept
  // apart because they come apart elsewhere: Flesh and Blood prints the same
  // kind of card into a portrait file (see display-cards.ts).
  const landscapeFile =
    (raw.cardImage?.dimensions?.width ?? 0) > (raw.cardImage?.dimensions?.height ?? 0)
  const orientation = raw.orientation ?? (landscapeFile ? 'landscape' : 'portrait')

  const extra = compactExtra({
    publicCode: raw.publicCode,
    might: raw.might?.value?.id,
    power: raw.power?.value?.id,
    orientation,
    landscapeImage: landscapeFile ? true : undefined,
    superType: superTypes.length > 0 ? superTypes.join(' ') : undefined,
    identityIgnored: IDENTITY_IGNORED_TYPES.has(type.toLowerCase()) ? true : undefined,
    domainHex: domainColors?.primary ?? undefined,
    domainHexSecondary: domainColors?.secondary ?? undefined,
  })

  const body = raw.text?.richText?.body
  const text = body ? htmlToText(body) : undefined

  // The gallery names a Legend by its title only ("Heart of the Tempest") and
  // keeps the champion in the tags; the printed card (and every decklist)
  // reads "Kennen, Heart of the Tempest".
  const champion = type.toLowerCase() === 'legend' ? legendChampion(tags, championNames) : undefined
  const { name, subtitle } = champion ? { name: champion, subtitle: raw.name } : { name: raw.name, subtitle: undefined }

  return compact<OverlayCard>({
    id: raw.id,
    name,
    subtitle,
    setCode,
    setName: raw.set?.value?.label ?? RIFTBOUND_SET_NAMES[setCode] ?? setCode,
    number: riftboundNumber(raw.publicCode, setCode, raw.collectorNumber),
    rarity: raw.rarity?.value?.label,
    type,
    subtypes: subtypes.length > 0 ? subtypes : undefined,
    cost: raw.energy?.value?.id,
    colors: [...new Set(domains)],
    text: text && text !== '' ? text : undefined,
    artist: labels(raw.illustrator?.values)[0],
    imageSmall: transformImages ? riftboundImageUrl(imageUrl, 320, 80) : imageUrl,
    imageLarge: transformImages ? riftboundImageUrl(imageUrl, 744, 85) : imageUrl,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

export function normalizeRiftboundSets(rawSets: RiotSet[], cards: OverlayCard[]): CatalogSet[] {
  const counts = new Map<string, number>()
  const names = new Map<string, string>()
  for (const card of cards) {
    counts.set(card.setCode, (counts.get(card.setCode) ?? 0) + 1)
    if (!names.has(card.setCode)) names.set(card.setCode, card.setName)
  }
  for (const set of rawSets) {
    if (set.name) names.set(set.id, set.name)
    if (!counts.has(set.id)) counts.set(set.id, 0)
  }

  const sets: CatalogSet[] = []
  for (const [code, cardCount] of counts) {
    if (cardCount === 0) continue
    sets.push(
      compact<CatalogSet>({
        code,
        name: RIFTBOUND_SET_NAMES[code] ?? names.get(code) ?? code,
        releaseDate: RIFTBOUND_RELEASE_DATES[code],
        cardCount,
      }),
    )
  }
  return sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
}

export function normalizeRiftbound(
  rawCards: RiotCard[],
  rawSets: RiotSet[],
  fetchedAt = new Date().toISOString(),
  options: RiftboundNormalizeOptions = {},
): { file: GameCatalogFile; skipped: Record<RiftboundSkipReason, number> } {
  const cards: OverlayCard[] = []
  const skipped: Record<RiftboundSkipReason, number> = { no_image: 0, no_set: 0, no_type: 0 }
  const championNames = options.championNames ?? championNamesFrom(rawCards.map((raw) => raw.name))
  for (const raw of rawCards) {
    const card = normalizeRiftboundCard(raw, { ...options, championNames })
    if (typeof card === 'string') skipped[card] += 1
    else cards.push(card)
  }
  return {
    file: {
      gameId: 'riftbound',
      version: 1,
      fetchedAt,
      source: { ...RIFTBOUND_SOURCE },
      sets: normalizeRiftboundSets(rawSets, cards),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Raw shapes + normalization — riftseer fallback
// ---------------------------------------------------------------------------

export interface RiftseerCard {
  id: string
  name: string
  collector_number?: string
  external_ids?: { riftbound_id?: string }
  set?: { set_code?: string; set_name?: string; published_on?: string }
  attributes?: { energy?: number | null; might?: number | null; power?: number | null }
  classification?: { type?: string; supertype?: string; rarity?: string; tags?: string[]; domains?: string[] }
  text?: { plain?: string }
  artist?: string
  media?: { orientation?: string; media_urls?: { small?: string; normal?: string; large?: string } }
}

export interface RiftseerSet {
  setCode: string
  setName: string
  cardCount?: number
  publishedOn?: string
  isPromo?: boolean
}

export function normalizeRiftseerCard(raw: RiftseerCard): OverlayCard | RiftboundSkipReason {
  const urls = raw.media?.media_urls
  const large = urls?.large ?? urls?.normal ?? urls?.small
  if (!large) return 'no_image'
  const setCode = (raw.set?.set_code ?? '').trim()
  if (setCode === '') return 'no_set'
  const type = (raw.classification?.type ?? '').trim()
  if (type === '') return 'no_type'

  const superType = raw.classification?.supertype
  const tags = raw.classification?.tags ?? []
  const subtypes = [...new Set([...(superType ? [superType] : []), ...tags])]
  const domains = (raw.classification?.domains ?? [])
    .map((domain) => domain.toLowerCase())
    .filter((domain) => RIFTBOUND_DOMAINS.has(domain))

  const extra = compactExtra({
    publicCode: `${setCode}-${raw.collector_number ?? ''}`,
    might: raw.attributes?.might ?? undefined,
    power: raw.attributes?.power ?? undefined,
    orientation: raw.media?.orientation,
    // Riot serves a sideways card as a landscape file, already upright.
    landscapeImage: raw.media?.orientation === 'landscape' ? true : undefined,
    superType,
    identityIgnored: IDENTITY_IGNORED_TYPES.has(type.toLowerCase()) ? true : undefined,
  })

  // Riftseer writes Legends as "Kennen - Heart of the Tempest"; split like Riot's feed.
  const legendParts = type.toLowerCase() === 'legend' ? /^(.+?)\s+-\s+(.+)$/.exec(raw.name) : null
  const { name, subtitle } = legendParts
    ? { name: legendParts[1].trim(), subtitle: legendParts[2].trim() }
    : { name: raw.name, subtitle: undefined }

  return compact<OverlayCard>({
    // Riot's id keeps card ids stable when we swap upstreams.
    id: raw.external_ids?.riftbound_id ?? raw.id,
    name,
    subtitle,
    setCode,
    setName: RIFTBOUND_SET_NAMES[setCode] ?? raw.set?.set_name ?? setCode,
    number: raw.collector_number ?? '',
    rarity: raw.classification?.rarity,
    type,
    subtypes: subtypes.length > 0 ? subtypes : undefined,
    cost: raw.attributes?.energy ?? undefined,
    colors: [...new Set(domains)],
    text: raw.text?.plain,
    artist: raw.artist,
    imageSmall: urls?.small ?? large,
    imageLarge: large,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

export function normalizeRiftseer(
  rawCards: RiftseerCard[],
  rawSets: RiftseerSet[],
  fetchedAt = new Date().toISOString(),
): { file: GameCatalogFile; skipped: Record<RiftboundSkipReason, number> } {
  const cards: OverlayCard[] = []
  const skipped: Record<RiftboundSkipReason, number> = { no_image: 0, no_set: 0, no_type: 0 }
  for (const raw of rawCards) {
    const card = normalizeRiftseerCard(raw)
    if (typeof card === 'string') skipped[card] += 1
    else cards.push(card)
  }

  const counts = new Map<string, number>()
  for (const card of cards) counts.set(card.setCode, (counts.get(card.setCode) ?? 0) + 1)
  const sets: CatalogSet[] = []
  for (const set of rawSets) {
    const cardCount = counts.get(set.setCode)
    if (!cardCount) continue
    sets.push(
      compact<CatalogSet>({
        code: set.setCode,
        name: RIFTBOUND_SET_NAMES[set.setCode] ?? set.setName,
        releaseDate: set.publishedOn ?? RIFTBOUND_RELEASE_DATES[set.setCode],
        cardCount,
      }),
    )
  }

  return {
    file: {
      gameId: 'riftbound',
      version: 1,
      fetchedAt,
      source: { ...RIFTSEER_SOURCE },
      sets: sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code)),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Localized catalogs (pure half) — Simplified Chinese
// ---------------------------------------------------------------------------

/**
 * `zhs` rather than `zh-CN`: it is Scryfall's code for Simplified Chinese and
 * MTG_LANGUAGES already ships it, so one language code means one language
 * across every game the app knows.
 */
export const RIFTBOUND_LANGUAGES: readonly string[] = ['zhs'] as const

/** One row of `POST /xcx/card/searchCardCraftWeb`; only localized fields are read. */
export interface PlayLolTcgCard {
  id?: number
  /** The printed collector code: 'OGN·001/298', 'UNL-001/219', 'VEN·R01a'. */
  cardNo?: string
  /** Localized name. On a Legend this is the *title*, not the champion. */
  cardName?: string
  /** Localized second name line. Usually empty; 'Starter' printings set it. */
  subTitle?: string
  /** Localized champion name, set on hero units and on every Legend. */
  hero?: string
  /** Taxonomy ids: 'unit', 'spell', 'hero_unit', 'legendary', 'rune'... */
  cardCategoryList?: string[]
  /**
   * The localized card face on the Chinese CDN — a real Chinese printing
   * (name plate, rules text and type/region chips), not the English master.
   * The format is whatever the publisher uploaded: 744x1040 PNG for the older
   * sets, webp for the newer ones (967 / 294 on 2026-09-06).
   */
  frontImage?: string
}

export interface RiftboundCardNo {
  setCode: string
  number: string
}

/**
 * The `(setCode, number)` printed on a Chinese card. The separator is not
 * consistent upstream — '·' (U+00B7) for OGN/OGS/SFD/VEN, '-' for UNL, and
 * two UNL tokens use '·' anyway — so both are accepted. The tail comes in
 * four shapes:
 *
 *   'SFD·001/221'       NNN out of the set total   -> '001'
 *   'VEN·001'           bare, no total             -> '001'
 *   'SFD·223[*]/221'    a star-marked printing     -> '223*'
 *   'VEN·R01a'          a rune / variant letter    -> 'R01a'
 *
 * (the star is bracketed above only because a literal one would close this
 * comment; upstream prints it bare, and it is kept in the parsed number.)
 *
 * There is also a promo suffix after the total ('SFD·082b/221·P',
 * 'SGN·003/003·P·SC'), dropped here: it is a treatment, not a collector number.
 */
export function parseRiftboundCardNo(cardNo: string | undefined): RiftboundCardNo | null {
  const match = /^\s*([A-Za-z]+)\s*[·-]\s*(\S+?)\s*$/.exec(cardNo ?? '')
  if (!match) return null
  // Cut the '/TOTAL' first, then any further '·P' / '-P' treatment suffix.
  const printed = (match[2].split('/')[0] ?? '').split(/[·-]/)[0]?.trim() ?? ''
  if (printed === '') return null
  return { setCode: match[1].toUpperCase(), number: printed }
}

/**
 * The key both catalogs are joined on. The two sides pad differently in
 * principle (Riot prints '056', a hand-written row could say '56'), so every
 * digit run is stripped of its leading zeros and the whole thing uppercased
 * before comparing — symmetrically, on the base card and on the Chinese row.
 */
export function riftboundJoinKey(setCode: string, number: string): string {
  const strip = (value: string) => value.trim().toUpperCase().replace(/(^|[^0-9])0+(\d)/g, '$1$2')
  return `${strip(setCode)}|${strip(number)}`
}

export type RiftboundLanguageSkipReason = 'unparsed_number' | 'not_in_catalog' | 'nothing_localized'

/**
 * Fold the Chinese card list into a sidecar on `base`.
 *
 * Names follow the split the English half already made. Riot's gallery names
 * a Legend by its title and hides the champion in the tags, so
 * `normalizeRiftboundCard` rebuilds it as name='Kennen' / subtitle='Heart of
 * the Tempest'; the Chinese rows are shaped the same way (`hero` is the
 * champion, `cardName` the title) and are recombined identically, so a card's
 * two name lines mean the same thing in both files. Everything else takes
 * `cardName` as the name and `subTitle` as the subtitle when it is non-empty.
 *
 * The source publishes ONE image URL per card and no thumbnail, so
 * `imageSmall` and `imageLarge` are both set to it. The English path builds
 * 320px/744px webp renditions through Sanity's transform API;
 * cdn.playloltcg.com is a plain object store on a different host with no such
 * contract, and inventing a query string that is silently ignored — or 404s —
 * would be worse than serving the same file twice and being honest about it.
 */
export function normalizeRiftboundLanguage(
  language: string,
  rawCards: PlayLolTcgCard[],
  base: GameCatalogFile,
  fetchedAt = new Date().toISOString(),
): { file: CatalogLanguageFile; skipped: Record<RiftboundLanguageSkipReason, number> } {
  const baseByKey = new Map(base.cards.map((card) => [riftboundJoinKey(card.setCode, card.number), card]))
  const cards: Record<string, CatalogTranslation> = {}
  const skipped: Record<RiftboundLanguageSkipReason, number> = {
    unparsed_number: 0,
    not_in_catalog: 0,
    nothing_localized: 0,
  }

  for (const raw of rawCards ?? []) {
    const parsed = parseRiftboundCardNo(raw.cardNo)
    if (!parsed) {
      skipped.unparsed_number += 1
      continue
    }
    // The Chinese release also prints cards we have no base row for: VEN
    // tokens and runes, 'a'/'b' variant printings, and the CN-exclusive set
    // codes SGN / ARC / FND. A sidecar can only override a card the base file
    // has, so those are counted and forgotten — never invented as base cards.
    const baseCard = baseByKey.get(riftboundJoinKey(parsed.setCode, parsed.number))
    if (!baseCard) {
      skipped.not_in_catalog += 1
      continue
    }

    const cardName = (raw.cardName ?? '').trim()
    const subTitle = (raw.subTitle ?? '').trim()
    const hero = (raw.hero ?? '').trim()
    const isLegend = (raw.cardCategoryList ?? []).includes('legendary')

    // A Legend: champion up front, title below — and the four OGS starters
    // join their extra line with the same ' - ' Riot's own gallery prints.
    const { name, subtitle } =
      isLegend && hero !== ''
        ? { name: hero, subtitle: [cardName, subTitle].filter((part) => part !== '').join(' - ') }
        : { name: cardName, subtitle: subTitle }

    const image = (raw.frontImage ?? '').trim()
    const translation = compact<CatalogTranslation>({
      name: name !== '' ? name : undefined,
      subtitle: subtitle !== '' ? subtitle : undefined,
      imageSmall: image !== '' ? image : undefined,
      imageLarge: image !== '' ? image : undefined,
    })
    if (Object.keys(translation).length === 0) {
      skipped.nothing_localized += 1
      continue
    }
    cards[baseCard.id] = translation
  }

  return {
    file: {
      gameId: 'riftbound',
      version: GAME_CATALOG_LANGUAGE_FILE_VERSION,
      language,
      fetchedAt,
      source: { ...RIFTBOUND_ZHS_SOURCE },
      // No `sets` map. The only localized-name endpoint upstream,
      // POST /xcx/product/getProductList, lists PRODUCTS and not sets: ten
      // rows keyed 'VEN(进阶补充包)' / 'UNL（英雄预组 薇古丝）', several per set
      // code, each name a set name glued to a product type ('化神争锋 进阶补充
      // 包' = Vendetta + Advanced Booster). It also stops at SFD — OGN and OGS
      // have no product rows at all. Splitting a set name back out of those
      // would be a guess, and a wrong one: the preconstructed decks mix sets
      // (SFD cards ship in an UNL hero deck), so even a per-set common prefix
      // resolves SFD and OGN to the wrong name. Chinese set names are better
      // hard-coded next to RIFTBOUND_SET_NAMES the day we want them.
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

async function fetchRiotList<T>(list: string, from: number, limit: number): Promise<RiotListResponse<T>> {
  const url = `${RIOT_FEED}/${list}?locale=en_US&from=${from}&limit=${limit}`
  return fetchJson<RiotListResponse<T>>(url, { label: `riot ${list}`, timeoutMs: 120_000 })
}

/**
 * Page the gallery feed. `metadata.totalItems` overcounts (1197 against 1189
 * distinct cards on 2026-09-06) and asking for `from` past the end replays the
 * tail, so the loop stops on a short page or on a page that adds no new id
 * rather than trusting the count.
 */
async function fetchRiotCards(): Promise<RiotCard[]> {
  const cards: RiotCard[] = []
  const seen = new Set<string>()
  let from = 0
  for (;;) {
    const page = await fetchRiotList<RiotCard>('riftbound_gallery_cards', from, RIOT_PAGE_SIZE)
    const rows = page.data ?? []
    const fresh = rows.filter((row) => row.id && !seen.has(row.id))
    for (const row of fresh) seen.add(row.id)
    cards.push(...fresh)
    step(`page from=${from}: ${rows.length} rows, ${fresh.length} new (${cards.length} total, feed says ${page.metadata?.totalItems ?? '?'})`)
    if (fresh.length === 0 || rows.length < RIOT_PAGE_SIZE) break
    from += rows.length
  }
  return cards
}

async function fetchFromRiot(): Promise<{ cards: RiotCard[]; sets: RiotSet[] }> {
  step('GET riot riftbound_gallery_cards')
  const cards = await fetchRiotCards()
  step('GET riot riftbound_gallery_sets')
  const setsPage = await fetchRiotList<RiotSet>('riftbound_gallery_sets', 0, 100)
  const sets = setsPage.data ?? []
  step(`sets feed: ${JSON.stringify(sets)}`)
  return { cards, sets }
}

async function fetchFromRiftseer(): Promise<GameCatalogFile> {
  step('GET api.riftseer.com/api/v1/sets')
  const setsResponse = await fetchJson<{ sets?: RiftseerSet[] }>(`${RIFTSEER_API}/sets`, { label: 'riftseer sets' })
  const sets = setsResponse.sets ?? []
  const cards: RiftseerCard[] = []
  for (const set of sets) {
    const page = await fetchJson<{ cards?: RiftseerCard[] }>(
      `${RIFTSEER_API}/cards?set=${encodeURIComponent(set.setCode)}&limit=500`,
      { label: `riftseer ${set.setCode}` },
    )
    const rows = page.cards ?? []
    cards.push(...rows)
    step(`${set.setCode}: ${rows.length} cards`)
  }
  await writeRaw('riftbound', 'riftseer-cards.json', JSON.stringify({ sets, cards }))

  const { file, skipped } = normalizeRiftseer(cards, sets)
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  return file
}

export async function fetchRiftbound(options: SourceOptions = {}): Promise<GameCatalogFile> {
  const fetchedAt = new Date().toISOString()

  if (options.source === 'riftseer') return fetchFromRiftseer()

  let raw: { cards: RiotCard[]; sets: RiotSet[] }
  try {
    raw = await fetchFromRiot()
  } catch (error) {
    warn(`Riot feed unavailable (${error instanceof Error ? error.message : String(error)}); falling back to riftseer`)
    return fetchFromRiftseer()
  }
  if (raw.cards.length === 0) throw new Error('Riot card gallery returned no cards')
  await writeRaw('riftbound', 'riot-gallery.json', JSON.stringify(raw))

  // The Sanity transform is what every image URL is built on: check one.
  const sample = raw.cards.find((card) => card.cardImage?.url)?.cardImage?.url
  let transformImages = true
  if (sample) {
    transformImages = await urlOk(riftboundImageUrl(sample, 744, 85))
    if (!transformImages) warn('Sanity webp transform did not answer 200; keeping the raw PNG urls')
    else step('verified the Sanity webp transform answers 200')
  }

  const { file, skipped } = normalizeRiftbound(raw.cards, raw.sets, fetchedAt, { transformImages })
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  const undated = file.sets.filter((set) => !set.releaseDate)
  if (undated.length > 0) {
    warn(`no release date for ${undated.map((set) => set.code).join(', ')} — add it to RIFTBOUND_RELEASE_DATES`)
  }
  return file
}

const PLAYLOLTCG_API = 'https://lol-api.playloltcg.com/xcx'
/** One page is enough today (1261 cards); the loop below warns if that changes. */
const PLAYLOLTCG_PAGE_SIZE = 2000

interface PlayLolTcgResponse {
  /** 0 on success; the endpoint answers HTTP 200 either way. */
  code?: number
  message?: string
  result?: { total?: number; list?: PlayLolTcgCard[] }
}

/**
 * `downloadRaw` only does GET and this upstream is a POST, so the raw cache is
 * driven by hand here — same directory, same 6h window, same `--force`.
 */
async function downloadChineseCards(force: boolean): Promise<PlayLolTcgResponse> {
  const name = 'playloltcg-cards.zhs.json'
  const target = rawPath('riftbound', name)
  const age = await fileAgeMs(target)
  if (!force && age !== null && age < RAW_CACHE_MAX_AGE_MS) {
    step(`reusing cached ${name} (${formatDuration(age)} old) — pass --force to re-download`)
    return (await Bun.file(target).json()) as PlayLolTcgResponse
  }

  step('POST lol-api.playloltcg.com/xcx/card/searchCardCraftWeb')
  const started = Date.now()
  const response = await postJson<PlayLolTcgResponse>(
    `${PLAYLOLTCG_API}/card/searchCardCraftWeb`,
    { pageNum: 1, pageSize: PLAYLOLTCG_PAGE_SIZE, searchContent: '' },
    { label: 'playloltcg cards', timeoutMs: 300_000 },
  )
  const json = JSON.stringify(response)
  await writeRaw('riftbound', name, json)
  step(`downloaded ${formatBytes(Buffer.byteLength(json))} in ${formatDuration(Date.now() - started)}`)
  return response
}

/**
 * The Chinese sidecar. Only `zhs` exists — Riot's own feed localizes labels
 * but not cards (see the module header), so no other language has a source —
 * and anything else is warned about and skipped rather than fetched.
 *
 * A failure is warned about and swallowed like Pokémon's: the sidecars are
 * independent files and a missing one only means Riftbound falls back to the
 * English catalog.
 */
export async function* fetchRiftboundLanguages(
  languages: string[],
  base: GameCatalogFile,
  options: SourceOptions = {},
): AsyncGenerator<CatalogLanguageFile> {
  for (const language of languages) {
    if (!RIFTBOUND_LANGUAGES.includes(language)) {
      warn(`riftbound has no ${language} cards; skipping`)
      continue
    }
    const started = Date.now()
    const fetchedAt = new Date().toISOString()
    try {
      const response = await downloadChineseCards(options.force ?? false)
      if (response.code !== 0) throw new Error(`playloltcg: code ${response.code} (${response.message ?? 'no message'})`)
      const rawCards = response.result?.list ?? []
      if (rawCards.length === 0) throw new Error('playloltcg returned no cards')
      const total = response.result?.total ?? rawCards.length
      if (total > rawCards.length) {
        warn(`playloltcg says ${total} cards but one page held ${rawCards.length}; raise PLAYLOLTCG_PAGE_SIZE`)
      }

      const { file, skipped } = normalizeRiftboundLanguage(language, rawCards, base, fetchedAt)
      step(
        `${language}: ${Object.keys(file.cards).length} of ${base.cards.length} catalog card(s) localized ` +
          `from ${rawCards.length} Chinese row(s), ${formatDuration(Date.now() - started)}`,
      )
      for (const [reason, count] of Object.entries(skipped)) {
        if (count > 0) step(`${language}: skipped ${count} (${reason})`)
      }
      const missing = base.cards.length - Object.keys(file.cards).length
      if (missing > 0) step(`${language}: ${missing} catalog card(s) have no Chinese printing; they stay English`)
      yield file
    } catch (error) {
      warn(`${language}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
