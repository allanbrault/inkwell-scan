/**
 * Yu-Gi-Oh! — YGOPRODeck's public API v7, which returns the whole card pool
 * in one response:
 *
 *   db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes   every card (~25 MB, ~14.6k cards)
 *   db.ygoprodeck.com/api/v7/cardsets.php            every set, with its TCG date
 *   db.ygoprodeck.com/api/v7/cardinfo.php?language=<fr|de|it|pt|ja>
 *
 * Three requests for the base catalog and one per language. The API is rate
 * limited to 20 requests a second (an hour's block past that) and YGOPRODeck
 * asks clients to download the data and keep it locally, which is exactly
 * what the 6-hour raw cache does. `misc=yes` adds `misc_info` (Konami's own
 * id, the TCG / OCG release dates, `treated_as`), worth its ~15% of size.
 *
 * CARD IDENTITY IS THE PASSCODE. `id` is the eight-digit number printed in
 * the card's bottom-left corner and the catalog id as a string. A card with
 * several artworks carries them in `card_images[]`, each with its own id (an
 * alternate art has its own passcode), and the first image's id is always
 * the card's `id`. That main id is YGOPRODeck's pick, not necessarily the
 * original print: Dark Magician is 46986420 here, while its 1999 passcode
 * 46986414 is one of its alternate arts. A YDK decklist may name any of
 * them, so every other art id rides along in `extra.altArts` for a reader
 * that has to resolve one back to its card.
 *
 * IMAGES MUST BE DOWNLOADED, NEVER HOTLINKED. YGOPRODeck's guide: "Do not
 * continually hotlink images directly from this site. Please download and
 * re-host the images yourself", "only pull an image once and then store it
 * locally", and a high volume of image requests a second gets an IP
 * blacklisted. By default `imageSmall` / `imageLarge` are YGOPRODeck's own
 * URLs (`ygoprodeckImageUrls`: `cards_small/` and `cards/<artId>.jpg`), which
 * are there to be downloaded once (card-recognition's `images` stage does,
 * gently) and never to be shown from a page. A build that re-hosts the art
 * passes its own `YugiohImageSource` to `fetchYugioh`, and the catalog then
 * carries those URLs instead.
 *
 * ONE CARD, MANY PRINTINGS. ~44.6k printings (`card_sets[]`: set name, the
 * full printed code `LOB-EN005`, rarity) for ~14.1k cards; the catalog keeps
 * one row per card and every printing goes to printings.json
 * (../printings/yugioh.ts). The row's set, number and rarity are its
 * REPRESENTATIVE printing (`pickYugiohPrinting`): the earliest TCG release,
 * an `-EN` code before the old unlocalized / European ones of the same set
 * (LOB-EN005 over LOB-005 and LOB-E003). Oldest on purpose, as for Flesh and
 * Blood: a reprint must not move a row's set under a saved overlay. The set
 * code is the part of the printed code before the dash, the collector number
 * the part after it (`EN005`): the number players and marketplaces write.
 *
 * SET CODES ARE NOT UNIQUE PER PRODUCT. 142 codes are shared by several of
 * YGOPRODeck's sets (ABPF is the booster, its Special Edition and its Sneak
 * Peek cards; YS15 is three starter decks). The printed code is what a
 * player reads, so the catalog keys sets by it and names each after its
 * largest product (`yugiohSetIndex`); the product a printing actually came
 * in stays on the printing.
 *
 * OCG-ONLY CARDS ARE KEPT. ~400 cards have no `card_sets`: they are printed
 * in Japan only (yet), and Japanese streams play them. They get the
 * placeholder set `OCG` and their passcode as the number (it is printed on
 * the card). Skill cards (Speed Duel) and tokens are dropped: neither is
 * deck-built nor shown on a stream overlay.
 *
 * IDENTITY IS THE MONSTER'S ATTRIBUTE. The game has no colour identity; the
 * attribute (dark, light, earth, water, fire, wind, divine — lowercased) is
 * the closest partition players actually build around (a "LIGHT deck") and
 * is what the identity badge shows. Spells and traps have none: `colors` is
 * empty and `extra.identityIgnored` is set, so a deck's identity comes from
 * its monsters only. These seven ids are the registry's identity options.
 *
 * TYPES. `type` is Monster / Spell / Trap; `subtypes` is the printed type
 * line for a monster (`typeline`: ['Spellcaster', 'Effect'], race first,
 * exactly the bracket on the card) and the spell / trap property for the
 * others (['Quick-Play'], ['Counter']). `cost` is always null — the game has
 * none; level, rank and link rating are in `extra`.
 *
 * LANGUAGES: fr, de, it, pt, ja, ~11.6k cards each. They translate names and
 * text, NOT the art (the same English image), so a sidecar carries the name
 * only. Each language list keys some cards by another art's id than the
 * English one (Dark Magician again), so entries are joined on the id first
 * and on `name_en` after.
 *
 * Everything above the `Network` heading is pure.
 */
import {
  compact,
  compactExtra,
  downloadRaw,
  formatBytes,
  formatDuration,
  step,
  warn,
  type SourceOptions,
} from '../fetch'
import { GAME_CATALOG_LANGUAGE_FILE_VERSION } from '../types'
import type { CatalogLanguageFile, CatalogSet, CatalogTranslation, GameCatalogFile, OverlayCard } from '../types'

const API = 'https://db.ygoprodeck.com/api/v7'

export const YUGIOH_CARDS_URL = `${API}/cardinfo.php?misc=yes`
export const YUGIOH_SETS_URL = `${API}/cardsets.php`

export function yugiohLanguageUrl(language: string): string {
  return `${API}/cardinfo.php?language=${encodeURIComponent(language)}`
}

/** YGOPRODeck's full scan of one artwork: 813x1185 JPEG. Download it once; never hotlink it. */
export function ygoprodeckImageUrl(artId: string | number): string {
  return `https://images.ygoprodeck.com/images/cards/${artId}.jpg`
}

/** A card's two image URLs for one artwork id. */
export type YugiohImageUrls = (artId: string) => { small: string; large: string }

/** YGOPRODeck's own image URLs (`cards_small/`, `cards/`): for a one-time download, never for a page. */
export const ygoprodeckImageUrls: YugiohImageUrls = (artId) => ({
  small: `https://images.ygoprodeck.com/images/cards_small/${artId}.jpg`,
  large: ygoprodeckImageUrl(artId),
})

/** Where the catalog's image URLs point, and how the fetch describes it in its log. */
export interface YugiohImageSource {
  urls: YugiohImageUrls
  /** Printed as `images on <label>`. */
  label: string
}

/** The default: YGOPRODeck's URLs, to be downloaded once (see the header). */
export const YGOPRODECK_IMAGES: YugiohImageSource = {
  urls: ygoprodeckImageUrls,
  label: 'images.ygoprodeck.com (download each once, e.g. `bun run recognition images yugioh`; never hotlink them)',
}

export const YUGIOH_SOURCE = {
  name: 'YGOPRODeck',
  url: 'https://ygoprodeck.com/api-guide/',
  license: 'Free API; data stored locally and images re-hosted, as its guide asks',
  attribution:
    'Card data from YGOPRODeck. Card images © Konami. Inkwell Overlay is in no way affiliated with Konami.',
} as const

/** Raw cache names under data/yugioh/raw/, shared with the printings file. */
export const YUGIOH_RAW_CARDS = 'ygoprodeck-cards.json'
export const YUGIOH_RAW_SETS = 'ygoprodeck-sets.json'

// ---------------------------------------------------------------------------
// Raw shapes
// ---------------------------------------------------------------------------

/** One printing. `set_rarity_code` is '(UR)' and friends, and empty on ~1.5k. */
export interface YgoCardSet {
  set_name: string
  /** The full printed code: 'LOB-EN005', 'CT13-EN003', 'SBCB-EN001'. */
  set_code: string
  set_rarity?: string
  set_rarity_code?: string
  set_price?: string
}

export interface YgoCardImage {
  id: number
  image_url?: string
  image_url_small?: string
  image_url_cropped?: string
}

export interface YgoMiscInfo {
  konami_id?: number
  tcg_date?: string
  ocg_date?: string
  formats?: string[]
  treated_as?: string
  md_rarity?: string
}

export interface YgoBanlistInfo {
  ban_tcg?: string
  ban_ocg?: string
  ban_goat?: string
}

export interface YgoCard {
  id: number
  name: string
  /** 'Effect Monster', 'Spell Card', 'Skill Card', 'Token'... */
  type: string
  humanReadableCardType?: string
  /** normal / effect / ritual / fusion / synchro / xyz / link / *_pendulum / spell / trap / skill / token. */
  frameType: string
  desc?: string
  /** Monster type ('Spellcaster') for monsters; the property ('Quick-Play', 'Counter') for spells and traps. */
  race?: string
  /** The printed type line, monsters only: ['Spellcaster', 'Effect']. */
  typeline?: string[]
  atk?: number | null
  def?: number | null
  /** Level, or the RANK on an Xyz monster. */
  level?: number | null
  linkval?: number | null
  linkmarkers?: string[] | null
  scale?: number | null
  attribute?: string | null
  archetype?: string
  card_sets?: YgoCardSet[]
  card_images?: YgoCardImage[]
  misc_info?: YgoMiscInfo[]
  banlist_info?: YgoBanlistInfo
  ygoprodeck_url?: string
}

/** One entry of cardsets.php. `set_code` is the printed prefix ('LOB'), shared by some sets. */
export interface YgoSet {
  set_name: string
  set_code: string
  num_of_cards?: number
  tcg_date?: string | null
  set_image?: string
}

/** One card of a `?language=` list: the translated name keyed by an art id, plus the English name. */
export interface YgoLanguageCard {
  id: number
  name: string
  name_en?: string
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The languages YGOPRODeck translates, English aside. */
export const YUGIOH_LANGUAGES: readonly string[] = ['fr', 'de', 'it', 'pt', 'ja'] as const

/** The placeholder set of a card printed only in the OCG. */
export const YUGIOH_OCG_SET_CODE = 'OCG'
export const YUGIOH_OCG_SET_NAME = 'OCG (Japan only)'

/** Lowercased, the identity option ids in the web app's game registry. */
export const YUGIOH_ATTRIBUTES: readonly string[] = ['dark', 'light', 'earth', 'water', 'fire', 'wind', 'divine'] as const

const DROPPED_FRAMES: ReadonlySet<string> = new Set(['skill', 'token'])

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

/** 'LOB-EN005' -> 'LOB'; a code with no dash (a handful of old typos: 'DB49') is its own set. */
export function yugiohSetPrefix(setCode: string): string {
  const code = setCode.trim()
  const dash = code.indexOf('-')
  return dash > 0 ? code.slice(0, dash) : code
}

/** 'LOB-EN005' -> 'EN005'; 'DB49' -> 'DB49'. */
export function yugiohCollectorNumber(setCode: string): string {
  const code = setCode.trim()
  const dash = code.indexOf('-')
  return dash > 0 && dash < code.length - 1 ? code.slice(dash + 1) : code
}

export interface YugiohSetIndex {
  /** YGOPRODeck set name -> its TCG release date (YYYY-MM-DD). */
  dateByName: Map<string, string>
  /** Printed prefix -> the name of its largest product and its earliest TCG date. */
  byCode: Map<string, { name: string; releaseDate?: string }>
}

/** cardsets.php -> per-name dates and per-code names (see the header on shared codes). */
export function yugiohSetIndex(rawSets: readonly YgoSet[]): YugiohSetIndex {
  const dateByName = new Map<string, string>()
  const groups = new Map<string, YgoSet[]>()
  for (const set of rawSets) {
    const date = (set.tcg_date ?? '').slice(0, 10)
    if (date !== '' && !date.startsWith('0000')) dateByName.set(set.set_name, date)
    const code = set.set_code.trim()
    if (code === '') continue
    groups.set(code, [...(groups.get(code) ?? []), set])
  }
  const byCode = new Map<string, { name: string; releaseDate?: string }>()
  for (const [code, sets] of groups) {
    const largest = [...sets].sort(
      (a, b) => (b.num_of_cards ?? 0) - (a.num_of_cards ?? 0) || a.set_name.localeCompare(b.set_name),
    )[0]!
    const dates = sets.map((set) => dateByName.get(set.set_name)).filter((date): date is string => Boolean(date))
    byCode.set(code, compact({ name: largest.set_name, releaseDate: dates.sort()[0] }))
  }
  return { dateByName, byCode }
}

/** An `-EN` code ('LOB-EN005', 'LDK2-ENY10'): the localized printing of a set, preferred on a tie. */
function isEnglishCode(setCode: string): boolean {
  return /-EN/i.test(setCode)
}

/**
 * The printing a catalog row shows: the earliest-dated set (undated sets
 * last), an `-EN` code first within a date, then the code itself so the pick
 * is stable. See the header for why oldest.
 */
export function pickYugiohPrinting(
  printings: readonly YgoCardSet[],
  dateByName: ReadonlyMap<string, string> = new Map(),
): YgoCardSet | null {
  const usable = printings.filter((printing) => (printing.set_code ?? '').trim() !== '')
  if (usable.length === 0) return null
  const FAR_FUTURE = '9999'
  return [...usable].sort((a, b) => {
    const dateA = dateByName.get(a.set_name) ?? FAR_FUTURE
    const dateB = dateByName.get(b.set_name) ?? FAR_FUTURE
    return (
      dateA.localeCompare(dateB) ||
      Number(!isEnglishCode(a.set_code)) - Number(!isEnglishCode(b.set_code)) ||
      a.set_code.localeCompare(b.set_code) ||
      (a.set_rarity ?? '').localeCompare(b.set_rarity ?? '')
    )
  })[0]!
}

/** 'spell' -> 'Spell', 'trap' -> 'Trap', every monster frame -> 'Monster'. */
export function yugiohType(frameType: string): 'Monster' | 'Spell' | 'Trap' {
  if (frameType === 'spell') return 'Spell'
  if (frameType === 'trap') return 'Trap'
  return 'Monster'
}

/** The printed type line for a monster, the property for a spell or trap. Empty entries dropped. */
export function yugiohSubtypes(raw: Pick<YgoCard, 'frameType' | 'race' | 'typeline'>): string[] {
  const type = yugiohType(raw.frameType)
  const values = type === 'Monster' ? (raw.typeline ?? (raw.race ? [raw.race] : [])) : raw.race ? [raw.race] : []
  return [...new Set(values.map((value) => value.trim()).filter((value) => value !== ''))]
}

/** The identity ids: the lowercased attribute for a monster, nothing for a spell or trap. */
export function yugiohColors(raw: Pick<YgoCard, 'frameType' | 'attribute'>): string[] {
  if (yugiohType(raw.frameType) !== 'Monster') return []
  const attribute = (raw.attribute ?? '').trim().toLowerCase()
  return attribute === '' ? [] : [attribute]
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function day(value: string | undefined): string | undefined {
  const date = (value ?? '').slice(0, 10)
  return date === '' || date.startsWith('0000') ? undefined : date
}

export type YugiohSkipReason = 'skill' | 'token' | 'no_image'

export function normalizeYugiohCard(
  raw: YgoCard,
  index: YugiohSetIndex = { dateByName: new Map(), byCode: new Map() },
  imageUrls: YugiohImageUrls = ygoprodeckImageUrls,
): OverlayCard | YugiohSkipReason {
  if (raw.frameType === 'skill') return 'skill'
  if (raw.frameType === 'token' || raw.type === 'Token') return 'token'
  const images = raw.card_images ?? []
  if (images.length === 0) return 'no_image'

  const id = String(raw.id)
  const type = yugiohType(raw.frameType)
  const subtypes = yugiohSubtypes(raw)
  const colors = yugiohColors(raw)
  const misc = raw.misc_info?.[0]
  const printings = raw.card_sets ?? []
  const printing = pickYugiohPrinting(printings, index.dateByName)
  const { small, large } = imageUrls(id)

  const setCode = printing ? yugiohSetPrefix(printing.set_code) : YUGIOH_OCG_SET_CODE
  const isMonster = type === 'Monster'
  const isXyz = raw.frameType.startsWith('xyz')
  const isLink = raw.frameType === 'link'
  const altArts = images.map((image) => String(image.id)).filter((artId) => artId !== id)
  const treatedAs = misc?.treated_as?.trim()

  const extra = compactExtra({
    frameType: raw.frameType,
    attribute: isMonster ? raw.attribute?.trim() || undefined : undefined,
    // The monster type ('Spellcaster'); a spell's property is its subtype.
    race: isMonster ? raw.race?.trim() || undefined : undefined,
    atk: isMonster && isNumber(raw.atk) ? raw.atk : undefined,
    // Link monsters have no DEF at all (null upstream), not a DEF of 0.
    def: isMonster && !isLink && isNumber(raw.def) ? raw.def : undefined,
    level: isMonster && !isXyz && !isLink && isNumber(raw.level) ? raw.level : undefined,
    rank: isXyz && isNumber(raw.level) ? raw.level : undefined,
    link: isLink && isNumber(raw.linkval) ? raw.linkval : undefined,
    linkMarkers: isLink && raw.linkmarkers?.length ? [...raw.linkmarkers] : undefined,
    scale: isNumber(raw.scale) ? raw.scale : undefined,
    archetype: raw.archetype?.trim() || undefined,
    konamiId: isNumber(misc?.konami_id) ? misc?.konami_id : undefined,
    tcgDate: day(misc?.tcg_date),
    ocgDate: day(misc?.ocg_date),
    ocgOnly: printings.length === 0 ? true : undefined,
    banTcg: raw.banlist_info?.ban_tcg || undefined,
    banOcg: raw.banlist_info?.ban_ocg || undefined,
    banGoat: raw.banlist_info?.ban_goat || undefined,
    printings: printings.length > 0 ? printings.length : undefined,
    // Every other artwork's id (a passcode of its own), for alt-art pickers
    // and for resolving a YDK line that names one. See the header.
    altArts: altArts.length > 0 ? altArts : undefined,
    // 'Cyber Harpie Lady' is 'Harpie Lady' for every card that names it.
    treatedAs: treatedAs && treatedAs !== raw.name ? treatedAs : undefined,
    // Spells and traps carry no attribute, so they never say what a deck is.
    identityIgnored: isMonster ? undefined : true,
  })

  return compact<OverlayCard>({
    id,
    name: raw.name.trim(),
    setCode,
    setName: printing ? printing.set_name : YUGIOH_OCG_SET_NAME,
    // An OCG-only card has no set code, but its passcode is printed on it.
    number: printing ? yugiohCollectorNumber(printing.set_code) : id,
    rarity: printing?.set_rarity?.trim() || undefined,
    type,
    subtypes: subtypes.length > 0 ? subtypes : undefined,
    cost: null,
    colors,
    text: raw.desc?.replace(/\r\n?/g, '\n').trim() || undefined,
    imageSmall: small,
    imageLarge: large,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

/** One CatalogSet per set code a catalog row shows, newest first (OCG last). */
export function normalizeYugiohSets(index: YugiohSetIndex, cards: readonly OverlayCard[]): CatalogSet[] {
  const counts = new Map<string, { count: number; fallbackName: string }>()
  for (const card of cards) {
    const entry = counts.get(card.setCode)
    if (entry) entry.count += 1
    else counts.set(card.setCode, { count: 1, fallbackName: card.setName })
  }
  const sets: CatalogSet[] = []
  for (const [code, { count, fallbackName }] of counts) {
    const known = index.byCode.get(code)
    sets.push(
      compact<CatalogSet>({
        code,
        name: code === YUGIOH_OCG_SET_CODE ? YUGIOH_OCG_SET_NAME : (known?.name ?? fallbackName),
        releaseDate: known?.releaseDate,
        cardCount: count,
        // YGOPRODeck's `set_image` is booster art on its own host: the same
        // no-hotlinking rule as the cards, and not worth mirroring.
      }),
    )
  }
  return sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
}

export function normalizeYugioh(
  rawCards: readonly YgoCard[],
  rawSets: readonly YgoSet[],
  fetchedAt = new Date().toISOString(),
  imageUrls: YugiohImageUrls = ygoprodeckImageUrls,
): { file: GameCatalogFile; skipped: Record<YugiohSkipReason, number>; ocgOnly: number } {
  const index = yugiohSetIndex(rawSets)
  const cards: OverlayCard[] = []
  const skipped: Record<YugiohSkipReason, number> = { skill: 0, token: 0, no_image: 0 }
  let ocgOnly = 0
  for (const raw of rawCards) {
    const normalized = normalizeYugiohCard(raw, index, imageUrls)
    if (typeof normalized === 'string') {
      skipped[normalized] += 1
      continue
    }
    if (normalized.setCode === YUGIOH_OCG_SET_CODE) ocgOnly += 1
    cards.push(normalized)
  }
  return {
    file: {
      gameId: 'yugioh',
      version: 1,
      fetchedAt,
      source: { ...YUGIOH_SOURCE },
      sets: normalizeYugiohSets(index, cards),
      cards,
    },
    skipped,
    ocgOnly,
  }
}

/** Every artwork id a catalog holds: each card's own id, then its `extra.altArts`. */
export function yugiohArtIds(card: Pick<OverlayCard, 'id' | 'extra'>): string[] {
  const alt = card.extra?.altArts
  return [card.id, ...(Array.isArray(alt) ? alt.map(String) : [])]
}

// ---------------------------------------------------------------------------
// Localized catalogs (pure half)
// ---------------------------------------------------------------------------

export type YugiohLanguageSkipReason = 'not_in_catalog' | 'nothing_localized'

/**
 * One language's list -> a sidecar on `base`. Joined on the id (any art id
 * of the card) and then on `name_en`; only a name that reads differently is
 * stored, since the art is the English scan in every language.
 */
export function normalizeYugiohLanguage(
  language: string,
  rawCards: readonly YgoLanguageCard[],
  base: GameCatalogFile,
  fetchedAt = new Date().toISOString(),
): { file: CatalogLanguageFile; skipped: Record<YugiohLanguageSkipReason, number> } {
  const byArt = new Map<string, OverlayCard>()
  const byName = new Map<string, OverlayCard>()
  for (const card of base.cards) {
    for (const artId of yugiohArtIds(card)) byArt.set(artId, card)
    byName.set(card.name.toLowerCase(), card)
  }
  const cards: Record<string, CatalogTranslation> = {}
  const skipped: Record<YugiohLanguageSkipReason, number> = { not_in_catalog: 0, nothing_localized: 0 }

  for (const raw of rawCards) {
    const card = byArt.get(String(raw.id)) ?? (raw.name_en ? byName.get(raw.name_en.trim().toLowerCase()) : undefined)
    if (!card) {
      skipped.not_in_catalog += 1
      continue
    }
    const name = (raw.name ?? '').trim()
    if (name === '' || name === card.name) {
      skipped.nothing_localized += 1
      continue
    }
    cards[card.id] = { name }
  }

  return {
    file: {
      gameId: 'yugioh',
      version: GAME_CATALOG_LANGUAGE_FILE_VERSION,
      language,
      fetchedAt,
      source: { ...YUGIOH_SOURCE },
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/** The two raw files every Yu-Gi-Oh! builder reads, through the 6-hour cache. */
export async function downloadYugiohRaw(options: SourceOptions = {}): Promise<{ cards: YgoCard[]; sets: YgoSet[] }> {
  const cardsFile = await downloadRaw('yugioh', YUGIOH_RAW_CARDS, YUGIOH_CARDS_URL, {
    force: options.force,
    label: 'ygoprodeck cardinfo.php?misc=yes',
  })
  const setsFile = await downloadRaw('yugioh', YUGIOH_RAW_SETS, YUGIOH_SETS_URL, {
    force: options.force,
    label: 'ygoprodeck cardsets.php',
  })
  const cards = ((await Bun.file(cardsFile).json()) as { data?: YgoCard[] }).data
  const sets = (await Bun.file(setsFile).json()) as YgoSet[]
  if (!Array.isArray(cards) || cards.length === 0) throw new Error('YGOPRODeck returned no cards')
  if (!Array.isArray(sets) || sets.length === 0) throw new Error('YGOPRODeck returned no sets')
  return { cards, sets }
}

export async function fetchYugioh(
  options: SourceOptions = {},
  images: YugiohImageSource = YGOPRODECK_IMAGES,
): Promise<GameCatalogFile> {
  const fetchedAt = new Date().toISOString()
  const { cards: rawCards, sets: rawSets } = await downloadYugiohRaw(options)
  const printings = rawCards.reduce((sum, card) => sum + (card.card_sets?.length ?? 0), 0)
  const artworks = rawCards.reduce((sum, card) => sum + (card.card_images?.length ?? 0), 0)
  step(`received ${rawCards.length} cards (${printings} printings, ${artworks} artworks) and ${rawSets.length} sets`)

  step(`images on ${images.label}`)
  const { file, skipped, ocgOnly } = normalizeYugioh(rawCards, rawSets, fetchedAt, images.urls)
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  step(`kept ${ocgOnly} OCG-only card(s) under set '${YUGIOH_OCG_SET_CODE}'`)
  const undated = file.sets.filter((set) => !set.releaseDate && set.code !== YUGIOH_OCG_SET_CODE).length
  if (undated > 0) warn(`${undated} set code(s) have no TCG date upstream; they sort last`)
  step(`kept one row per card; ${formatBytes(Buffer.byteLength(JSON.stringify(file.cards)))} of cards`)
  return file
}

/**
 * One sidecar per language, each its own request (~11.6k cards, a few MB),
 * sequential: five requests are nowhere near the API's rate limit. A failed
 * language is warned about and skipped; it falls back to English.
 */
export async function* fetchYugiohLanguages(
  languages: string[],
  base: GameCatalogFile,
  options: SourceOptions = {},
): AsyncGenerator<CatalogLanguageFile> {
  for (const language of languages) {
    if (!YUGIOH_LANGUAGES.includes(language)) {
      warn(`YGOPRODeck has no ${language} cards; skipping`)
      continue
    }
    const started = Date.now()
    try {
      const rawFile = await downloadRaw('yugioh', `ygoprodeck-cards.${language}.json`, yugiohLanguageUrl(language), {
        force: options.force,
        label: `ygoprodeck ${language} cards`,
      })
      const rawCards = ((await Bun.file(rawFile).json()) as { data?: YgoLanguageCard[] }).data
      if (!Array.isArray(rawCards) || rawCards.length === 0) throw new Error(`YGOPRODeck returned no ${language} cards`)
      const { file, skipped } = normalizeYugiohLanguage(language, rawCards, base)
      step(
        `${language}: ${Object.keys(file.cards).length} of ${rawCards.length} card(s) localized, ${formatDuration(Date.now() - started)}`,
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
