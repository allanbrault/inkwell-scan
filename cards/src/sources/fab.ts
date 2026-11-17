/**
 * Flesh and Blood — the community `the-fab-cube/flesh-and-blood-cards` dump,
 * one raw GitHub file:
 *
 *   raw.githubusercontent.com/the-fab-cube/flesh-and-blood-cards/<ref>/json/english/card.json
 *
 * ~4.9k cards / 16.7k printings. 23.5 MB on disk but **1.6 MB on the wire** —
 * the raw host gzips it — so it is the cheapest catalog we fetch after
 * Riftbound. `set.json` (109 KB) comes along for the release dates. jsDelivr
 * is not an option: it refuses files over 20 MB, and card.json is one.
 *
 * `--source <ref>` swaps the git ref. `master` is the default (Legend Story
 * Studios spoils a set every few months and the repo tracks it); a tag such
 * as `v8.2.0` pins the catalog for a reproducible build.
 *
 * CARD IDENTITY IS NAME + PITCH, which is the one thing about this game that
 * breaks a naive importer. `Command and Conquer` is printed at pitch 1 and at
 * pitch 3, and they are different cards with different `unique_id`s that a
 * decklist lists on two separate lines. The dump models that correctly — one
 * entry per (name, pitch) — so `unique_id` is the catalog id and nothing is
 * ever deduped by name.
 *
 * ONE CARD, MANY PRINTINGS. Like MTG, a card is reprinted across sets,
 * editions, foilings and art variations: 16.7k printings for 4.9k cards, and
 * essentially every printing is its own image file. The catalog keeps one row
 * per card and picks a representative printing (see `pickFabPrinting`); card
 * recognition is the half that wants every artwork, and it reads the
 * printings itself (@inkwell/card-recognition's src/prints/fab.ts).
 *
 * IDENTITY IS THE HERO'S CLASS, not the pitch color. Pitch is a per-card
 * resource value and every deck runs all three, so it says nothing about
 * which deck you are looking at; class is a real partition of the card pool
 * (a card is only legal in your deck if it matches your hero's class) and is
 * what deckbuilders themselves print at the top of an export. `Generic` is
 * the colorless bucket — playable in every deck — so it is flagged
 * `identityIgnored`, the same way basic lands and basic energies are.
 *
 * The dump's `types` array is a flat bag mixing the four taxonomies LSS keeps
 * apart (class, talent, type, subtype), so the three closed lists below are
 * what splits it. They are the official ones, from the Card Vault API's
 * `core-classes` / `core-talents` / `core-types` endpoints; anything in
 * `types` that matches none of them is a subtype.
 *
 * LANGUAGES come from the publisher, not the dump. The repo advertises five,
 * but `json/{french,german,italian,spanish}/card.json` hold **three cards
 * each** and `japanese/` 404s. Legend Story Studios' own Card Vault
 * (cardvault.fabtcg.com, the official card database) answers
 * `api.cardvault.fabtcg.com/carddb/api/v1/advanced-search/?language=<code>`
 * with one row per card printed in that language: its printed name and a
 * localized scan on the same S3 bucket the English art is on. Five pages of
 * 1000 at most per language (fr 4.5k, ja 3.6k, it/de/es 2.6k cards today).
 * `zh` exists upstream but holds five cards, so it is not offered. A row
 * names the English printing it localizes (`languages.en`, e.g. `MST131`),
 * which is how it finds our card: through the dump's printing ids, then the
 * row's `card_id` slug (name + pitch) for a code two cards share. Rows for
 * cards the dump has not caught up with yet have no base card and are
 * skipped; they appear the day the dump adds the card.
 *
 * Everything above the `Network` heading is pure.
 */
import {
  compact,
  compactExtra,
  downloadRaw,
  fetchJson,
  fileAgeMs,
  formatBytes,
  formatDuration,
  RAW_CACHE_MAX_AGE_MS,
  rawPath,
  step,
  warn,
  writeRaw,
  type SourceOptions,
} from '../fetch'
import type { CatalogLanguageFile, CatalogSet, CatalogTranslation, GameCatalogFile, OverlayCard } from '../types'

const REPO = 'the-fab-cube/flesh-and-blood-cards'

/** The git ref the dump is read at; `--source <ref>` pins a tag instead. */
export const FAB_DEFAULT_REF = 'master'

export function fabRawUrl(file: string, ref: string = FAB_DEFAULT_REF): string {
  return `https://raw.githubusercontent.com/${REPO}/${ref}/json/english/${file}`
}

export const FAB_SOURCE = {
  name: 'the-fab-cube/flesh-and-blood-cards',
  url: `https://github.com/${REPO}`,
  license: 'Community dataset — free to use per the repository README',
  attribution:
    'Card data from the-fab-cube/flesh-and-blood-cards. Card images © Legend Story Studios. ' +
    'Inkwell Overlay is in no way affiliated with Legend Story Studios.',
} as const

/** Languages the Card Vault prints, in our shared codes (the vault spells them the same). */
export const FAB_LANGUAGES: readonly string[] = ['fr', 'de', 'es', 'it', 'ja'] as const

export const FAB_VAULT_API = 'https://api.cardvault.fabtcg.com/carddb/api/v1'

export const FAB_VAULT_SOURCE = {
  name: 'Flesh and Blood Card Vault',
  url: 'https://cardvault.fabtcg.com',
  attribution:
    'Localized card data from the official Flesh and Blood Card Vault. Card images © Legend Story Studios. ' +
    'Inkwell Overlay is in no way affiliated with Legend Story Studios.',
} as const

// ---------------------------------------------------------------------------
// Raw shapes
// ---------------------------------------------------------------------------

/** One row of the Card Vault's `advanced-search`: a card, as one printing in the asked language. */
export interface FabVaultCard {
  /** Slug of the English name plus the pitch: `10000-year-reunion-1`. */
  card_id: string
  print_id: string
  is_published?: boolean
  printed_name?: string
  /** The same card's printing in each language it exists in; `en` is the plain code (`MST131`). */
  languages?: Record<string, string>
  faces?: Array<{ layout_position?: number; image?: { small?: string; normal?: string; large?: string } }>
}

interface FabVaultPage {
  count: number
  next: string | null
  results: FabVaultCard[]
}

/**
 * One printing. Note `image_url` is the ONLY image the dump carries and it is
 * always the `large` rendition; the small one is derived (see `fabImageUrls`).
 */
export interface FabPrinting {
  unique_id: string
  /** Collector number with the set code on the front: 'MST131', '1HP360'. */
  id: string
  set_id: string
  /** 'A'lpha / 'F'irst / 'U'nlimited / 'N'one. */
  edition?: string
  /** 'S'tandard / 'R'ainbow / 'C'old / 'G'old cold. */
  foiling?: string
  rarity?: string
  expansion_slot?: boolean
  artists?: string[]
  /** 'EA' extended art, 'FA' full art, 'AA' alternate art, 'AB', 'AT', 'HS'. */
  art_variations?: string[]
  flavor_text_plain?: string
  image_url?: string | null
  /** 270 on the ten printings whose art is stored sideways. */
  image_rotation_degrees?: number
  tcgplayer_product_id?: string
  tcgplayer_url?: string
  double_sided_card_info?: { other_face_unique_id?: string; is_front?: boolean; is_DFC?: boolean }[]
}

/** Every stat is a STRING, and '' means the card does not print that stat at all. */
export interface FabCard {
  unique_id: string
  name: string
  /** 'Red' | 'Yellow' | 'Blue' | '' — the pitch color, not the deck identity. */
  color?: string
  /** '1' | '2' | '3' | '' — half of the card's identity. */
  pitch?: string
  cost?: string
  power?: string
  defense?: string
  /** Starting life, on hero cards only. The official API calls this `life`. */
  health?: string
  /** The official API calls this `intellect`. */
  intelligence?: string
  arcane?: string
  /** Flat bag of class + talent + type + subtype; see the file header. */
  types?: string[]
  traits?: string[]
  type_text?: string
  functional_text_plain?: string
  played_horizontally?: boolean
  printings?: FabPrinting[]
}

export interface FabSetPrinting {
  edition?: string
  initial_release_date?: string | null
  out_of_print?: boolean
  set_logo?: string | null
}

export interface FabSet {
  unique_id: string
  id: string
  name: string
  printings?: FabSetPrinting[]
}

// ---------------------------------------------------------------------------
// The four taxonomies LSS keeps apart and the dump flattens into `types`
// ---------------------------------------------------------------------------

/**
 * The 18 core classes, from the Card Vault API's `core-classes`. Lowercased
 * they are the identity option ids of the web app's game registry, so this
 * list and Flesh and Blood's identity options there have to stay in step.
 */
export const FAB_CLASSES: readonly string[] = [
  'Adjudicator', 'Assassin', 'Bard', 'Brute', 'Generic', 'Guardian', 'Illusionist',
  'Mechanologist', 'Merchant', 'Necromancer', 'Ninja', 'Pirate', 'Ranger', 'Runeblade',
  'Shapeshifter', 'Thief', 'Warrior', 'Wizard',
] as const

/** The class every deck may play, so it is never what a deck is built around. */
export const FAB_GENERIC_CLASS = 'Generic'

/** The 17 core talents, from `core-talents`. They ride along as subtypes. */
export const FAB_TALENTS: readonly string[] = [
  'Arakni', 'Chaos', 'Draconic', 'Earth', 'Elemental', 'Ice', 'Light', 'Lightning',
  'Mystic', 'Omens of the Third Age', 'Puffin', 'Revered', 'Reviled', 'Rosetta',
  'Royal', 'Scurv', 'Shadow',
] as const

/**
 * The core card types, most specific first — a card carries several ('Hero'
 * and 'Young'; 'Action' and 'Attack') and the first match down this list is
 * the one label the overlays show. `Attack` is deliberately absent: LSS files
 * it as a subtype, and `type_text` reads 'Action - Attack'.
 *
 * This is LSS's `core-types` plus `Ally`, which their endpoint omits but
 * which is unmistakably a type on the cards themselves ('Draconic Illusionist
 * - Dragon Ally'). `normalizeFab` counts anything that matches none of these
 * so the next type LSS prints shows up in the fetch log instead of quietly
 * becoming 'Card'.
 */
export const FAB_TYPES: readonly string[] = [
  'Hero', 'Demi-Hero', 'Weapon', 'Equipment', 'Token', 'Resource', 'Mentor', 'Companion',
  'Ally', 'Macro', 'Block', 'Attack Reaction', 'Defense Reaction', 'Instant', 'Event', 'Action',
] as const

/** What a card with no recognised type is labelled, and what we count. */
export const FAB_UNKNOWN_TYPE = 'Card'

/**
 * The dump carries a couple of entries LSS uses as placeholders rather than
 * cards ('Dragons of Legend', typed `Invocation Placeholder Card`). They have
 * art and an id, so nothing else would reject them.
 */
export const FAB_PLACEHOLDER_TYPE = 'Placeholder Card'

export const FAB_RARITY_NAMES: Readonly<Record<string, string>> = {
  C: 'Common',
  R: 'Rare',
  S: 'Super Rare',
  M: 'Majestic',
  L: 'Legendary',
  F: 'Fabled',
  T: 'Token',
  B: 'Basic',
  V: 'Marvel',
  P: 'Promo',
}

export const FAB_EDITION_NAMES: Readonly<Record<string, string>> = {
  A: 'Alpha',
  F: 'First',
  U: 'Unlimited',
  N: 'Unspecified',
}

const CLASS_SET = new Set(FAB_CLASSES)
const TALENT_SET = new Set(FAB_TALENTS)
const TYPE_SET = new Set(FAB_TYPES)

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

/**
 * `{ small, large }` from the one URL the dump carries.
 *
 * The CDN serves three renditions under sibling path segments — `small`
 * 180x251, `normal` 376x525, `large` 546x762 — so the small one is a path
 * substitution away. It is deliberately narrow: the substitution only fires
 * on the `/media/cards/large/` segment of LSS's own host. Eleven printings
 * still point at a legacy Google Storage bucket with a different layout, and
 * for those (and anything else that does not match) small simply *is* large.
 */
export function fabImageUrls(imageUrl: string): { small: string; large: string } {
  const small = imageUrl.replace('/media/cards/large/', '/media/cards/small/')
  return { small, large: imageUrl }
}

/** '1' -> 1; '', 'X' and 'XX' -> null (the cost is not a number on that card). */
export function fabNumber(value: string | undefined): number | null {
  const trimmed = (value ?? '').trim()
  if (trimmed === '') return null
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isFinite(parsed) && String(parsed) === trimmed ? parsed : null
}

/** 'MST131' with set 'MST' -> '131'; anything unprefixed is left alone. */
export function fabCollectorNumber(printingId: string, setId: string): string {
  return printingId.startsWith(setId) ? printingId.slice(setId.length) : printingId
}

/**
 * The key that changes exactly when the picture does: set + collector number
 * + art variations. A Rainbow Foil or an Unlimited reprint of a printing is
 * the same picture; an extended or alternate art is not. The printings file
 * (../printings/fab.ts) and the recognizer's prints collapse on it.
 */
export function fabArtworkKey(printing: Pick<FabPrinting, 'set_id' | 'id' | 'art_variations'>): string {
  const variations = [...(printing.art_variations ?? [])].sort().join('+')
  return `${printing.set_id}/${printing.id}/${variations}`
}

/**
 * The printing whose art and set the catalog row carries.
 *
 * Preference, in order, each step only narrowing a non-empty field so a card
 * printed *only* as a rainbow-foil extended art still resolves:
 *   1. it has an image at all
 *   2. no art variation — the plain frame is what a player pictures
 *   3. standard foiling — a rainbow foil scan is the same art through a filter
 *   4. the earliest released set, so the row is the card's original printing
 *
 * Oldest rather than newest on purpose: a reprint should not silently swap
 * the art out from under every saved overlay six months from now. The card's
 * id is `unique_id` either way, so this choice never moves an id.
 */
export function pickFabPrinting(
  printings: readonly FabPrinting[],
  releaseBySet: ReadonlyMap<string, string> = new Map(),
): FabPrinting | null {
  const narrow = (pool: FabPrinting[], keep: (printing: FabPrinting) => boolean): FabPrinting[] => {
    const next = pool.filter(keep)
    return next.length > 0 ? next : pool
  }

  let pool = printings.filter((printing) => (printing.image_url ?? '').trim() !== '')
  if (pool.length === 0) return null
  pool = narrow(pool, (printing) => (printing.art_variations ?? []).length === 0)
  pool = narrow(pool, (printing) => printing.foiling === 'S')

  // Undated sets (promos, prize cards) sort last rather than first: they are
  // rarely the printing anyone pictures.
  const FAR_FUTURE = '9999'
  return [...pool].sort((a, b) => {
    const dateA = releaseBySet.get(a.set_id) ?? FAR_FUTURE
    const dateB = releaseBySet.get(b.set_id) ?? FAR_FUTURE
    return dateA.localeCompare(dateB) || a.id.localeCompare(b.id)
  })[0]!
}

/** Earliest `initial_release_date` per set code, as a YYYY-MM-DD string. */
export function fabReleaseDates(rawSets: readonly FabSet[]): Map<string, string> {
  const dates = new Map<string, string>()
  for (const set of rawSets) {
    for (const printing of set.printings ?? []) {
      const raw = (printing.initial_release_date ?? '').slice(0, 10)
      if (raw === '') continue
      const current = dates.get(set.id)
      if (current === undefined || raw < current) dates.set(set.id, raw)
    }
  }
  return dates
}

export interface FabTaxonomy {
  /** Registry identity ids (lowercased class names), Generic included. */
  classes: string[]
  talents: string[]
  /** The one label the overlays show. */
  type: string
  /** Talents first, then the leftovers (Young, Aura, Arms, 1H, Sword...). */
  subtypes: string[]
}

/** Split the dump's flat `types` bag back into LSS's four taxonomies. */
export function fabTaxonomy(types: readonly string[] = []): FabTaxonomy {
  const classes: string[] = []
  const talents: string[] = []
  const rest: string[] = []
  const present = new Set<string>()

  for (const entry of types) {
    const value = entry.trim()
    if (value === '' || present.has(value)) continue
    present.add(value)
    if (CLASS_SET.has(value)) classes.push(value)
    else if (TALENT_SET.has(value)) talents.push(value)
    else if (!TYPE_SET.has(value)) rest.push(value)
  }

  // First match down FAB_TYPES, which is ordered most specific first.
  const type = FAB_TYPES.find((candidate) => present.has(candidate)) ?? FAB_UNKNOWN_TYPE

  return {
    classes: classes.map((value) => value.toLowerCase()),
    talents,
    type,
    subtypes: [...talents, ...rest],
  }
}

export type FabSkipReason = 'no_printing' | 'no_image' | 'placeholder'

export function normalizeFabCard(
  raw: FabCard,
  releaseBySet: ReadonlyMap<string, string> = new Map(),
  setNames: ReadonlyMap<string, string> = new Map(),
): OverlayCard | FabSkipReason {
  if ((raw.types ?? []).includes(FAB_PLACEHOLDER_TYPE)) return 'placeholder'
  const printing = pickFabPrinting(raw.printings ?? [], releaseBySet)
  if (!printing) return (raw.printings ?? []).length === 0 ? 'no_printing' : 'no_image'
  const imageUrl = (printing.image_url ?? '').trim()
  if (imageUrl === '') return 'no_image'

  const { classes, talents, type, subtypes } = fabTaxonomy(raw.types)
  const { small, large } = fabImageUrls(imageUrl)
  const pitch = (raw.pitch ?? '').trim()

  const extra = compactExtra({
    // Pitch is half the card's identity, so it is on every row even though it
    // is not the deck identity — the decklist parser matches on (name, pitch).
    pitch: pitch === '' ? undefined : fabNumber(pitch),
    pitchColor: (raw.color ?? '').trim() || undefined,
    power: fabNumber(raw.power) ?? undefined,
    defense: fabNumber(raw.defense) ?? undefined,
    // Heroes only: the life a player actually starts on. It is per hero, not
    // per format — 40 is only the Classic Constructed norm, and Kano is 30.
    life: fabNumber(raw.health) ?? undefined,
    intellect: fabNumber(raw.intelligence) ?? undefined,
    arcane: fabNumber(raw.arcane) ?? undefined,
    talents: talents.length > 0 ? talents : undefined,
    typeText: raw.type_text?.trim() || undefined,
    edition: printing.edition ? (FAB_EDITION_NAMES[printing.edition] ?? printing.edition) : undefined,
    printings: (raw.printings ?? []).length,
    // The ten sideways printings, so the overlay can rotate them.
    rotation: printing.image_rotation_degrees ? printing.image_rotation_degrees : undefined,
    horizontal: raw.played_horizontally === true ? true : undefined,
    // Read sideways, but Legend Story Studios ships the file portrait with
    // the art turned in it, so it takes a quarter turn — no `landscapeImage`.
    orientation: raw.played_horizontally === true ? 'landscape' : undefined,
    // Generic is legal in every deck, so it never says what a deck is built
    // around — the same reason basic lands and basic energies are ignored.
    identityIgnored: classes.length === 1 && classes[0] === FAB_GENERIC_CLASS.toLowerCase() ? true : undefined,
  })

  return compact<OverlayCard>({
    id: raw.unique_id,
    name: raw.name,
    // The pitch is what tells two same-named cards apart everywhere a player
    // reads one, so it is the subtitle rather than a hidden field.
    subtitle: pitch === '' ? undefined : `Pitch ${pitch}`,
    setCode: printing.set_id,
    setName: setNames.get(printing.set_id) ?? printing.set_id,
    number: fabCollectorNumber(printing.id, printing.set_id),
    rarity: printing.rarity ? (FAB_RARITY_NAMES[printing.rarity] ?? printing.rarity) : undefined,
    type,
    subtypes: subtypes.length > 0 ? subtypes : undefined,
    cost: fabNumber(raw.cost),
    colors: classes,
    text: raw.functional_text_plain?.trim() || undefined,
    artist: printing.artists?.[0],
    imageSmall: small,
    imageLarge: large,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

export function normalizeFabSets(rawSets: readonly FabSet[], cards: readonly OverlayCard[]): CatalogSet[] {
  const counts = new Map<string, number>()
  for (const card of cards) counts.set(card.setCode, (counts.get(card.setCode) ?? 0) + 1)

  const byId = new Map(rawSets.map((set) => [set.id, set]))
  const releases = fabReleaseDates(rawSets)
  const sets: CatalogSet[] = []
  for (const [code, cardCount] of counts) {
    sets.push(
      compact<CatalogSet>({
        code,
        name: byId.get(code)?.name ?? code,
        releaseDate: releases.get(code),
        cardCount,
        // The dump's `set_logo` is a full wordmark, one of them 10 MB, and
        // LSS's asset terms forbid their logos in third-party apps anyway.
        // No icon is better than a forbidden one.
      }),
    )
  }
  return sets.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.code.localeCompare(b.code))
}

export function normalizeFab(
  rawCards: readonly FabCard[],
  rawSets: readonly FabSet[],
  fetchedAt = new Date().toISOString(),
): { file: GameCatalogFile; skipped: Record<FabSkipReason, number>; unknownTypes: string[] } {
  const releases = fabReleaseDates(rawSets)
  const setNames = new Map(rawSets.map((set) => [set.id, set.name]))
  const cards: OverlayCard[] = []
  const skipped: Record<FabSkipReason, number> = { no_printing: 0, no_image: 0, placeholder: 0 }
  const unknownTypes = new Set<string>()

  for (const raw of rawCards) {
    const normalized = normalizeFabCard(raw, releases, setNames)
    if (typeof normalized === 'string') skipped[normalized] += 1
    else {
      if (normalized.type === FAB_UNKNOWN_TYPE) {
        for (const entry of raw.types ?? []) unknownTypes.add(entry)
      }
      cards.push(normalized)
    }
  }

  return {
    unknownTypes: [...unknownTypes].sort(),
    file: {
      gameId: 'fab',
      version: 1,
      fetchedAt,
      source: { ...FAB_SOURCE },
      sets: normalizeFabSets(rawSets, cards),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Pure normalization: languages (the Card Vault)
// ---------------------------------------------------------------------------

/**
 * A card's Card Vault slug, as we can rebuild it: `10,000 Year Reunion` at
 * pitch 1 -> `10000-year-reunion-1`. The vault keeps a double dash where a
 * `//` stood (`mistcloak-gully--inner-chi-3`), so both sides are compared
 * through this, which collapses dashes; `fabVaultSlug(row.card_id)` is a
 * no-op apart from that.
 */
export function fabVaultSlug(name: string, pitch?: number | string | null): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`".,!?]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const suffix = pitch === undefined || pitch === null || pitch === '' ? '' : `-${pitch}`
  return `${base}${suffix}`
}

/** The row's first face's scans; `large` falls back to `normal`. Anything not https is ignored. */
export function fabVaultImages(row: FabVaultCard): { small?: string; large?: string } {
  const face = [...(row.faces ?? [])].sort((a, b) => (a.layout_position ?? 0) - (b.layout_position ?? 0))[0]
  const ok = (url: string | undefined) => (url && url.startsWith('https://') ? url : undefined)
  const large = ok(face?.image?.large) ?? ok(face?.image?.normal)
  const small = ok(face?.image?.small) ?? large
  return { small, large }
}

/** English printing code (`MST131`) -> the dump's `unique_id`s printed under it. */
export function fabPrintIndex(rawCards: readonly FabCard[]): Map<string, string[]> {
  const index = new Map<string, string[]>()
  for (const card of rawCards) {
    for (const printing of card.printings ?? []) {
      const ids = index.get(printing.id) ?? []
      if (!ids.includes(card.unique_id)) ids.push(card.unique_id)
      index.set(printing.id, ids)
    }
  }
  return index
}

export type FabLanguageSkipReason = 'unpublished' | 'not_in_catalog' | 'ambiguous' | 'duplicate'

/**
 * One language's sidecar. Every card the vault prints in the language is a
 * member, `{}` when it changes nothing (the sidecar's membership is what
 * "printed in this language" means); the name and the scans are only carried
 * when they differ from the base card.
 */
export function normalizeFabLanguage(
  language: string,
  rows: readonly FabVaultCard[],
  base: GameCatalogFile,
  printIndex: ReadonlyMap<string, readonly string[]>,
  fetchedAt = new Date().toISOString(),
): { file: CatalogLanguageFile; skipped: Record<FabLanguageSkipReason, number> } {
  const byId = new Map(base.cards.map((card) => [card.id, card]))
  const bySlug = new Map<string, OverlayCard[]>()
  for (const card of base.cards) {
    const slug = fabVaultSlug(card.name, card.extra?.pitch as number | undefined)
    bySlug.set(slug, [...(bySlug.get(slug) ?? []), card])
  }
  const cards: Record<string, CatalogTranslation> = {}
  const skipped: Record<FabLanguageSkipReason, number> = { unpublished: 0, not_in_catalog: 0, ambiguous: 0, duplicate: 0 }

  for (const row of rows) {
    if (row.is_published === false) {
      skipped.unpublished += 1
      continue
    }
    // A split card is one card under a `--` id (`arcane-seeds--life-1`, our "Arcane Seeds // Life");
    // a double-faced one is two (`figment-of-war-2--bellona-archangel-of-war`), and the row is its front.
    const front = row.card_id.split('--')[0]!
    let bySlugHit = bySlug.get(fabVaultSlug(row.card_id)) ?? []
    if (bySlugHit.length === 0 && front !== row.card_id) bySlugHit = bySlug.get(fabVaultSlug(front)) ?? []
    const fromCode = (printIndex.get(row.languages?.en ?? '') ?? []).filter((id) => byId.has(id))
    let card: OverlayCard | undefined
    if (fromCode.length === 1) card = byId.get(fromCode[0]!)
    else if (fromCode.length > 1) {
      // A code two cards share (both faces of a double-faced card): the slug picks.
      const picked = bySlugHit.filter((hit) => fromCode.includes(hit.id))
      if (picked.length !== 1) {
        skipped.ambiguous += 1
        continue
      }
      card = picked[0]
    } else if (bySlugHit.length === 1) card = bySlugHit[0]
    else if (bySlugHit.length > 1) {
      skipped.ambiguous += 1
      continue
    }
    if (!card) {
      skipped.not_in_catalog += 1
      continue
    }
    if (cards[card.id]) {
      skipped.duplicate += 1
      continue
    }

    // The vault writes a split card's halves `Graines d’arcane||Vie`; the dump, and so our name, `A // B`.
    const name = (row.printed_name ?? '').split('||').map((part) => part.trim()).join(' // ').trim()
    const { small, large } = fabVaultImages(row)
    cards[card.id] = compact<CatalogTranslation>({
      name: name !== '' && name !== card.name ? name : undefined,
      imageSmall: small && small !== card.imageSmall ? small : undefined,
      imageLarge: large && large !== card.imageLarge ? large : undefined,
    })
  }

  return {
    file: {
      gameId: 'fab',
      version: 1,
      language,
      fetchedAt,
      source: { ...FAB_VAULT_SOURCE },
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/** Every row of one language, cached in data/fab/raw/ like any other download. */
async function fetchFabVaultLanguage(language: string, force: boolean): Promise<FabVaultCard[]> {
  const name = `cardvault-cards.${language}.json`
  const target = rawPath('fab', name)
  const age = await fileAgeMs(target)
  if (!force && age !== null && age < RAW_CACHE_MAX_AGE_MS) {
    step(`reusing cached ${name} (${formatDuration(age)} old) — pass --force to re-download`)
    return (await Bun.file(target).json()) as FabVaultCard[]
  }
  const rows: FabVaultCard[] = []
  let url: string | null = `${FAB_VAULT_API}/advanced-search/?language=${encodeURIComponent(language)}&page_size=1000`
  let expected = 0
  while (url) {
    const page: FabVaultPage = await fetchJson<FabVaultPage>(url, { label: `card vault ${language} page`, timeoutMs: 120_000 })
    if (!Array.isArray(page.results)) throw new Error('the Card Vault answered without results')
    expected = page.count
    rows.push(...page.results)
    url = page.next
    // Polite: a handful of sequential pages, never in parallel.
    if (url) await Bun.sleep(250)
  }
  // A short read would silently drop a language's cards from the sidecar.
  if (rows.length !== expected) throw new Error(`the Card Vault listed ${expected} ${language} cards but served ${rows.length}`)
  await writeRaw('fab', name, JSON.stringify(rows))
  return rows
}

export async function* fetchFabLanguages(
  languages: string[],
  base: GameCatalogFile,
  options: SourceOptions = {},
): AsyncGenerator<CatalogLanguageFile> {
  // The vault names the English printing; the dump says which card that is.
  const ref = options.source?.trim() || FAB_DEFAULT_REF
  const cardsFile = await downloadRaw('fab', 'fab-cards.json', fabRawUrl('card.json', ref), {
    force: false,
    label: `${REPO}@${ref} card.json`,
  })
  const printIndex = fabPrintIndex((await Bun.file(cardsFile).json()) as FabCard[])

  for (const language of languages) {
    if (!FAB_LANGUAGES.includes(language)) {
      warn(`the Card Vault has no ${language} cards; skipping`)
      continue
    }
    const started = Date.now()
    try {
      const rows = await fetchFabVaultLanguage(language, options.force === true)
      if (rows.length === 0) throw new Error(`the Card Vault returned no ${language} cards`)
      const { file, skipped } = normalizeFabLanguage(language, rows, base, printIndex)
      step(`${language}: ${Object.keys(file.cards).length} of ${rows.length} card(s) localized, ${formatDuration(Date.now() - started)}`)
      for (const [reason, count] of Object.entries(skipped)) {
        if (count > 0) step(`${language}: skipped ${count} (${reason})`)
      }
      yield file
    } catch (error) {
      warn(`${language}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export async function fetchFab(options: SourceOptions = {}): Promise<GameCatalogFile> {
  const fetchedAt = new Date().toISOString()
  const ref = options.source?.trim() || FAB_DEFAULT_REF
  if (ref !== FAB_DEFAULT_REF) step(`pinned to ref '${ref}'`)

  // 23.5 MB on disk, ~1.6 MB on the wire; raw.githubusercontent gzips it and
  // `fetchBytes` asks for that, so the raw cache holds the decompressed copy.
  const cardsFile = await downloadRaw('fab', 'fab-cards.json', fabRawUrl('card.json', ref), {
    force: options.force,
    label: `${REPO}@${ref} card.json`,
  })
  const setsFile = await downloadRaw('fab', 'fab-sets.json', fabRawUrl('set.json', ref), {
    force: options.force,
    label: `${REPO}@${ref} set.json`,
  })

  const rawCards = (await Bun.file(cardsFile).json()) as FabCard[]
  const rawSets = (await Bun.file(setsFile).json()) as FabSet[]
  if (!Array.isArray(rawCards) || rawCards.length === 0) throw new Error('the-fab-cube returned no cards')
  if (!Array.isArray(rawSets) || rawSets.length === 0) throw new Error('the-fab-cube returned no sets')

  const printings = rawCards.reduce((sum, card) => sum + (card.printings?.length ?? 0), 0)
  step(`received ${rawCards.length} cards (${printings} printings) and ${rawSets.length} sets`)

  const { file, skipped, unknownTypes } = normalizeFab(rawCards, rawSets, fetchedAt)
  for (const [reason, count] of Object.entries(skipped)) {
    if (count > 0) step(`skipped ${count} (${reason})`)
  }
  if (unknownTypes.length > 0) {
    // Not fatal — those cards still ship, labelled 'Card' — but it means LSS
    // printed a type FAB_TYPES has not been told about.
    warn(`unrecognised card type(s), add the real one to FAB_TYPES: ${unknownTypes.join(', ')}`)
  }
  const undated = file.sets.filter((set) => !set.releaseDate).length
  if (undated > 0) warn(`${undated} set(s) have no release date upstream (promos and prize cards); they sort last`)
  step(`kept one row per card; ${formatBytes(Buffer.byteLength(JSON.stringify(file.cards)))} of cards`)
  return file
}
