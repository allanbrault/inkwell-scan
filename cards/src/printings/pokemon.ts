/**
 * Pokémon printings — every variant TCGdex's card database records for a
 * card: the plain card, its reverse holo, the Poké Ball / Master Ball pattern
 * reverses (151, Prismatic Evolutions, Black Bolt / White Flare...), 1st
 * edition and shadowless Base Set, cosmos / cracked-ice promos, the set-logo,
 * staff, prerelease and league stamps, jumbo cards. About 35k printings for
 * the catalog's 21k cards: what a collector site such as Pokécardex lists as
 * separate lines, and what the catalog alone (one row per card, "Foil /
 * Non-foil") could not tell apart.
 *
 * The file is TCGdex's cards-database tarball, cached for a day in
 * data/pokemon/raw/tcgdex-cards-database.tar.gz (../sources/tcgdex-database.ts)
 * and shared with anything else that reads it. Each card file's `variants[]` is one entry per printing:
 *
 *   { type: 'normal' | 'holo' | 'reverse' | 'lenticular' | 'metal',
 *     subtype?: 'shadowless' | 'unlimited' | '1999-2000-copyright' | ...,
 *     foil?: 'pokeball' | 'masterball' | 'cosmos' | 'cracked-ice' | ...,
 *     size?: 'standard' | 'jumbo',
 *     stamp?: ['1st-edition' | 'set-logo' | 'staff' | 'pre-release' | ...],
 *     languages?: ['de'], thirdParty: {...} }
 *
 *   id        the card id for the card's plain printing — the first variant
 *             with no stamp, subtype, pattern or jumbo size (TCGdex lists it
 *             first), so every copy already filed under the card id stays on
 *             that printing — and `<card id>~<slug>` for the others
 *             ('sv08.5-001~reverse-pokeball'). `~` because the recognizer's
 *             face-qualified ids use `:` and a print id travels in URLs.
 *   finishes  one per printing: 'normal', 'holo', 'reverse holo'...
 *   treatments  the pattern, the stamps, the subtype, jumbo, in that order
 *   edition   'First' for a 1st-edition stamp, 'Unlimited' for that subtype
 *   art       the card id: every variant shows the card's one artwork, which
 *             is also the recognizer's print id (./join.ts takes it as is)
 *
 * Every catalog card gets at least its own printing, so a card the database
 * does not describe still resolves by print id. Marketplace ids are not
 * copied: about 6% of TCGdex's are wrong, so a printing is never a price
 * link on its own.
 */
import { step, warn, type SourceOptions } from '../fetch'
import { fetchTcgdexDatabaseFiles, readTcgdexDatabase, type Literal } from '../sources/tcgdex-database'
import { POKEMON_SOURCE } from '../sources/pokemon'
import type { GameCatalogFile } from '../types'
import { PRINTINGS_FILE_VERSION, type CatalogPrinting, type PrintingSet, type PrintingsFile } from './types'

/** One `variants[]` entry, reduced to what tells printings apart. */
export interface PokemonVariant {
  type: string
  subtype?: string
  foil?: string
  size?: string
  stamps: string[]
  languages?: string[]
}

const FINISH_NAMES: Readonly<Record<string, string>> = {
  normal: 'normal',
  holo: 'holo',
  reverse: 'reverse holo',
}

/** Spellings a slug's title case gets wrong. */
const WORDS: Readonly<Record<string, string>> = {
  pokemon: 'Pokémon',
  pokeball: 'Poké Ball',
  'poke-ball': 'Poké Ball',
  masterball: 'Master Ball',
  duskball: 'Dusk Ball',
  loveball: 'Love Ball',
  friendball: 'Friend Ball',
  quickball: 'Quick Ball',
  mcdonalds: "McDonald's",
  'eb-games': 'EB Games',
  gamestop: 'GameStop',
  wotc: 'WotC',
  'pre-release': 'Prerelease',
  'e-reader': 'e-Reader',
  'no-e-reader': 'No e-Reader',
  'set-logo': 'Set logo',
  'cracked-ice': 'Cracked ice',
  'team-rocket': 'Team Rocket',
  '1999-2000-copyright': '1999-2000 copyright',
  '1999-copyright': '1999 copyright',
  'poke-ball-league': 'Poké Ball League',
  'pokemon-center': 'Pokémon Center',
  'pokemon-day': 'Pokémon Day',
  'player-rewards-program': 'Player Rewards Program',
  'professor-program': 'Professor Program',
  'regional-championships': 'Regional Championships',
  'national-championships': 'National Championships',
  'state-championships': 'State Championships',
  'city-championships': 'City Championships',
  'gym-challenge': 'Gym Challenge',
  'comic-con': 'Comic-Con',
  '30th-anniversary': '30th Anniversary',
  '25th-celebration': '25th Celebration',
}

/** 'missing-expansion-symbol' -> 'Missing expansion symbol'; with `names`, 'jason-klaczynski' -> 'Jason Klaczynski'. */
function humanize(slug: string, names = false): string {
  const known = WORDS[slug]
  if (known) return known
  const words = slug.split('-').map((word) => WORDS[word] ?? word)
  if (names) return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
  const text = words.join(' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Patterns that are a holo of their own rather than a ball or a logo. */
const HOLO_PATTERNS = new Set(['cosmos', 'cracked-ice', 'tinsel', 'galaxy', 'mirror', 'starlight'])

/** 'Poké Ball pattern', 'Cosmos holo', 'Rainbow foil'. */
export function pokemonPatternLabel(foil: string): string {
  if (HOLO_PATTERNS.has(foil)) return `${humanize(foil)} holo`
  if (foil === 'rainbow' || foil === 'gold') return `${humanize(foil)} foil`
  return `${humanize(foil)} pattern`
}

/**
 * Stamps that are a player's name (World Championships decks, a stamp per
 * player) read as names: 'Jason Klaczynski'. Everything else is a word
 * followed by "stamp": 'Staff stamp', 'Worlds 2010 stamp'.
 */
const NAME_STAMP = /^[a-z]+-[a-z]+(?:-[a-z]+)?$/
const WORD_STAMPS = new Set([
  'countdown-calendar',
  'pikachu-tail',
  'quarter-finalist',
  'semi-finalist',
  'trick-or-trade',
  'top-sixteen',
  'top-thirty-two',
  'top-eight',
])

export function pokemonStampLabel(stamp: string): string {
  if (!WORDS[stamp] && !WORD_STAMPS.has(stamp) && NAME_STAMP.test(stamp)) return `${humanize(stamp, true)} stamp`
  return `${humanize(stamp)} stamp`
}

function strings(value: Literal): string[] {
  if (typeof value === 'string') return value ? [value] : []
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
}

function text(value: Literal): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** The order a card's plain finishes are listed in: the first is the printing that keeps the card id. */
const LEGACY_TYPES = ['normal', 'holo', 'reverse'] as const

/**
 * A card file's `variants[]`, in file order; entries without a type are
 * dropped. Sword & Shield's first sets still use the older form, an object of
 * booleans (`{ normal: true, reverse: true, holo: false, firstEdition: false }`).
 */
export function pokemonVariants(card: { [key: string]: Literal }): PokemonVariant[] {
  const out: PokemonVariant[] = []
  if (card.variants && typeof card.variants === 'object' && !Array.isArray(card.variants)) {
    const legacy = card.variants as { [key: string]: Literal }
    return LEGACY_TYPES.filter((type) => legacy[type] === true).map((type) => ({ type, stamps: [] }))
  }
  for (const entry of Array.isArray(card.variants) ? card.variants : []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as { [key: string]: Literal }
    const type = text(record.type)
    if (!type) continue
    const size = text(record.size)
    const languages = strings(record.languages)
    out.push({
      type,
      ...(text(record.subtype) ? { subtype: text(record.subtype) } : {}),
      ...(text(record.foil) ? { foil: text(record.foil) } : {}),
      ...(size && size !== 'standard' ? { size } : {}),
      stamps: strings(record.stamp),
      ...(languages.length > 0 ? { languages } : {}),
    })
  }
  return out
}

/** 'reverse-pokeball', 'holo-shadowless-1st-edition'. Unique per distinct variant. */
export function pokemonVariantSlug(variant: PokemonVariant): string {
  return [variant.type, variant.subtype, variant.foil, variant.size, ...variant.stamps, ...(variant.languages ?? [])]
    .filter((part): part is string => !!part)
    .join('-')
}

/** The plain printing: no stamp, subtype (Base Set's 'unlimited' aside), pattern or jumbo size. */
function isPlain(variant: PokemonVariant): boolean {
  return (
    variant.stamps.length === 0 &&
    (!variant.subtype || variant.subtype === 'unlimited') &&
    !variant.foil &&
    !variant.size &&
    !variant.languages
  )
}

export function pokemonPrintingFromVariant(
  variant: PokemonVariant,
  card: { id: string; setCode: string; number: string },
  plain: boolean,
): CatalogPrinting {
  const treatments: string[] = []
  if (variant.foil) treatments.push(pokemonPatternLabel(variant.foil))
  for (const stamp of variant.stamps) if (stamp !== '1st-edition') treatments.push(pokemonStampLabel(stamp))
  if (variant.subtype && variant.subtype !== 'unlimited') treatments.push(humanize(variant.subtype))
  if (variant.size) treatments.push(humanize(variant.size))
  const edition = variant.stamps.includes('1st-edition') ? 'First' : variant.subtype === 'unlimited' ? 'Unlimited' : undefined
  const lang = variant.languages?.length === 1 && variant.languages[0] !== 'en' ? variant.languages[0] : undefined
  return {
    id: plain ? card.id : `${card.id}~${pokemonVariantSlug(variant)}`,
    cardId: card.id,
    set: card.setCode,
    ...(card.number ? { number: card.number } : {}),
    art: card.id,
    ...(lang ? { lang } : {}),
    finishes: [FINISH_NAMES[variant.type] ?? variant.type],
    ...(treatments.length > 0 ? { treatments } : {}),
    ...(edition ? { edition } : {}),
  }
}

/**
 * One card's printings: the plain one first under the card id, then every
 * other variant in file order. Duplicate entries (a few cards list the same
 * variant twice) are kept once. A card without variants is its own printing.
 */
export function pokemonCardPrintings(
  card: { id: string; setCode: string; number: string },
  variants: readonly PokemonVariant[],
): CatalogPrinting[] {
  if (variants.length === 0) return [{ id: card.id, cardId: card.id, set: card.setCode, ...(card.number ? { number: card.number } : {}), art: card.id }]
  const plainIndex = Math.max(0, variants.findIndex(isPlain))
  const out: CatalogPrinting[] = [pokemonPrintingFromVariant(variants[plainIndex]!, card, true)]
  const seen = new Set<string>([pokemonVariantSlug(variants[plainIndex]!)])
  for (const [index, variant] of variants.entries()) {
    if (index === plainIndex) continue
    const slug = pokemonVariantSlug(variant)
    if (seen.has(slug)) continue
    seen.add(slug)
    out.push(pokemonPrintingFromVariant(variant, card, false))
  }
  return out
}

/**
 * Database card literals (readTcgdexDatabase) + the catalog -> the printings
 * file. Pure. `fill`: the printings of cards the database has no variants for
 * (the XY and Sun & Moon sets), by card id.
 */
export function buildPokemonPrintings(
  databaseCards: ReadonlyMap<string, { [key: string]: Literal }>,
  catalog: Pick<GameCatalogFile, 'cards' | 'sets'>,
  fetchedAt = new Date().toISOString(),
  fill: ReadonlyMap<string, readonly PokemonVariant[]> = new Map(),
): { file: PrintingsFile; described: number } {
  const sets: Record<string, PrintingSet> = {}
  for (const set of catalog.sets) sets[set.code] = { name: set.name, ...(set.releaseDate ? { releasedAt: set.releaseDate } : {}) }
  const printings: CatalogPrinting[] = []
  let described = 0
  for (const card of catalog.cards) {
    const literal = databaseCards.get(card.id)
    const known = literal ? pokemonVariants(literal) : []
    if (known.length > 0) described += 1
    const variants = known.length > 0 ? known : (fill.get(card.id) ?? [])
    printings.push(...pokemonCardPrintings(card, variants))
  }
  return {
    file: {
      gameId: 'pokemon',
      version: PRINTINGS_FILE_VERSION,
      fetchedAt,
      source: { name: 'TCGdex cards-database', url: 'https://github.com/tcgdex/cards-database', license: POKEMON_SOURCE.license, attribution: POKEMON_SOURCE.attribution },
      sets,
      printings,
    },
    described,
  }
}

/** Printings of the cards the database has no variants for, from another source; a failure is the hook's own to handle. */
export type PokemonVariantFill = (
  cardIds: ReadonlySet<string>,
  base: GameCatalogFile,
  options: SourceOptions,
) => Promise<ReadonlyMap<string, readonly PokemonVariant[]>>

export async function fetchPokemonPrintings(
  base: GameCatalogFile,
  options: SourceOptions = {},
  fillVariants?: PokemonVariantFill,
): Promise<PrintingsFile> {
  const files = await fetchTcgdexDatabaseFiles({ force: options.force })
  if (!files) throw new Error('tcgdex cards-database unavailable and no cached copy')
  const database = readTcgdexDatabase(files)
  if (database.errors.length > 0) warn(`tcgdex cards-database: ${database.errors.length} file(s) unreadable, e.g. ${database.errors[0]}`)
  const bare = new Set(
    base.cards.filter((card) => !pokemonVariants(database.cards.get(card.id) ?? {}).length).map((card) => card.id),
  )
  const fill = fillVariants ? await fillVariants(bare, base, options) : undefined
  if (fill) step(`${fill.size} of ${bare.size} cards without variants in the database were filled in`)
  const { file, described } = buildPokemonPrintings(database.cards, base, undefined, fill)
  step(`${file.printings.length} printings of ${base.cards.length} cards (${described} with variants in the database)`)
  return file
}
