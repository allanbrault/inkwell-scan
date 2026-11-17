/**
 * Magic: The Gathering — Scryfall.
 *
 * Two API calls and one bulk download:
 *   GET /bulk-data           -> the `oracle_cards` entry (one printing per
 *                               unique card) and its `jsonl_download_uri`
 *   GET /sets                -> set names, release dates, set symbols
 *   GET <jsonl_download_uri> -> gzipped JSONL, ~24 MB / ~33k cards
 *   GET default_cards        -> every printing, ~80 MB, shared with
 *                               printings.json: the rows of the cards whose
 *                               representative moved (see below)
 *
 * The bulk file is gzipped JSON *Lines*, not a JSON array, and it is streamed
 * through DecompressionStream so the whole 200 MB of decompressed text is
 * never resident. Everything below `normalizeMtgCard` is pure.
 *
 * ## A card keeps the printing it was first listed as
 *
 * A catalog card IS one Scryfall printing: its id is that printing's id, in
 * the same namespace as printings.json and the recognition prints, and its
 * set, number and image are that printing's. `oracle_cards` names whichever
 * printing Scryfall currently finds the most recognizable, and moves on with
 * every reprint set (584 cards to Jumpstart 2025 in one day, 2026-11). Taking
 * that id as it comes re-issued those cards' ids, which orphans everything
 * keyed on one: collection lines, decks, sidecars, prices, the recognition
 * data, and the daily job read it as 584 cards removed and 584 added.
 *
 * So the identity is the oracle id, and the id is sticky: `fetchMtg` reads
 * the catalog on disk before overwriting it, and a card it already holds
 * stays the SAME printing (`mtgCatalogBuilder`). Not just the same id over
 * the new representative's fields: an id that named one printing while the
 * row showed another would answer two different things as a card id and as a
 * print id. The printing's row comes from `default_cards` (the bulk
 * printings.json is built from anyway), so its fields stay current. Only an
 * oracle id the catalog has never held takes Scryfall's representative, which
 * is all that happens on a checkout with no catalog. Never delete cards.json
 * to "start clean": the ids live in it.
 *
 * ## The localized half is expensive, and there is no cheaper route
 *
 * `oracle_cards` is English only — it holds exactly one printing per oracle id
 * and Scryfall always picks the English one. Localized printings live *only*
 * in the `all_cards` bulk: every printing of every card in every language,
 * ~392 MB compressed / ~2.5 GB raw today. We cannot avoid it by rewriting
 * URLs either, because a localized printing is a different Scryfall object
 * with its own UUID and its own `image_uris` — the French Lightning Bolt art
 * lives at .../1f93e813-…webp, which is not derivable from the English card's
 * path. The name is on the printing too (`printed_name`, "Foudre"), and for
 * multi-face cards on each face rather than the root.
 *
 * So `fetchMtgLanguages` makes ONE streaming pass over that file and yields a
 * sidecar for every requested language out of it — never one download per
 * language. The cost of that shape is that all languages accumulate in memory
 * until the pass ends; we reduce each row to a `CatalogTranslation` (two URLs
 * and a name or two) as we stream and never retain a raw Scryfall row, which
 * keeps ten languages in the low hundreds of MB.
 *
 * Set names are not localized: /sets is English-only and so is `set_name` on a
 * localized printing, so the sidecars carry no `sets` map.
 */
import {
  compact,
  compactExtra,
  downloadRaw,
  fetchJson,
  fileAgeMs,
  formatBytes,
  formatDuration,
  rawPath,
  RAW_CACHE_MAX_AGE_MS,
  step,
  warn,
  writeRaw,
  type SourceOptions,
} from '../fetch'
import { catalogFilePath } from '../paths'
import type { CatalogLanguageFile, CatalogSet, CatalogTranslation, GameCatalogFile, OverlayCard } from '../types'

const BULK_URL = 'https://api.scryfall.com/bulk-data'
const SETS_URL = 'https://api.scryfall.com/sets'

export const MTG_SOURCE = {
  name: 'Scryfall',
  url: 'https://scryfall.com',
  license: 'Scryfall API terms / WotC Fan Content Policy',
  attribution: 'Card data and images from Scryfall. Magic: The Gathering is © Wizards of the Coast.',
} as const

/**
 * The languages Wizards actually prints, as Scryfall codes, never 'en'.
 * Scryfall also carries `he`/`la`/`grc`/`ar`/`sa`/`ph`, which are joke cards,
 * a handful of promos and the Phyrexian gimmick rather than real localizations
 * — a sidecar for them would be a dozen cards, so they are left out.
 */
export const MTG_LANGUAGES: readonly string[] = ['es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'ru', 'zhs', 'zht'] as const

// ---------------------------------------------------------------------------
// Raw shapes (only the fields we read)
// ---------------------------------------------------------------------------

export interface ScryfallImageUris {
  small?: string
  normal?: string
  large?: string
  png?: string
  thumb?: string
  grid?: string
  display?: string
}

export interface ScryfallCardFace {
  name?: string
  /** This face's name as printed, present only on a non-English printing. */
  printed_name?: string
  type_line?: string
  oracle_text?: string
  mana_cost?: string
  colors?: string[]
  power?: string
  toughness?: string
  artist?: string
  image_uris?: ScryfallImageUris
}

export interface ScryfallCard {
  id: string
  oracle_id?: string
  name: string
  /** Scryfall language code. Absent in the tests' fixtures; 'en' in the bulk. */
  lang?: string
  /**
   * The card's name as printed, present only on a non-English printing — and
   * only when it differs: many localized printings (Japanese sets that keep
   * the English name, most reprints in the "same" language) omit it entirely.
   * Multi-face cards carry it per face instead, not at the root.
   */
  printed_name?: string
  layout?: string
  type_line?: string
  oracle_text?: string
  mana_cost?: string
  cmc?: number
  colors?: string[]
  color_identity?: string[]
  power?: string
  toughness?: string
  rarity?: string
  artist?: string
  set: string
  set_name: string
  set_type?: string
  /** The printing's own release date; the base catalog's set list is preferred. */
  released_at?: string
  collector_number: string
  /**
   * 'highres_scan' | 'lowres' | 'placeholder' | 'missing'. A placeholder is a
   * picture Scryfall generated for a printing nobody has scanned (thousands of
   * localized ones): never a scan of the card in that language. Absent in the
   * tests' fixtures, which then count as scanned.
   */
  image_status?: string
  /** An MTG Arena / Online-only printing. */
  digital?: boolean
  image_uris?: ScryfallImageUris
  card_faces?: ScryfallCardFace[]
}

export interface ScryfallSet {
  code: string
  name: string
  released_at?: string
  card_count?: number
  set_type?: string
  icon_svg_uri?: string
}

interface BulkDataList {
  data: { type: string; jsonl_download_uri?: string; download_uri?: string; compressed_size?: number; updated_at?: string }[]
}

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

const MTG_COLORS = new Set(['W', 'U', 'B', 'R', 'G'])

/** Printings that are not real cards. */
const SKIPPED_LAYOUTS = new Set(['token', 'emblem', 'art_series', 'double_faced_token'])
const SKIPPED_SET_TYPES = new Set(['memorabilia', 'token'])

export type MtgSkipReason = 'layout' | 'set_type' | 'no_image' | 'no_type'

/**
 * The primary type of a type line: the last word of the supertype half.
 * 'Legendary Artifact Creature — Equipment' -> 'Creature', 'Basic Land' -> 'Land'.
 */
export function mtgPrimaryType(typeLine: string): string {
  const front = typeLine.split(/[—–]/)[0] ?? ''
  const words = front.trim().split(/\s+/).filter(Boolean)
  const last = words.length > 0 ? (words[words.length - 1] as string) : ''
  // Un-set and pre-6th-edition type lines are inconsistently cased; one
  // casing keeps the type facet from listing 'Instant' twice.
  return last === '' ? '' : last[0]!.toUpperCase() + last.slice(1).toLowerCase()
}

export function mtgSubtypes(typeLine: string): string[] {
  const parts = typeLine.split(/[—–]/)
  if (parts.length < 2) return []
  return (parts[1] ?? '').trim().split(/\s+/).filter(Boolean)
}

function pickImages(uris: ScryfallImageUris | undefined): { small: string; large: string } | null {
  if (!uris) return null
  // Prefer the webp renditions Scryfall added (display ~63 KB vs normal ~84 KB).
  const large = uris.display ?? uris.grid ?? uris.normal ?? uris.large ?? uris.png
  if (!large) return null
  const small = uris.thumb ?? uris.small ?? large
  return { small, large }
}

/**
 * Tokens, emblems, art-series cards and gold-bordered memorabilia are not
 * cards a deck can hold. The localized pass needs the same guard: World
 * Championship decks reprint real oracle ids on gold borders, and letting one
 * of those through would hand a card the wrong art in a sidecar.
 */
function skippedPrintingReason(raw: ScryfallCard): 'layout' | 'set_type' | null {
  if (raw.layout && SKIPPED_LAYOUTS.has(raw.layout)) return 'layout'
  if (raw.set_type && SKIPPED_SET_TYPES.has(raw.set_type)) return 'set_type'
  return null
}

/** One Scryfall card -> one OverlayCard, or the reason it was skipped. */
export function normalizeMtgCard(raw: ScryfallCard): OverlayCard | MtgSkipReason {
  const skipped = skippedPrintingReason(raw)
  if (skipped) return skipped

  const faces = raw.card_faces ?? []
  const front = faces[0]
  const images = pickImages(raw.image_uris) ?? pickImages(front?.image_uris)
  if (!images) return 'no_image'

  const typeLine = (faces.length > 0 ? front?.type_line : raw.type_line) ?? raw.type_line ?? ''
  const type = mtgPrimaryType(typeLine)
  if (type === '') return 'no_type'

  const colors = (raw.colors ?? (faces.length > 0 ? faces.flatMap((face) => face.colors ?? []) : [])).filter((color) =>
    MTG_COLORS.has(color),
  )

  const text =
    raw.oracle_text ??
    (faces.length > 0
      ? faces
          .map((face) => face.oracle_text ?? '')
          .filter(Boolean)
          .join(' // ')
      : undefined)

  const subtypes = mtgSubtypes(typeLine)
  const isLand = type === 'Land'

  // Multi-face cards are named "Front // Back" upstream. The overlays and the
  // decklist resolver want the front name with the back as the subtitle: a
  // line saying either "Bonecrusher Giant" or "Bonecrusher Giant // Stomp"
  // then resolves exactly (by name or by full name in the web app's catalog index).
  const backName = faces.length > 1 ? faces[1]?.name : undefined
  const name = faces.length > 1 ? (front?.name ?? raw.name) : raw.name

  const extra = compactExtra({
    colorIdentity: raw.color_identity && raw.color_identity.length > 0 ? raw.color_identity : undefined,
    manaCost: raw.mana_cost || front?.mana_cost || undefined,
    power: raw.power ?? front?.power,
    toughness: raw.toughness ?? front?.toughness,
    layout: raw.layout,
    oracleId: raw.oracle_id,
    identityIgnored: isLand ? true : undefined,
  })

  return compact<OverlayCard>({
    id: raw.id,
    name,
    subtitle: backName && backName !== name ? backName : undefined,
    setCode: raw.set,
    setName: raw.set_name,
    number: raw.collector_number,
    rarity: raw.rarity,
    type,
    subtypes: subtypes.length > 0 ? [...new Set(subtypes)] : undefined,
    cost: typeof raw.cmc === 'number' ? Math.round(raw.cmc) : undefined,
    colors: [...new Set(colors)],
    text: text && text !== '' ? text : undefined,
    artist: raw.artist ?? front?.artist,
    imageSmall: images.small,
    imageLarge: images.large,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

/** Sets that hold at least one catalog card, newest first, with per-catalog counts. */
export function normalizeMtgSets(rawSets: ScryfallSet[], cards: OverlayCard[]): CatalogSet[] {
  const counts = new Map<string, number>()
  for (const card of cards) counts.set(card.setCode, (counts.get(card.setCode) ?? 0) + 1)

  const byCode = new Map(rawSets.map((set) => [set.code, set]))
  const sets: CatalogSet[] = []
  for (const [code, cardCount] of counts) {
    const raw = byCode.get(code)
    sets.push(
      compact<CatalogSet>({
        code,
        name: raw?.name ?? code.toUpperCase(),
        releaseDate: raw?.released_at,
        cardCount,
        iconUrl: raw?.icon_svg_uri,
      }),
    )
  }
  return sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
}

/** What `mtgCatalogBuilder` needs of the catalog being replaced. */
export type MtgPreviousCard = Pick<OverlayCard, 'id' | 'extra'>

export interface MtgCatalogResult {
  /** In `oracle_cards` order, whichever printing each card is. */
  cards: OverlayCard[]
  skipped: Record<MtgSkipReason, number>
  /** Cards kept on the printing the catalog already held, after Scryfall's representative moved. */
  kept: number
  /** Cards whose oracle id the previous catalog did not hold (every card, without one). */
  added: number
  /**
   * Cards whose printing Scryfall no longer serves (or serves without an
   * image): the id is kept, the row is the current representative's.
   */
  orphaned: string[]
  /**
   * Cards that had to take a new id, as `<old id> -> <new id>`: the printing
   * now belongs to another card. Everything keyed on the old id is orphaned.
   */
  reissued: string[]
}

/**
 * The catalog, one `oracle_cards` row at a time, with the ids of the catalog
 * it replaces carried over by oracle id (see the module header). Pure: the
 * network half streams two bulk files into it.
 *
 *   1. `add` every `oracle_cards` row. A card the previous catalog does not
 *      hold, or holds as this very printing, is settled at once.
 *   2. `wanted` is then the printings the previous catalog holds that are no
 *      longer representatives. `addPrinting` every `default_cards` row (it
 *      ignores the others) so each of those cards stays that printing.
 *   3. `finish`.
 *
 * A wanted printing that never arrives keeps its card's id over the current
 * representative's fields: the id outlives the printing, since Scryfall does
 * delete card objects and what is keyed on the id should not go with them.
 * The exception is a printing Scryfall moved to another oracle id: as an id
 * it now names another card, so the card it left takes its representative's.
 */
export interface MtgCatalogBuilder {
  add(raw: ScryfallCard): void
  readonly wanted: ReadonlySet<string>
  addPrinting(raw: ScryfallCard): void
  finish(): MtgCatalogResult
}

export function mtgCatalogBuilder(previous: readonly MtgPreviousCard[] = []): MtgCatalogBuilder {
  // oracle id -> the id the catalog already gave that card. First one wins.
  const heldIds = new Map<string, string>()
  for (const card of previous) {
    const oracleId = card.extra?.oracleId
    if (typeof oracleId === 'string' && oracleId !== '' && !heldIds.has(oracleId)) heldIds.set(oracleId, card.id)
  }

  /** A card the catalog holds as another printing than today's representative. */
  interface Moved {
    held: string
    representative: ScryfallCard
    printing?: ScryfallCard
    /** The held printing is another card's now. */
    reassigned?: boolean
  }
  const isMoved = (slot: OverlayCard | MtgSkipReason | Moved): slot is Moved =>
    typeof slot !== 'string' && 'representative' in slot

  // One slot per oracle_cards row, so the catalog keeps that file's order.
  const slots: (OverlayCard | MtgSkipReason | Moved)[] = []
  const moved = new Map<string, Moved>()
  const wanted = new Set<string>()
  let added = 0

  return {
    wanted,

    add(raw) {
      const held = raw.oracle_id ? heldIds.get(raw.oracle_id) : undefined
      if (held === undefined || held === raw.id) {
        const card = normalizeMtgCard(raw)
        if (held === undefined && typeof card !== 'string') added += 1
        slots.push(card)
        return
      }
      const entry: Moved = { held, representative: raw }
      moved.set(held, entry)
      wanted.add(held)
      slots.push(entry)
    },

    addPrinting(raw) {
      const entry = moved.get(raw.id)
      if (!entry) return
      if (raw.oracle_id === entry.representative.oracle_id) entry.printing = raw
      else entry.reassigned = true
    },

    finish() {
      const skipped: Record<MtgSkipReason, number> = { layout: 0, set_type: 0, no_image: 0, no_type: 0 }
      const orphaned: string[] = []
      const reissued: string[] = []
      let kept = 0

      // First the cards that ARE the printing their id names. The ids they
      // leave free are then the ones a card whose printing is gone may keep.
      const settled = slots.map((slot) => {
        if (!isMoved(slot) || !slot.printing) return slot
        const card = normalizeMtgCard(slot.printing)
        if (typeof card === 'string') return slot
        kept += 1
        return card
      })
      const taken = new Set<string>()
      for (const slot of settled) if (typeof slot !== 'string' && !isMoved(slot)) taken.add(slot.id)

      const cards: OverlayCard[] = []
      for (const slot of settled) {
        if (typeof slot === 'string') {
          skipped[slot] += 1
          continue
        }
        if (!isMoved(slot)) {
          cards.push(slot)
          continue
        }
        const card = normalizeMtgCard(slot.representative)
        if (typeof card === 'string') {
          skipped[card] += 1
          continue
        }
        if (slot.reassigned || taken.has(slot.held)) {
          reissued.push(`${slot.held} -> ${card.id}`)
          cards.push(card)
          continue
        }
        taken.add(slot.held)
        orphaned.push(slot.held)
        cards.push({ ...card, id: slot.held })
      }

      return { cards, skipped, kept, added, orphaned, reissued }
    },
  }
}

/**
 * Whole-file normalization; the network path streams into the same builder.
 * `previous` is the catalog being replaced and `printings` the `default_cards`
 * rows, for the ids to carry over; without them every card is its row.
 */
export function normalizeMtg(
  rawCards: ScryfallCard[],
  rawSets: ScryfallSet[],
  fetchedAt = new Date().toISOString(),
  previous: readonly MtgPreviousCard[] = [],
  printings: Iterable<ScryfallCard> = [],
): { file: GameCatalogFile; skipped: Record<MtgSkipReason, number> } {
  const builder = mtgCatalogBuilder(previous)
  for (const raw of rawCards) builder.add(raw)
  for (const raw of printings) builder.addPrinting(raw)
  const { cards, skipped } = builder.finish()
  return {
    file: {
      gameId: 'mtg',
      version: 1,
      fetchedAt,
      source: { ...MTG_SOURCE },
      sets: normalizeMtgSets(rawSets, cards),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Pure localization
// ---------------------------------------------------------------------------

/**
 * One localized printing -> the fields it overrides on the base (English)
 * card, or null when it overrides nothing worth storing.
 *
 * Only genuine differences go in. A printing with no `printed_name` — Scryfall
 * omits it whenever the printed name matches the English one — keeps the
 * English name and contributes images only; a printing with neither a name nor
 * art is not an override at all and is dropped.
 */
/** Scryfall has a real scan of this printing (not a generated placeholder, not nothing). */
export function hasMtgScan(raw: Pick<ScryfallCard, 'image_status'>): boolean {
  return raw.image_status !== 'placeholder' && raw.image_status !== 'missing'
}

export function normalizeMtgTranslation(raw: ScryfallCard): CatalogTranslation | null {
  if (skippedPrintingReason(raw)) return null

  const faces = raw.card_faces ?? []
  const front = faces[0]
  // A placeholder is not the card in this language: keep the name, not the picture.
  const images = hasMtgScan(raw) ? (pickImages(raw.image_uris) ?? pickImages(front?.image_uris)) : null

  // Same front//back convention as normalizeMtgCard: the front face names the
  // card and the back becomes the subtitle. A localized multi-face printing
  // has no root `printed_name` at all — each half sits on its own face — while
  // the root `name` stays the English "Front // Back", which is useless here.
  const name = (faces.length > 1 ? front?.printed_name : raw.printed_name)?.trim() || undefined
  const backName = faces.length > 1 ? faces[1]?.printed_name?.trim() || undefined : undefined

  const translation = compact<CatalogTranslation>({
    name,
    subtitle: backName && backName !== name ? backName : undefined,
    imageSmall: images?.small,
    imageLarge: images?.large,
  })
  return Object.keys(translation).length > 0 ? translation : null
}

/** The little a printing needs to be ranked against another of the same card. */
export interface MtgPrintingRef {
  /** The printing's Scryfall id — the last, order-independent tiebreak. */
  id: string
  setCode: string
  /** ISO release date of that set, when the base catalog or the row knows it. */
  releaseDate?: string
  /** The printing has a localized scan. `false` only when known to lack one. */
  hasImage?: boolean
}

/**
 * One oracle id has many localized printings; the sidecar keeps exactly one.
 * The preference, in order:
 *
 *   1. a printing from the SAME set as the base card — the base catalog picked
 *      that set, so the localized art matches the English art the app shows;
 *   2. otherwise the newest set, which is the printing most players own and
 *      the one with the current frame and the highest-resolution scan;
 *   3. otherwise the lower set code, then the lower printing id.
 *
 * Before all three, a printing with a localized scan beats one without: an
 * unscanned same-set printing would otherwise leave the card with English art.
 *
 * Step 3 exists because "first seen" is not stable: Scryfall reorders the
 * bulk file between builds, so a stream-order tiebreak would rewrite the
 * sidecar with different art on every fetch for no reason. Comparing ids
 * instead makes the file a function of the data alone.
 */
export function chooseMtgPrinting<T extends MtgPrintingRef>(a: T, b: T, baseSetCode: string): T {
  // 0. a printing with a localized scan beats one without (a name-only override).
  const aImage = a.hasImage !== false
  const bImage = b.hasImage !== false
  if (aImage !== bImage) return aImage ? a : b

  const aSameSet = a.setCode === baseSetCode
  const bSameSet = b.setCode === baseSetCode
  if (aSameSet !== bSameSet) return aSameSet ? a : b

  const aDate = a.releaseDate ?? ''
  const bDate = b.releaseDate ?? ''
  if (aDate !== bDate) return aDate > bDate ? a : b

  if (a.setCode !== b.setCode) return a.setCode < b.setCode ? a : b
  return a.id <= b.id ? a : b
}

/** What `MtgTranslationIndex.add` did with a printing. */
export type MtgTranslationOutcome =
  /** Not a language we were asked for (English included). */
  | 'language'
  /** No oracle id, or an oracle id the base catalog does not carry. */
  | 'unmatched'
  /** Neither localized art nor a localized name — nothing to override. */
  | 'unusable'
  /** The first printing of this card in this language. */
  | 'kept'
  /** Beat the printing we had chosen for this card. */
  | 'replaced'
  /** Lost to the printing we had chosen. */
  | 'worse'

/**
 * The whole selection half of the localized pass, with no network in it: feed
 * it printings one at a time and it holds the winning translation per card per
 * language. `fetchMtgLanguages` is then just "stream the bulk into this".
 *
 * It keeps only the reduced `CatalogTranslation` plus the few fields
 * `chooseMtgPrinting` ranks on, never the raw Scryfall row.
 */
export interface MtgTranslationIndex {
  readonly languages: readonly string[]
  add(raw: ScryfallCard): MtgTranslationOutcome
  size(language: string): number
  /** Base card id -> its override, ready to be a sidecar's `cards`. */
  cards(language: string): Record<string, CatalogTranslation>
  /**
   * `<set>/<collector number>` -> the Scryfall id of that printing in this
   * language, for every localized paper printing with a real scan: what
   * printings.<lang>.json holds (src/printings/types.ts).
   */
  printIds(language: string): Record<string, string>
  /** Frees a language once its sidecar has been emitted. */
  release(language: string): void
}

export function mtgTranslationIndex(base: GameCatalogFile, languages: string[]): MtgTranslationIndex {
  const wanted = languages.filter((language) => language !== 'en')

  // oracle id -> the base card it produced. Built once, then read once per
  // printing in the bulk file.
  const byOracleId = new Map<string, OverlayCard>()
  for (const card of base.cards) {
    const oracleId = card.extra?.oracleId
    if (typeof oracleId === 'string' && oracleId !== '') byOracleId.set(oracleId, card)
  }
  const releaseDates = new Map(base.sets.map((set) => [set.code, set.releaseDate]))

  const chosen = new Map<string, Map<string, { printing: MtgPrintingRef; translation: CatalogTranslation }>>()
  for (const language of wanted) chosen.set(language, new Map())
  const scanned = new Map<string, Map<string, string>>()
  for (const language of wanted) scanned.set(language, new Map())

  return {
    languages: wanted,

    add(raw) {
      const forLanguage = raw.lang ? chosen.get(raw.lang) : undefined
      if (!forLanguage) return 'language'

      const baseCard = raw.oracle_id ? byOracleId.get(raw.oracle_id) : undefined
      if (!baseCard) return 'unmatched'

      const translation = normalizeMtgTranslation(raw)
      if (!translation) return 'unusable'

      if (translation.imageLarge && !raw.digital) {
        // Same set and number as the English printing it translates. Two rows
        // on one key (never seen) keep the lower id, so the file is stable.
        const prints = scanned.get(raw.lang!)!
        const key = `${raw.set}/${raw.collector_number}`
        const current = prints.get(key)
        if (!current || raw.id < current) prints.set(key, raw.id)
      }

      const printing: MtgPrintingRef = {
        id: raw.id,
        setCode: raw.set,
        // The base catalog's set list is authoritative, but a localized
        // printing can sit in a set that holds no English catalog card, so
        // fall back to the date the row carries itself.
        releaseDate: releaseDates.get(raw.set) ?? raw.released_at,
        hasImage: Boolean(translation.imageLarge),
      }

      const current = forLanguage.get(baseCard.id)
      if (!current) {
        forLanguage.set(baseCard.id, { printing, translation })
        return 'kept'
      }
      if (chooseMtgPrinting(printing, current.printing, baseCard.setCode) !== printing) return 'worse'
      forLanguage.set(baseCard.id, { printing, translation })
      return 'replaced'
    },

    size(language) {
      return chosen.get(language)?.size ?? 0
    },

    cards(language) {
      const cards: Record<string, CatalogTranslation> = {}
      for (const [id, entry] of chosen.get(language) ?? []) cards[id] = entry.translation
      return cards
    },

    printIds(language) {
      const entries = [...(scanned.get(language) ?? [])].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      return Object.fromEntries(entries)
    },

    release(language) {
      chosen.delete(language)
      scanned.delete(language)
    },
  }
}

// ---------------------------------------------------------------------------
// One printing (pure): shared by the printings file and the recognizer
// ---------------------------------------------------------------------------

/** The fields of a Scryfall card object that name one printing. */
export interface ScryfallPrintingFields {
  name: string
  set: string
  collector_number?: string
  /** Scryfall language code. */
  lang?: string
  digital?: boolean
  /** 'paper' | 'arena' | 'mtgo'. */
  games?: string[]
  finishes?: string[]
  frame_effects?: string[]
  border_color?: string
  full_art?: boolean
  textless?: boolean
}

/** A printing that exists on paper (not an Arena / MTGO-only one). */
export function isPaperPrinting(row: Pick<ScryfallPrintingFields, 'digital' | 'games'>): boolean {
  if (row.digital === true) return false
  // A missing `games` array is an old row, not a digital one.
  return !row.games || row.games.includes('paper')
}

/** Frame effects worth naming to a collection site; the rest (legendary, devoid, dfc markers...) are rules frames. */
const TREATMENT_FRAME_EFFECTS: Readonly<Record<string, string>> = {
  showcase: 'showcase',
  extendedart: 'extended art',
  shatteredglass: 'shattered glass',
}

/** How one Scryfall printing names itself: number, finishes, language, treatments. */
export interface MtgPrintDetails {
  cardId: string
  set?: string
  number?: string
  finishes?: string[]
  lang?: string
  fullName?: string
  treatments?: string[]
}

/** What an exporter needs to name this exact Scryfall printing (the print id IS the Scryfall id). */
export function mtgPrintDetails(row: ScryfallPrintingFields, cardId: string): MtgPrintDetails {
  const treatments = [
    ...(row.border_color === 'borderless' ? ['borderless'] : []),
    ...(row.frame_effects ?? [])
      .map((effect) => TREATMENT_FRAME_EFFECTS[effect])
      .filter((name): name is string => Boolean(name)),
    ...(row.full_art ? ['full art'] : []),
    ...(row.textless ? ['textless'] : []),
  ]
  return {
    cardId,
    set: row.set,
    ...(row.collector_number ? { number: row.collector_number } : {}),
    ...(row.finishes && row.finishes.length > 0 ? { finishes: [...row.finishes] } : {}),
    ...(row.lang && row.lang !== 'en' ? { lang: row.lang } : {}),
    ...(row.name.includes(' // ') ? { fullName: row.name } : {}),
    ...(treatments.length > 0 ? { treatments: [...new Set(treatments)] } : {}),
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/** Read a gzipped JSONL file line by line without holding the whole text. */
async function* gzippedJsonLines(filePath: string): AsyncGenerator<string> {
  const stream = Bun.file(filePath).stream().pipeThrough(new DecompressionStream('gzip'))
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true })
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      const line = buffer.slice(0, index).trim()
      if (line !== '') yield line
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
    }
  }
  buffer += decoder.decode()
  const rest = buffer.trim()
  if (rest !== '') yield rest
}

/** One bulk line -> a card, or null for a blank/garbled one. */
function parseBulkLine(line: string): ScryfallCard | null {
  // The pre-JSONL bulk file was one big array; tolerate its stray brackets.
  const trimmed = line.replace(/^[[,]/, '').replace(/[,\]]$/, '').trim()
  if (trimmed === '' || trimmed === '[' || trimmed === ']') return null
  try {
    return JSON.parse(trimmed) as ScryfallCard
  } catch {
    return null
  }
}

/** The raw name every reader of `default_cards` caches it under, so they all share one download. */
const DEFAULT_CARDS = 'default-cards.jsonl.gz'

/** Scryfall's `default_cards` bulk (every printing, ~80 MB), from the shared raw cache. */
export async function mtgDefaultCardsFile(force = false): Promise<string> {
  const target = rawPath('mtg', DEFAULT_CARDS)
  const age = await fileAgeMs(target)
  if (!force && age !== null && age < RAW_CACHE_MAX_AGE_MS) {
    step(`reusing cached ${DEFAULT_CARDS} (${formatDuration(age)} old)`)
    return target
  }
  step('GET api.scryfall.com/bulk-data')
  const bulk = await fetchJson<BulkDataList>(BULK_URL, { label: 'scryfall bulk-data' })
  const entry = bulk.data.find((item) => item.type === 'default_cards')
  const url = entry?.jsonl_download_uri ?? entry?.download_uri
  if (!url?.includes('.jsonl')) throw new Error('Scryfall bulk-data has no JSONL default_cards entry; update sources/mtg.ts')
  return downloadRaw('mtg', DEFAULT_CARDS, url, { force, label: 'scryfall default_cards' })
}

/**
 * The cards of the catalog about to be overwritten, for their ids. No file is
 * a first fetch. A file that cannot be read is an error, not a first fetch:
 * carrying on would re-issue the id of every card whose representative moved.
 */
async function previousMtgCards(): Promise<MtgPreviousCard[]> {
  const file = Bun.file(catalogFilePath('mtg'))
  if (!(await file.exists())) return []
  try {
    // Not loadCatalog: it rejects another file version, and the ids are worth reading out of any.
    const parsed = (await file.json()) as { cards?: MtgPreviousCard[] }
    if (!Array.isArray(parsed.cards)) throw new Error('no cards array')
    return parsed.cards
  } catch (error) {
    throw new Error(
      `mtg: cannot read ${catalogFilePath('mtg')} (${error instanceof Error ? error.message : String(error)}). ` +
        'Its card ids carry over to the new catalog: restore it from git rather than fetching without it.',
    )
  }
}

export async function fetchMtg(options: SourceOptions = {}): Promise<GameCatalogFile> {
  const fetchedAt = new Date().toISOString()

  const previous = await previousMtgCards()
  if (previous.length === 0) step('no catalog on disk: every card takes the id of its Scryfall representative')

  step('GET api.scryfall.com/bulk-data')
  const bulk = await fetchJson<BulkDataList>(BULK_URL, { label: 'scryfall bulk-data' })
  await writeRaw('mtg', 'bulk-data.json', JSON.stringify(bulk))
  const oracle = bulk.data.find((entry) => entry.type === 'oracle_cards')
  const bulkUrl = oracle?.jsonl_download_uri ?? oracle?.download_uri
  if (!bulkUrl) throw new Error('Scryfall bulk-data has no oracle_cards entry with a download uri')

  step('GET api.scryfall.com/sets')
  const setsResponse = await fetchJson<{ data: ScryfallSet[] }>(SETS_URL, { label: 'scryfall sets' })
  await writeRaw('mtg', 'sets.json', JSON.stringify(setsResponse))

  const isJsonl = bulkUrl.includes('.jsonl')
  const rawName = isJsonl ? 'oracle-cards.jsonl.gz' : 'oracle-cards.json.gz'
  const rawFile = await downloadRaw('mtg', rawName, bulkUrl, { force: options.force, label: `scryfall ${oracle?.type}` })

  const builder = mtgCatalogBuilder(previous)
  let parsed = 0
  const started = Date.now()

  for await (const line of gzippedJsonLines(rawFile)) {
    const raw = parseBulkLine(line)
    if (!raw) continue
    parsed += 1
    builder.add(raw)
  }

  // The cards whose representative moved stay the printing the catalog holds,
  // and only default_cards still has those rows.
  if (builder.wanted.size > 0) {
    step(`${builder.wanted.size} card(s) have a new Scryfall representative: reading the printing the catalog holds`)
    const printingsFile = await mtgDefaultCardsFile(options.force ?? false)
    for await (const line of gzippedJsonLines(printingsFile)) {
      const raw = parseBulkLine(line)
      if (raw) builder.addPrinting(raw)
    }
  }

  const { cards, skipped, kept, added, orphaned, reissued } = builder.finish()
  step(`parsed ${parsed} Scryfall cards in ${formatDuration(Date.now() - started)}, kept ${cards.length}`)
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  if (cards.length === 0) throw new Error('Scryfall bulk file produced no cards')
  if (previous.length > 0) step(`${added} new card(s), ${kept} card(s) kept on the printing the catalog holds`)
  const sample = (list: string[]) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ', ...' : ''}`
  if (orphaned.length > 0) {
    warn(`${orphaned.length} card(s) keep an id whose printing Scryfall no longer serves, over their representative's fields: ${sample(orphaned)}`)
  }
  if (reissued.length > 0) {
    warn(`${reissued.length} card(s) took a NEW id (their printing is another card's now); what was keyed on the old one is orphaned: ${sample(reissued)}`)
  }

  const sets = normalizeMtgSets(setsResponse.data ?? [], cards)
  step(`${sets.length} sets with cards (of ${setsResponse.data?.length ?? 0} on Scryfall)`)

  return { gameId: 'mtg', version: 1, fetchedAt, source: { ...MTG_SOURCE }, sets, cards }
}

/**
 * Yield one sidecar per requested language from a SINGLE pass over Scryfall's
 * `all_cards` bulk (~392 MB compressed, ~1.5M printings). See the module
 * header for why that file is the only route to localized names and art.
 *
 * Matching is by oracle id: the base catalog's cards carry the Scryfall
 * `oracle_id` in `extra.oracleId`, and every printing of a card in every
 * language shares it. Rows whose oracle id is not in the base catalog — other
 * games' worth of tokens, un-cards, printings the base normalizer skipped —
 * are dropped without ever being normalized.
 */
export async function* fetchMtgLanguages(
  languages: string[],
  base: GameCatalogFile,
  options: SourceOptions = {},
): AsyncGenerator<CatalogLanguageFile> {
  const wanted = languages.filter((language) => language !== 'en')
  if (wanted.length === 0) return

  const fetchedAt = new Date().toISOString()

  step('GET api.scryfall.com/bulk-data')
  const bulk = await fetchJson<BulkDataList>(BULK_URL, { label: 'scryfall bulk-data' })
  const entry = bulk.data.find((item) => item.type === 'all_cards')
  const bulkUrl = entry?.jsonl_download_uri ?? entry?.download_uri
  if (!bulkUrl) throw new Error('Scryfall bulk-data has no all_cards entry with a download uri')
  if (entry?.compressed_size) {
    step(`all_cards is ${formatBytes(entry.compressed_size)} compressed (updated ${entry.updated_at ?? 'unknown'})`)
  }

  const rawName = bulkUrl.includes('.jsonl') ? 'all-cards.jsonl.gz' : 'all-cards.json.gz'
  const rawFile = await downloadRaw('mtg', rawName, bulkUrl, { force: options.force, label: 'scryfall all_cards' })

  const index = mtgTranslationIndex(base, wanted)
  const withOracleId = base.cards.filter((card) => typeof card.extra?.oracleId === 'string').length
  if (withOracleId === 0) {
    throw new Error('mtg: the base catalog carries no extra.oracleId — cannot match localized printings')
  }
  step(`matching against ${withOracleId} base cards by oracle id, for ${wanted.join(', ')}`)

  let scanned = 0
  let kept = 0
  let unusable = 0
  const started = Date.now()

  for await (const line of gzippedJsonLines(rawFile)) {
    scanned += 1
    if (scanned % 250_000 === 0) {
      step(`${scanned} printings scanned, ${kept} kept (${formatDuration(Date.now() - started)})`)
    }
    // Most of the file is English, or a language we did not ask for, or a
    // reprint we will not keep — reject on the parsed row and never hold it.
    // (A substring pre-filter on the line would skip the JSON.parse, but it
    // would depend on Scryfall's key order and fail silently if that changed.)
    const raw = parseBulkLine(line)
    if (!raw) continue
    const outcome = index.add(raw)
    if (outcome === 'kept') kept += 1
    else if (outcome === 'unusable') unusable += 1
  }

  step(`scanned ${scanned} printings in ${formatDuration(Date.now() - started)}, kept ${kept}`)
  if (unusable > 0) step(`skipped ${unusable} printing(s) with neither localized art nor a localized name`)

  for (const language of wanted) {
    if (index.size(language) === 0) {
      warn(`mtg/${language}: no localized printings matched a base card — skipping the sidecar`)
      continue
    }
    const cards = index.cards(language)
    const named = Object.values(cards).filter((translation) => translation.name).length
    step(`${language}: ${Object.keys(cards).length} cards (${named} with a localized name)`)
    yield {
      gameId: 'mtg',
      version: 1,
      language,
      fetchedAt,
      source: { ...MTG_SOURCE },
      // No `sets`: Scryfall's /sets is English-only, and so is `set_name` on a
      // localized printing. There is no cheap source of localized set names.
      cards,
      // Written beside it as printings.<lang>.json, never into the sidecar.
      printIds: index.printIds(language),
    }
    // The consumer has written this language; let it go before the next one is
    // built, so the pass's peak is the pass and not the pass plus copies.
    index.release(language)
  }
}
