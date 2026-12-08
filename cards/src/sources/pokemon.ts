/**
 * Pokémon TCG — TCGdex (MIT): one GraphQL POST for the English catalog, one
 * REST list per localized language.
 *
 * The REST `/v2/en/sets` list has no `releaseDate`, so cards *and* sets are
 * asked for in the same query: ~23.5k English cards, ~6 MB, a couple of
 * seconds. Card text is deliberately not fetched — attacks/abilities would
 * triple the file for something no overlay renders.
 *
 * The localized half cannot go through GraphQL at all: `lang` is not a field
 * on TCGdex's card filters, and neither a `?lang=fr` query parameter nor an
 * `Accept-Language` header changes the answer — the schema is English-only
 * and silently ignores both. Every language therefore comes from the REST
 * brief list `GET /v2/<lang>/cards` (~2 MB of `{ id, localId, name, image? }`),
 * whose card ids are byte-identical to the English ones, so its entries key
 * straight into the base catalog and the sidecar stays a thin overlay.
 *
 * A sidecar also says WHICH cards the language prints: a card is printed in
 * a language when its sidecar carries it (the app API's card languages), so
 * a card that changes nothing there is kept as an empty entry, and the sets
 * TCGdex never translated get their cards from `POKEMON_SET_LANGUAGES`.
 *
 * Two optional hooks extend the fetch (`PokemonFetchHooks`), and a build
 * without them writes TCGdex's catalog alone: `fallbackImages` gives an image
 * from elsewhere to the cards TCGdex lists without a scan (they are skipped
 * as `no_image` otherwise), and `extraCards` appends sets and cards from
 * another source (`withPokemonJapan`).
 *
 * Everything above the `Network` heading is pure.
 */
import {
  compact,
  compactExtra,
  downloadRaw,
  fetchJson,
  formatDuration,
  postJson,
  step,
  warn,
  writeRaw,
  type SourceOptions,
} from '../fetch'
import { GAME_CATALOG_LANGUAGE_FILE_VERSION } from '../types'
import { POKEMON_SET_LANGUAGES } from './pokemon-set-languages'
import type {
  CatalogLanguageFile,
  CatalogSet,
  CatalogTranslation,
  GameCatalogFile,
  OverlayCard,
} from '../types'

const GRAPHQL_URL = 'https://api.tcgdex.net/v2/graphql'

const QUERY = `{
  cards { id localId name image rarity category hp types stage illustrator dexId regulationMark trainerType energyType set { id name } }
  sets { id name releaseDate logo tcgOnline serie { id name } cardCount { official total } }
}`

export const POKEMON_SOURCE = {
  name: 'TCGdex',
  url: 'https://tcgdex.dev',
  license: 'MIT',
  attribution: 'Card data and images from TCGdex. Pokémon TCG is © The Pokémon Company / Nintendo.',
} as const

// ---------------------------------------------------------------------------
// Raw shapes
// ---------------------------------------------------------------------------

export interface TcgdexCard {
  id: string
  localId?: string
  name: string
  image?: string | null
  rarity?: string | null
  category?: string | null
  hp?: number | null
  types?: string[] | null
  stage?: string | null
  illustrator?: string | null
  /** National Pokédex numbers of the Pokémon on the card (two on a TAG TEAM). */
  dexId?: number[] | null
  /** The regulation mark printed bottom left ('G'), Sword & Shield onwards: what Standard rotates on. */
  regulationMark?: string | null
  /** 'Item' | 'Supporter' | 'Stadium' | 'Tool' ... on a Trainer. */
  trainerType?: string | null
  /** 'Normal' | 'Special' on an Energy. */
  energyType?: string | null
  set?: { id: string; name: string } | null
}

export interface TcgdexSet {
  id: string
  name: string
  releaseDate?: string | null
  logo?: string | null
  /** The PTCG Live abbreviation ('OBF'), when TCGdex has one. */
  tcgOnline?: string | null
  /** TCGdex series; 'tcgp' is Pokémon TCG Pocket (the mobile game), not the physical TCG. */
  serie?: { id: string; name?: string | null } | null
  cardCount?: { official?: number | null; total?: number | null } | null
}

/** Series ids that are not the physical Pokémon TCG and are left out of the catalog. */
export const EXCLUDED_POKEMON_SERIES = new Set(['tcgp'])

/**
 * PTCG Live set abbreviations TCGdex does not carry (`tcgOnline` stops at
 * the Sword & Shield era). Players paste decklists straight from PTCG Live
 * ("4 Charizard ex OBF 125"), so these are what a decklist set code looks
 * like. Keyed by the TCGdex set id.
 */
export const PTCGL_SET_CODES: Readonly<Record<string, string[]>> = {
  swsh12: ['SIT'],
  'swsh12.5': ['CRZ'],
  svp: ['PR-SV', 'SVP'],
  sv01: ['SVI'],
  sv02: ['PAL'],
  sv03: ['OBF'],
  'sv03.5': ['MEW'],
  sv04: ['PAR'],
  'sv04.5': ['PAF'],
  sv05: ['TEF'],
  sv06: ['TWM'],
  'sv06.5': ['SFA'],
  sv07: ['SCR'],
  sv08: ['SSP'],
  'sv08.5': ['PRE'],
  sv09: ['JTG'],
  sv10: ['DRI'],
  'sv10.5b': ['BLK'],
  'sv10.5w': ['WHT'],
  me01: ['MEG'],
  me02: ['PFL'],
  'me02.5': ['ASC'],
  // Not on PTCG Live: the code printed on the cards.
  '2026me': ['M26'],
}

export interface TcgdexPayload {
  cards: TcgdexCard[]
  sets: TcgdexSet[]
}

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

/** The identity ids the web app's game registry knows for Pokémon. */
const POKEMON_TYPES = new Set([
  'grass',
  'fire',
  'water',
  'lightning',
  'psychic',
  'fighting',
  'darkness',
  'metal',
  'dragon',
  'fairy',
  'colorless',
])

export type PokemonSkipReason = 'no_image' | 'no_set' | 'no_category' | 'excluded_series'

/** TCGdex spells it 'Pokemon'; the overlays show the accented label. */
export function pokemonType(category: string): string {
  return category === 'Pokemon' ? 'Pokémon' : category
}

/** A card's two image URLs, when they come from somewhere else than TCGdex (a `fallbackImages` hook). */
export interface PokemonCardImages {
  small: string
  large: string
}

export function normalizePokemonCard(raw: TcgdexCard, fallback?: PokemonCardImages): OverlayCard | PokemonSkipReason {
  const image = (raw.image ?? '').trim()
  if (image === '' && !fallback) return 'no_image'
  if (!raw.set?.id) return 'no_set'
  const category = (raw.category ?? '').trim()
  if (category === '') return 'no_category'

  const type = pokemonType(category)
  const colors = (raw.types ?? []).map((value) => value.toLowerCase()).filter((value) => POKEMON_TYPES.has(value))

  const dexIds = (raw.dexId ?? []).filter((n) => Number.isInteger(n) && n > 0)
  const extra = compactExtra({
    hp: typeof raw.hp === 'number' ? raw.hp : undefined,
    identityIgnored: category === 'Energy' ? true : undefined,
    // Strings: an extra holds string arrays, and these are only ever compared.
    dexId: dexIds.length > 0 ? dexIds.map(String) : undefined,
    regulationMark: raw.regulationMark?.trim() || undefined,
    trainerType: raw.trainerType?.trim() || undefined,
    energyType: raw.energyType?.trim() || undefined,
  })

  return compact<OverlayCard>({
    id: raw.id,
    name: raw.name,
    setCode: raw.set.id,
    setName: raw.set.name,
    number: raw.localId ?? '',
    rarity: raw.rarity ?? undefined,
    type,
    subtypes: raw.stage ? [raw.stage] : undefined,
    colors: [...new Set(colors)],
    artist: raw.illustrator ?? undefined,
    // `image` is an extension-less base URL; the quality suffix picks the file.
    imageSmall: image ? `${image}/low.webp` : fallback!.small,
    imageLarge: image ? `${image}/high.webp` : fallback!.large,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

function setAliases(code: string, raw: TcgdexSet | undefined): string[] | undefined {
  const aliases = new Set<string>()
  if (raw?.tcgOnline) aliases.add(raw.tcgOnline)
  for (const alias of PTCGL_SET_CODES[code] ?? []) aliases.add(alias)
  aliases.delete(code)
  return aliases.size > 0 ? [...aliases] : undefined
}

export function normalizePokemonSets(rawSets: TcgdexSet[], cards: OverlayCard[]): CatalogSet[] {
  const counts = new Map<string, number>()
  for (const card of cards) counts.set(card.setCode, (counts.get(card.setCode) ?? 0) + 1)

  const byId = new Map(rawSets.map((set) => [set.id, set]))
  const sets: CatalogSet[] = []
  for (const [code, cardCount] of counts) {
    const raw = byId.get(code)
    sets.push(
      compact<CatalogSet>({
        code,
        name: raw?.name ?? code,
        releaseDate: raw?.releaseDate ?? undefined,
        cardCount,
        aliases: setAliases(code, raw),
        series: raw?.serie?.name?.trim() || undefined,
        // Set symbols 404 on TCGdex; the set logo is the reliable asset.
        iconUrl: raw?.logo ? `${raw.logo}.webp` : undefined,
      }),
    )
  }
  return sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
}

/**
 * `fallbackImages` (card id -> images) gives the cards TCGdex has no scan of
 * an image from elsewhere (a `fallbackImages` hook); the rest are skipped as
 * `no_image`.
 */
export function normalizePokemon(
  raw: TcgdexPayload,
  fetchedAt = new Date().toISOString(),
  fallbackImages: ReadonlyMap<string, PokemonCardImages> = new Map(),
): { file: GameCatalogFile; skipped: Record<PokemonSkipReason, number> } {
  const cards: OverlayCard[] = []
  const skipped: Record<PokemonSkipReason, number> = { no_image: 0, no_set: 0, no_category: 0, excluded_series: 0 }
  const excludedSets = new Set(
    (raw.sets ?? []).filter((set) => set.serie?.id && EXCLUDED_POKEMON_SERIES.has(set.serie.id)).map((set) => set.id),
  )
  for (const card of raw.cards ?? []) {
    if (card.set?.id && excludedSets.has(card.set.id)) {
      skipped.excluded_series += 1
      continue
    }
    const normalized = normalizePokemonCard(card, fallbackImages.get(card.id))
    if (typeof normalized === 'string') skipped[normalized] += 1
    else cards.push(normalized)
  }
  return {
    file: {
      gameId: 'pokemon',
      version: 1,
      fetchedAt,
      source: { ...POKEMON_SOURCE },
      sets: normalizePokemonSets(raw.sets ?? [], cards),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Localized catalogs (pure half)
// ---------------------------------------------------------------------------

/**
 * The languages TCGdex actually prints, English aside. Its docs advertise a
 * longer list (nl, pl, ru, ja, ko, zh-tw, zh-cn, pt-br, id, th), but every
 * one of those 404s on a modern set today while these five answer 200, so
 * asking for them would only buy a failed request per fetch.
 */
export const POKEMON_LANGUAGES: readonly string[] = ['fr', 'de', 'es', 'it', 'pt'] as const

/** One entry of the REST brief list `GET /v2/<lang>/cards`. */
export interface TcgdexBriefCard {
  id: string
  localId?: string
  /** Localized card name. */
  name: string
  /**
   * Localized CDN base, extension-less like the GraphQL one. Absent for the
   * cards this language has no scan of (`{"id":"exu-!","name":"Zarbi"}`),
   * which localize their name only.
   */
  image?: string | null
}

/** One entry of `GET /v2/<lang>/sets`; only the localized name is used. */
export interface TcgdexBriefSet {
  id: string
  name: string
}

export type PokemonLanguageSkipReason = 'not_in_catalog'

/**
 * Fold one language's brief list into a sidecar on `base`. Only the fields
 * the language actually changes are emitted: the art always counts (the
 * localized scan is a different file on the CDN, `/fr/` instead of `/en/`),
 * the name only when it reads differently — a lot of Pokémon keep their
 * English name in French or Italian, and storing those would double the
 * file for nothing. Such a card is still an (empty) entry: it IS printed in
 * the language.
 *
 * `printedSets`: sets released in this language whose cards TCGdex lists
 * only in part, or not at all (`POKEMON_SET_LANGUAGES`); every base card of
 * theirs the list missed is added as an empty entry.
 */
export function normalizePokemonLanguage(
  language: string,
  rawCards: TcgdexBriefCard[],
  rawSets: TcgdexBriefSet[],
  base: GameCatalogFile,
  fetchedAt = new Date().toISOString(),
  printedSets: ReadonlySet<string> = pokemonSetsPrintedIn(language),
): { file: CatalogLanguageFile; skipped: Record<PokemonLanguageSkipReason, number>; fromSets: number } {
  const baseCards = new Map(base.cards.map((card) => [card.id, card]))
  const cards: Record<string, CatalogTranslation> = {}
  const skipped: Record<PokemonLanguageSkipReason, number> = { not_in_catalog: 0 }

  for (const raw of rawCards ?? []) {
    // TCGdex's per-language list also carries cards the base catalog dropped
    // (no English scan, TCG Pocket); a sidecar can only override a card the
    // base file has, so those are counted and forgotten.
    const baseCard = baseCards.get(raw.id)
    if (!baseCard) {
      skipped.not_in_catalog += 1
      continue
    }

    const image = (raw.image ?? '').trim()
    const name = raw.name.trim()
    const translation = compact<CatalogTranslation>({
      name: name !== '' && name !== baseCard.name ? name : undefined,
      // Same quality suffixes as the base fetcher: the URL is a directory.
      imageSmall: image === '' ? undefined : `${image}/low.webp`,
      imageLarge: image === '' ? undefined : `${image}/high.webp`,
    })
    cards[raw.id] = translation
  }

  let fromSets = 0
  for (const card of base.cards) {
    if (cards[card.id] || !printedSets.has(card.setCode)) continue
    cards[card.id] = {}
    fromSets += 1
  }

  // Set names are one extra 30 KB request per language and the room manager
  // shows them next to every card, so they are worth carrying.
  const baseSets = new Map(base.sets.map((set) => [set.code, set.name]))
  const sets: Record<string, string> = {}
  for (const raw of rawSets ?? []) {
    const baseName = baseSets.get(raw.id)
    if (baseName === undefined) continue
    const name = raw.name.trim()
    if (name === '' || name === baseName) continue
    sets[raw.id] = name
  }

  return {
    file: compact<CatalogLanguageFile>({
      gameId: 'pokemon',
      version: GAME_CATALOG_LANGUAGE_FILE_VERSION,
      language,
      fetchedAt,
      source: { ...POKEMON_SOURCE },
      sets: Object.keys(sets).length > 0 ? sets : undefined,
      cards,
    }),
    skipped,
    fromSets,
  }
}

/** The set codes `POKEMON_SET_LANGUAGES` says were released in `language`. */
export function pokemonSetsPrintedIn(language: string): ReadonlySet<string> {
  return new Set(
    Object.entries(POKEMON_SET_LANGUAGES)
      .filter(([, languages]) => languages.includes(language))
      .map(([code]) => code),
  )
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

interface GraphQlResponse {
  data?: TcgdexPayload
  errors?: { message: string }[]
}

/**
 * What a build may add to the TCGdex catalog (see the header). Each hook is
 * expected to handle its own failures: a hook that throws fails the fetch.
 */
export interface PokemonFetchHooks {
  /** Images for the cards of `payload` TCGdex has no scan of, by card id. */
  fallbackImages?: (payload: TcgdexPayload, options: SourceOptions) => Promise<ReadonlyMap<string, PokemonCardImages>>
  /** Sets and cards from another source, appended with `withPokemonJapan`. */
  extraCards?: (options: SourceOptions) => Promise<{ sets: CatalogSet[]; cards: OverlayCard[] }>
}

export async function fetchPokemon(options: SourceOptions = {}, hooks: PokemonFetchHooks = {}): Promise<GameCatalogFile> {
  const fetchedAt = new Date().toISOString()
  step('POST api.tcgdex.net/v2/graphql (cards + sets)')
  const response = await postJson<GraphQlResponse>(
    GRAPHQL_URL,
    { query: QUERY },
    { label: 'tcgdex graphql', timeoutMs: 300_000 },
  )
  if (response.errors?.length) throw new Error(`TCGdex GraphQL: ${response.errors.map((e) => e.message).join('; ')}`)
  const payload = response.data
  if (!payload?.cards?.length) throw new Error('TCGdex returned no cards')

  await writeRaw('pokemon', 'tcgdex-cards.json', JSON.stringify(payload))
  step(`received ${payload.cards.length} cards and ${payload.sets?.length ?? 0} sets`)

  const fallbackImages = hooks.fallbackImages ? await hooks.fallbackImages(payload, options) : undefined
  const { file, skipped } = normalizePokemon(payload, fetchedAt, fallbackImages)
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  const undated = file.sets.filter((set) => !set.releaseDate).length
  if (undated > 0) warn(`${undated} set(s) have no releaseDate upstream; they sort last`)

  if (!hooks.extraCards) return file
  return withPokemonJapan(file, await hooks.extraCards(options))
}

/**
 * The catalog with more sets and cards appended (Japan's own, say); sets stay
 * newest first. A set TCGdex lists itself, by code or by name, is not appended
 * again (`sources/pokemon-classic.ts` fills in for sets it may get later).
 */
export function withPokemonJapan(
  file: GameCatalogFile,
  japan: { sets: CatalogSet[]; cards: OverlayCard[] },
): GameCatalogFile {
  if (japan.cards.length === 0) return file
  const codes = new Set(file.sets.map((set) => set.code))
  const names = new Set(file.sets.map((set) => set.name))
  const listed = new Set(
    japan.sets.filter((set) => codes.has(set.code) || (!set.language && names.has(set.name))).map((set) => set.code),
  )
  const sets = [...file.sets, ...japan.sets.filter((set) => !listed.has(set.code))].sort(
    (a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code),
  )
  return { ...file, sets, cards: [...file.cards, ...japan.cards.filter((card) => !listed.has(card.setCode))] }
}

const REST_URL = 'https://api.tcgdex.net/v2'

/**
 * One sidecar per requested language, each from its own pair of REST calls —
 * TCGdex has no bulk that carries several languages at once, so this
 * generator is simply sequential (five languages, ~2 MB each, a few seconds).
 * A language that fails is warned about and skipped rather than aborting the
 * rest: the sidecars are independent files, and a missing one only means
 * that language falls back to the English catalog.
 */
export async function* fetchPokemonLanguages(
  languages: string[],
  base: GameCatalogFile,
  options: SourceOptions = {},
): AsyncGenerator<CatalogLanguageFile> {
  for (const language of languages) {
    if (!POKEMON_LANGUAGES.includes(language)) {
      warn(`tcgdex has no ${language} cards; skipping`)
      continue
    }
    const started = Date.now()
    const fetchedAt = new Date().toISOString()
    try {
      // The card list is ~2 MB, so it goes through the raw cache like every
      // other big download; the sets list is 30 KB and is just re-fetched.
      const rawFile = await downloadRaw(
        'pokemon',
        `tcgdex-cards.${language}.json`,
        `${REST_URL}/${language}/cards`,
        { force: options.force, label: `tcgdex ${language} cards` },
      )
      const rawCards = (await Bun.file(rawFile).json()) as TcgdexBriefCard[]
      if (!Array.isArray(rawCards) || rawCards.length === 0) throw new Error(`TCGdex returned no ${language} cards`)

      const rawSets = await fetchJson<TcgdexBriefSet[]>(`${REST_URL}/${language}/sets`, {
        label: `tcgdex ${language} sets`,
      })
      await writeRaw('pokemon', `tcgdex-sets.${language}.json`, JSON.stringify(rawSets))

      const { file, skipped, fromSets } = normalizePokemonLanguage(language, rawCards, rawSets, base, fetchedAt)
      step(
        `${language}: ${Object.keys(file.cards).length - fromSets} of ${rawCards.length} card(s) from TCGdex, ` +
          `${fromSets} more from the sets released in ${language}, ` +
          `${Object.keys(file.sets ?? {}).length} set name(s), ${formatDuration(Date.now() - started)}`,
      )
      for (const [reason, count] of Object.entries(skipped)) {
        if (count > 0) step(`${language}: skipped ${count} (${reason})`)
      }
      yield file
    } catch (error) {
      warn(`${language}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
