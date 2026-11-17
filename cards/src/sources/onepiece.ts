/**
 * One Piece Card Game — the `buhbbl/punk-records` dataset, which is Bandai's
 * own card list scraped by `Coko7/vegapull` and republished as static JSON:
 *
 *   raw.githubusercontent.com/buhbbl/punk-records/main/<lang>/packs.json
 *   raw.githubusercontent.com/buhbbl/punk-records/main/<lang>/data/<packId>.json
 *
 * 60 pack files, ~2.9 MB, 4.8k printings, regenerated automatically every
 * Thursday. Because it is generated from Bandai's HTML, its field semantics
 * are Bandai's — including the one trap below.
 *
 * `cost` IS LIFE ON LEADERS. Bandai's card list renders one slot whose label
 * reads `Cost` on a Character and `Life` on a Leader, so the dataset carries
 * both in `cost`. A Leader's 5 is not a five-cost card, it is the five Life
 * cards its controller starts the game with (Comprehensive Rules 2-9-2), so
 * this module emits `cost: null` and `extra.life` for Leaders.
 *
 * THE OFFICIAL IMAGES CANNOT BE HOTLINKED. Every Bandai card-list host sends
 * `Cross-Origin-Resource-Policy: same-site`, so a browser on our origin
 * refuses to render them — there is no referer check to work around, the
 * header simply forbids the cross-site load. The art therefore comes from the
 * two community CDNs the rest of this game's ecosystem already runs on:
 * Limitless' WebP renditions and optcgapi's mirror of the same Bandai PNGs.
 *
 * NEITHER CDN IS COMPLETE, AND THEY DISAGREE ABOUT DIFFERENT CARDS. Measured
 * over a sample of both kinds of card:
 *
 *   plain printings   both CDNs have every one
 *   alt arts          Limitless had 68%, optcgapi 74%, together 92% of a
 *                     120-card sample — and roughly 8% are on NEITHER
 *   PRB sets          Limitless has none of them at all
 *
 * So the choice cannot be made per set, nor by a rule about the `_pN` / `_rN`
 * suffix. Plain printings take Limitless (smaller WebP) wherever the set is
 * covered; every alt art is asked for individually, and one that neither CDN
 * answers for is dropped rather than shipped as a broken image — the card it
 * reprints is already in the catalog under its plain id, so a decklist still
 * resolves and only the extra artwork is lost. See `resolveOnePieceArt`.
 *
 * `_pN` / `_rN` ARE ALT ARTS, NOT CARDS. 2059 of the 4844 entries are a
 * parallel or reprint artwork of a card that already exists — `OP01-001_p1`
 * is Zoro again. They are kept as their own rows (the art is what an overlay
 * shows, and card recognition needs one row per artwork), but their collector
 * number keeps the suffix so the plain `OP01-001` stays the row a pasted
 * decklist resolves to.
 *
 * SETS COME FROM THE CARD ID, NOT THE PACK. A booster pack file contains
 * reprints from other sets — pack 569105 alone spans OP05, OP01-OP04 and
 * ST01 — so `setCode` is parsed off the card id, and `packs.json` only
 * supplies the names.
 *
 * Everything above the `Network` heading is pure.
 */
import {
  RAW_CACHE_MAX_AGE_MS,
  compact,
  compactExtra,
  decodeEntities,
  fetchJson,
  fileAgeMs,
  formatDuration,
  rawPath,
  step,
  urlOk,
  warn,
  writeRaw,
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

const REPO_RAW = 'https://raw.githubusercontent.com/buhbbl/punk-records/main'
const REPO_API = 'https://api.github.com/repos/buhbbl/punk-records'

/** Limitless' WebP renditions: 600x838, ~96 KB, cached, no CORP header. */
const LIMITLESS_CDN = 'https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com/one-piece'

/** optcgapi's mirror of Bandai's own PNGs, served (mislabelled) as .jpg. */
const OPTCG_CDN = 'https://optcgapi.com/media/static/Card_Images'

export const ONEPIECE_SOURCE = {
  name: 'Punk Records (vegapull)',
  url: 'https://github.com/buhbbl/punk-records',
  license: 'Pipeline AGPL-3.0; card data © Bandai / Shueisha',
  attribution:
    'ONE PIECE CARD GAME © Eiichiro Oda/Shueisha, Toei Animation, Bandai Namco Entertainment Inc. ' +
    'Card data via Punk Records / vegapull; card images via Limitless TCG and optcgapi. ' +
    'Inkwell Overlay is not produced by, endorsed by, or affiliated with Bandai, Shueisha or Toei Animation.',
} as const

/**
 * Release dates per set code. Bandai publishes none anywhere machine-readable
 * and the dataset carries none, so the web app would otherwise sort every set
 * equally and show them alphabetically. Dates are the English release.
 * A new set is one line here; an unlisted one simply sorts last.
 */
export const ONEPIECE_RELEASE_DATES: Readonly<Record<string, string>> = {
  OP01: '2022-12-02', OP02: '2023-03-10', OP03: '2023-06-30', OP04: '2023-09-22',
  OP05: '2023-12-08', OP06: '2024-03-15', OP07: '2024-06-28', OP08: '2024-09-13',
  OP09: '2024-12-13', OP10: '2025-03-21', OP11: '2025-06-06', OP12: '2025-08-22',
  OP13: '2025-11-07', OP14: '2026-01-16', OP15: '2026-04-03', OP16: '2026-06-12',
  OP17: '2026-08-28',
  EB01: '2024-05-03', EB02: '2025-05-09', EB03: '2026-02-20', EB04: '2026-01-16',
  PRB01: '2024-11-08', PRB02: '2025-10-03',
  ST01: '2022-12-02', ST02: '2022-12-02', ST03: '2022-12-02', ST04: '2022-12-02',
  ST05: '2023-02-03', ST06: '2023-03-10', ST07: '2023-06-30', ST08: '2023-08-11',
  ST09: '2023-08-11', ST10: '2023-11-10', ST11: '2024-02-02', ST12: '2024-03-15',
  ST13: '2024-04-19', ST14: '2024-08-16', ST15: '2024-10-25', ST16: '2024-10-25',
  ST17: '2024-10-25', ST18: '2024-10-25', ST19: '2024-10-25', ST20: '2024-10-25',
  ST21: '2025-03-14', ST22: '2025-09-05', ST23: '2025-06-06', ST24: '2025-06-06',
  ST25: '2025-06-06', ST26: '2025-06-06', ST27: '2025-06-06', ST28: '2025-06-06',
  ST29: '2026-01-16', ST30: '2026-06-12', ST31: '2026-07-31', ST32: '2026-07-31',
  ST33: '2026-07-31', ST34: '2026-07-31', ST35: '2026-07-31', ST36: '2026-07-31',
}

/** Set codes `packs.json` cannot name, because their pack carries no label. */
export const ONEPIECE_SET_NAMES: Readonly<Record<string, string>> = {
  P: 'Promotion card',
}

/** The six colours, lowercased into the identity option ids the web app uses. */
export const ONEPIECE_COLORS: readonly string[] = [
  'red', 'green', 'blue', 'purple', 'black', 'yellow',
] as const

const COLOR_SET = new Set(ONEPIECE_COLORS)

/** Only Leader cards have Life (Comprehensive Rules 2-9-3). */
export const ONEPIECE_LEADER_CATEGORY = 'Leader'

// ---------------------------------------------------------------------------
// Raw shapes
// ---------------------------------------------------------------------------

export interface PunkRecordsCard {
  /** 'OP01-001', 'ST01-004', 'P-038'; '_p1' / '_r1' suffix on alt arts. */
  id: string
  pack_id: string
  name: string
  /** 'Leader' | 'Character' | 'Event' | 'Stage'. */
  category: string
  rarity?: string | null
  /** One or two of Red / Green / Blue / Purple / Black / Yellow. */
  colors?: string[] | null
  /** Play cost — except on a Leader, where it is starting Life. */
  cost?: number | null
  power?: number | null
  counter?: number | null
  /** Strike / Slash / Special / Ranged / Wisdom. */
  attributes?: string[] | null
  /** Bandai calls these "Type": the crew and faction traits. */
  types?: string[] | null
  effect?: string | null
  trigger?: string | null
  /** Rotation block, 1-5. */
  block_number?: number | null
  img_url?: string | null
  img_full_url?: string | null
}

export interface PunkRecordsPack {
  id: string
  raw_title?: string | null
  title_parts?: {
    /** 'OP-01', 'ST-01', 'PRB-01', or the compound 'OP14-EB04'. */
    label?: string | null
    prefix?: string | null
    title?: string | null
  } | null
}

/** `packs.json` is an object keyed by pack id, not an array. */
export type PunkRecordsPacks = Record<string, PunkRecordsPack>

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

/** 'OP01-001_p1' -> 'OP01'. Everything before the first dash. */
export function onePieceSetCode(cardId: string): string {
  const match = /^([A-Z]+[0-9]*)-/.exec(cardId.trim())
  return match?.[1] ?? ''
}

/** 'OP01-001_p1' -> '001_p1'. The suffix stays, so alt arts stay distinct. */
export function onePieceNumber(cardId: string): string {
  const id = cardId.trim()
  const dash = id.indexOf('-')
  return dash === -1 ? id : id.slice(dash + 1)
}

/** 'OP01-001_p1' -> 'OP01-001'. The card a decklist line means. */
export function onePieceBaseId(cardId: string): string {
  return cardId.trim().replace(/_[pr]\d+$/, '')
}

/**
 * Image URLs for a printing.
 *
 * Limitless keys its art by set folder and the full printing id with a
 * language suffix, and serves WebP at the same 600x838 as Bandai's PNG at
 * roughly 40% of the bytes — so it is the default wherever it has the set.
 * optcgapi mirrors Bandai's PNGs under a flat namespace (and serves them
 * with a `.jpg` name, which is cosmetic) and covers the sets Limitless does
 * not. Neither has a thumbnail rendition, so small is large.
 */
/** The Limitless URL for a printing, which is what the probe asks for. */
export function limitlessUrl(cardId: string, setCode: string, language: 'EN' | 'JP' = 'EN'): string {
  return `${LIMITLESS_CDN}/${setCode}/${cardId}_${language}.webp`
}

export function onePieceImageUrls(
  cardId: string,
  setCode: string,
  onLimitless: boolean,
  language: 'EN' | 'JP' = 'EN',
): { small: string; large: string } {
  const url = onLimitless ? limitlessUrl(cardId, setCode, language) : `${OPTCG_CDN}/${cardId}.jpg`
  return { small: url, large: url }
}

/**
 * Set code -> set name, from the pack labels.
 *
 * A label is `OP-01` and a card id says `OP01`, so the dash comes out. Two
 * packs carry the compound label `OP14-EB04` because that product was a
 * joint release: both halves are registered, since cards of each set are in
 * the file.
 */
export function onePieceSetNames(packs: PunkRecordsPacks): Map<string, string> {
  const names = new Map<string, string>(Object.entries(ONEPIECE_SET_NAMES))
  for (const pack of Object.values(packs ?? {})) {
    const label = pack.title_parts?.label?.trim()
    const rawTitle = pack.title_parts?.title?.trim() || pack.raw_title?.trim()
    const title = rawTitle ? decodeEntities(rawTitle) : rawTitle
    if (!label || !title) continue
    for (const token of label.split('-')) {
      // 'OP-01' splits to ['OP','01'] and 'OP14-EB04' to ['OP14','EB04']: a
      // bare prefix or a bare number is not a set code, a mix of both is.
      if (/^[A-Z]+[0-9]+$/.test(token) && !names.has(token)) names.set(token, title)
    }
    const joined = label.replace(/-/g, '')
    if (/^[A-Z]+[0-9]+$/.test(joined) && !names.has(joined)) names.set(joined, title)
  }
  return names
}

/** Which CDN serves a printing's art. */
export type OnePieceArtSource = 'limitless' | 'optcg'

export type OnePieceSkipReason = 'no_id' | 'no_set' | 'no_name' | 'no_art'

export function normalizeOnePieceCard(
  raw: PunkRecordsCard,
  setNames: ReadonlyMap<string, string> = new Map(),
  /**
   * Where each printing's art comes from, from `resolveOnePieceArt`. A
   * printing missing from this map has art on neither CDN and is dropped.
   */
  artSources: ReadonlyMap<string, OnePieceArtSource> = new Map(),
): OverlayCard | OnePieceSkipReason {
  const id = (raw.id ?? '').trim()
  if (id === '') return 'no_id'
  const setCode = onePieceSetCode(id)
  if (setCode === '') return 'no_set'
  // The dataset carries Bandai's HTML verbatim, so 48 card names arrive as
  // 'Ace &amp; Newgate'. Nothing downstream re-renders them as HTML.
  const name = decodeEntities((raw.name ?? '').trim())
  if (name === '') return 'no_name'
  const artSource = artSources.get(id)
  if (!artSource) return 'no_art'

  const category = (raw.category ?? '').trim()
  const isLeader = category === ONEPIECE_LEADER_CATEGORY
  const colors = (raw.colors ?? [])
    .map((color) => color.trim().toLowerCase())
    .filter((color) => COLOR_SET.has(color))
  const { small, large } = onePieceImageUrls(id, setCode, artSource === 'limitless')

  const extra = compactExtra({
    // The dataset puts starting Life in `cost` on Leaders; split them apart
    // so nothing downstream reads a Leader's Life as a play cost.
    life: isLeader ? (raw.cost ?? undefined) : undefined,
    power: raw.power ?? undefined,
    counter: raw.counter ?? undefined,
    attributes: (raw.attributes ?? []).length > 0 ? [...(raw.attributes ?? [])] : undefined,
    trigger: raw.trigger ? decodeEntities(raw.trigger.trim()) || undefined : undefined,
    block: raw.block_number ?? undefined,
    // The plain card an alt art reprints, so a decklist line and the art it
    // is shown with can be matched up.
    baseId: id !== onePieceBaseId(id) ? onePieceBaseId(id) : undefined,
  })

  return compact<OverlayCard>({
    id,
    name,
    setCode,
    setName: setNames.get(setCode) ?? setCode,
    number: onePieceNumber(id),
    rarity: raw.rarity?.trim() || undefined,
    type: category || 'Card',
    subtypes: (raw.types ?? []).length > 0 ? (raw.types ?? []).map(decodeEntities) : undefined,
    cost: isLeader ? null : (raw.cost ?? null),
    colors,
    text: raw.effect ? decodeEntities(raw.effect.trim()) || undefined : undefined,
    imageSmall: small,
    imageLarge: large,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

export function normalizeOnePieceSets(
  cards: readonly OverlayCard[],
  setNames: ReadonlyMap<string, string>,
): CatalogSet[] {
  const counts = new Map<string, number>()
  for (const card of cards) counts.set(card.setCode, (counts.get(card.setCode) ?? 0) + 1)

  const sets: CatalogSet[] = []
  for (const [code, cardCount] of counts) {
    sets.push(
      compact<CatalogSet>({
        code,
        name: setNames.get(code) ?? code,
        releaseDate: ONEPIECE_RELEASE_DATES[code],
        cardCount,
        // Players write 'OP-01' as often as 'OP01'; both should resolve.
        aliases: /^([A-Z]+)([0-9]+)$/.test(code) ? [code.replace(/^([A-Z]+)([0-9]+)$/, '$1-$2')] : undefined,
        // Bandai publishes no set symbol at a stable URL.
      }),
    )
  }
  return sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
}

export function normalizeOnePiece(
  rawCards: readonly PunkRecordsCard[],
  packs: PunkRecordsPacks,
  artSources: ReadonlyMap<string, OnePieceArtSource> = new Map(),
  fetchedAt = new Date().toISOString(),
): { file: GameCatalogFile; skipped: Record<OnePieceSkipReason, number> } {
  const setNames = onePieceSetNames(packs)
  const cards: OverlayCard[] = []
  const skipped: Record<OnePieceSkipReason, number> = { no_id: 0, no_set: 0, no_name: 0, no_art: 0 }

  for (const raw of rawCards) {
    const normalized = normalizeOnePieceCard(raw, setNames, artSources)
    if (typeof normalized === 'string') skipped[normalized] += 1
    else cards.push(normalized)
  }

  return {
    file: {
      gameId: 'onepiece',
      version: 1,
      fetchedAt,
      source: { ...ONEPIECE_SOURCE },
      sets: normalizeOnePieceSets(cards, setNames),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Localized catalogs (pure half)
// ---------------------------------------------------------------------------

/**
 * The languages punk-records carries, minus English. The dataset also holds
 * `english-asia` and `chinese-hongkong`, which differ from `english` and
 * `chinese-taiwan` only in which printings they list — not in the words on
 * a card — so they would buy a sidecar full of nothing.
 *
 * Simplified Chinese and Korean are printed but are not in this dataset;
 * they have their own Bandai regional sites and would need their own scrape.
 */
export const ONEPIECE_LANGUAGES: readonly string[] = ['ja', 'fr', 'zht', 'th'] as const

/** Our language code -> the dataset's folder name. */
export const ONEPIECE_LANGUAGE_DIRS: Readonly<Record<string, string>> = {
  ja: 'japanese',
  fr: 'french',
  zht: 'chinese-taiwan',
  th: 'thai',
}

/**
 * Languages whose art we can actually serve. Limitless publishes `_EN` and
 * `_JP` renditions and nothing else, and every localized image the dataset
 * points at is on a Bandai host that a browser will not load cross-site — so
 * for fr / zht / th a sidecar localizes the words and the English art stays,
 * which is exactly what the field-by-field fallback is for.
 */
export const ONEPIECE_LOCALIZED_ART: Readonly<Record<string, 'JP'>> = { ja: 'JP' }

export type OnePieceLanguageSkipReason = 'not_in_catalog' | 'nothing_localized'

export function normalizeOnePieceLanguage(
  language: string,
  rawCards: readonly PunkRecordsCard[],
  base: GameCatalogFile,
  artSources: ReadonlyMap<string, OnePieceArtSource> = new Map(),
  fetchedAt = new Date().toISOString(),
): { file: CatalogLanguageFile; skipped: Record<OnePieceLanguageSkipReason, number> } {
  const baseCards = new Map(base.cards.map((card) => [card.id, card]))
  const art = ONEPIECE_LOCALIZED_ART[language]
  const cards: Record<string, CatalogTranslation> = {}
  const skipped: Record<OnePieceLanguageSkipReason, number> = { not_in_catalog: 0, nothing_localized: 0 }

  for (const raw of rawCards) {
    const id = (raw.id ?? '').trim()
    const baseCard = baseCards.get(id)
    // A region prints alt arts the English run never got; a sidecar can only
    // override a card the base catalog has.
    if (!baseCard) {
      skipped.not_in_catalog += 1
      continue
    }

    const name = (raw.name ?? '').trim()
    // Only Limitless publishes a Japanese rendition; a card served from
    // optcgapi keeps the English scan the base catalog already points at.
    const images =
      art && artSources.get(id) === 'limitless' ? onePieceImageUrls(id, baseCard.setCode, true, art) : null
    const translation = compact<CatalogTranslation>({
      name: name !== '' && name !== baseCard.name ? name : undefined,
      imageSmall: images?.small !== baseCard.imageSmall ? images?.small : undefined,
      imageLarge: images?.large !== baseCard.imageLarge ? images?.large : undefined,
    })
    if (Object.keys(translation).length === 0) {
      skipped.nothing_localized += 1
      continue
    }
    cards[id] = translation
  }

  return {
    file: compact<CatalogLanguageFile>({
      gameId: 'onepiece',
      version: GAME_CATALOG_LANGUAGE_FILE_VERSION,
      language,
      fetchedAt,
      source: { ...ONEPIECE_SOURCE },
      cards,
    }),
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

async function fetchPacks(dir: string): Promise<PunkRecordsPacks> {
  return fetchJson<PunkRecordsPacks>(`${REPO_RAW}/${dir}/packs.json`, { label: `punk-records ${dir} packs` })
}

/**
 * The pack ids of one language folder. packs.json is the index, but the
 * dataset's automated update has published it as `{}` while the pack files
 * stayed (japanese/, since 2026-09-16), so an empty index falls back to
 * listing `<dir>/data/` through the GitHub contents API (unauthenticated, one
 * request, a 1000-entry cap far above the ~60 packs a language has).
 */
async function fetchPackIds(dir: string, packs: PunkRecordsPacks): Promise<string[]> {
  const indexed = Object.keys(packs)
  if (indexed.length > 0) return indexed
  const listing = await fetchJson<{ name: string; type: string }[]>(
    `${REPO_API}/contents/${dir}/data`,
    { label: `punk-records ${dir} data listing` },
  )
  const ids = listing
    .filter((entry) => entry.type === 'file' && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
  if (ids.length > 0) warn(`${dir}/packs.json is empty upstream; listed ${ids.length} pack file(s) instead`)
  return ids
}

async function fetchPackCards(dir: string, packIds: readonly string[]): Promise<PunkRecordsCard[]> {
  const cards: PunkRecordsCard[] = []
  for (const packId of packIds) {
    const pack = await fetchJson<PunkRecordsCard[]>(`${REPO_RAW}/${dir}/data/${packId}.json`, {
      label: `punk-records ${dir} ${packId}`,
    })
    if (Array.isArray(pack)) cards.push(...pack)
  }
  return cards
}

/**
 * Where each printing's art actually is, resolved by asking the two CDNs.
 *
 * Two passes, because the two kinds of printing behave differently (see the
 * file header):
 *
 *   1. One plain printing per set says whether Limitless carries that set at
 *      all — it carries none of the PRB premium sets. Every plain printing in
 *      a covered set is then taken on trust, and the rest go to optcgapi;
 *      sampling found no plain printing missing from either CDN.
 *   2. Every alt art is asked for by name, Limitless first and optcgapi
 *      second. Roughly a third are missing from each and about 8% from both,
 *      and which ones is not predictable from the id.
 *
 * A printing that answers nowhere is simply absent from the result, and
 * `normalizeOnePieceCard` drops it.
 *
 * The answers are cached in the raw directory, because this is a few thousand
 * requests and nothing about it changes between two runs on the same day.
 */
export async function resolveOnePieceArt(
  cards: readonly PunkRecordsCard[],
  options: SourceOptions = {},
): Promise<Map<string, OnePieceArtSource>> {
  const cachePath = rawPath('onepiece', 'art-sources.json')
  if (!options.force) {
    const age = await fileAgeMs(cachePath)
    if (age !== null && age < RAW_CACHE_MAX_AGE_MS) {
      const cached = (await Bun.file(cachePath).json()) as Record<string, OnePieceArtSource>
      step(`reusing cached art sources (${formatDuration(age)} old, ${Object.keys(cached).length} printings)`)
      return new Map(Object.entries(cached))
    }
  }

  const bySet = new Map<string, { plain: PunkRecordsCard[]; alts: PunkRecordsCard[] }>()
  for (const card of cards) {
    const setCode = onePieceSetCode(card.id ?? '')
    if (setCode === '') continue
    const entry = bySet.get(setCode) ?? { plain: [], alts: [] }
    if (card.id === onePieceBaseId(card.id)) entry.plain.push(card)
    else entry.alts.push(card)
    bySet.set(setCode, entry)
  }

  const sources = new Map<string, OnePieceArtSource>()
  const alts: PunkRecordsCard[] = []
  let limitlessSets = 0

  for (const [setCode, entry] of bySet) {
    const sample = entry.plain[0]
    const covered = sample ? await urlOk(limitlessUrl(sample.id, setCode)) : false
    if (covered) limitlessSets += 1
    for (const card of entry.plain) sources.set(card.id, covered ? 'limitless' : 'optcg')
    alts.push(...entry.alts)
  }
  step(`limitless covers ${limitlessSets} of ${bySet.size} sets; checking ${alts.length} alt art(s) individually`)

  const CONCURRENCY = 8
  let index = 0
  let missing = 0
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, alts.length) }, async () => {
      while (index < alts.length) {
        const card = alts[index++]!
        const setCode = onePieceSetCode(card.id)
        if (await urlOk(limitlessUrl(card.id, setCode))) sources.set(card.id, 'limitless')
        else if (await urlOk(`${OPTCG_CDN}/${card.id}.jpg`)) sources.set(card.id, 'optcg')
        else missing += 1
      }
    }),
  )

  const fromLimitless = [...sources.values()].filter((source) => source === 'limitless').length
  step(`${fromLimitless} image(s) from limitless, ${sources.size - fromLimitless} from optcgapi`)
  if (missing > 0) warn(`${missing} alt art(s) are on neither CDN and will be dropped`)

  await writeRaw('onepiece', 'art-sources.json', JSON.stringify(Object.fromEntries(sources)))
  return sources
}

export async function fetchOnePiece(options: SourceOptions = {}): Promise<GameCatalogFile> {
  const fetchedAt = new Date().toISOString()

  const packs = await fetchPacks('english')
  const packIds = await fetchPackIds('english', packs)
  if (packIds.length === 0) throw new Error('punk-records returned no packs')
  step(`${packIds.length} packs`)

  const rawCards = await fetchPackCards('english', packIds)
  if (rawCards.length === 0) throw new Error('punk-records returned no cards')
  step(`received ${rawCards.length} printings`)
  await writeRaw('onepiece', 'punk-records-english.json', JSON.stringify(rawCards))
  await writeRaw('onepiece', 'punk-records-packs.json', JSON.stringify(packs))

  const artSources = await resolveOnePieceArt(rawCards, options)

  const { file, skipped } = normalizeOnePiece(rawCards, packs, artSources, fetchedAt)
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  const undated = file.sets.filter((set) => !set.releaseDate).length
  if (undated > 0) warn(`${undated} set(s) have no release date in ONEPIECE_RELEASE_DATES; they sort last`)
  return file
}

/**
 * One sidecar per language, each a full pass over that region's pack files.
 * A language that fails is warned about and skipped: the sidecars are
 * independent, and a missing one only means that language falls back to the
 * English catalog.
 */
export async function* fetchOnePieceLanguages(
  languages: string[],
  base: GameCatalogFile,
  _options: SourceOptions = {},
): AsyncGenerator<CatalogLanguageFile> {
  // The English resolution decides the art host for the JP sidecar too:
  // Limitless keys `_EN` and `_JP` off the same paths, so a card it serves in
  // English is the one it serves in Japanese.
  const artSources = new Map<string, OnePieceArtSource>(
    base.cards.map((card) => [card.id, card.imageLarge.startsWith(LIMITLESS_CDN) ? 'limitless' : 'optcg']),
  )

  for (const language of languages) {
    const dir = ONEPIECE_LANGUAGE_DIRS[language]
    if (!dir) {
      warn(`punk-records has no ${language} cards; skipping`)
      continue
    }
    const fetchedAt = new Date().toISOString()
    try {
      const packs = await fetchPacks(dir)
      const rawCards = await fetchPackCards(dir, await fetchPackIds(dir, packs))
      if (rawCards.length === 0) throw new Error(`punk-records returned no ${language} cards`)
      await writeRaw('onepiece', `punk-records-${dir}.json`, JSON.stringify(rawCards))

      const { file, skipped } = normalizeOnePieceLanguage(language, rawCards, base, artSources, fetchedAt)
      step(`${language}: ${Object.keys(file.cards).length} of ${rawCards.length} printing(s) localized`)
      for (const [reason, count] of Object.entries(skipped)) {
        if (count > 0) step(`${language}: skipped ${count} (${reason})`)
      }
      yield file
    } catch (error) {
      warn(`${language}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
