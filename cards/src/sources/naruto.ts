/**
 * NARUTO CARD GAME (Bandai) — PREPARED, NOT YET LIVE.
 *
 * Bandai announced this game for a **Summer 2027** worldwide release. As of
 * this writing there is no card list to fetch, from Bandai or anyone else:
 *
 *   naruto-cardgame.com/en/cardlist/   404      <- the trigger; see below
 *   apitcg.com                         no `naruto` slug (16 games, checked)
 *   community datasets                 none exist for this game
 *
 * About twenty-five cards have been shown as sample art, and the rules and
 * the card anatomy are published on the official site. So this module is the
 * pure half of a source with the network half stubbed: `normalizeNaruto` is
 * written and tested against fixtures transcribed from the real spoiled
 * cards, and `fetchNaruto` reports the upstream as pending rather than
 * inventing a catalog. `catalogs fetch all` skips it with a note instead of
 * failing, and `catalogs status` shows it as pending.
 *
 * THE TRIGGER. Every other Bandai card game serves a plain server-rendered
 * card list — `en.onepiece-cardgame.com/cardlist/?series=<id>`,
 * `gundam-gcg.com/en/cards/`, `unionarena-tcg.com/en/cardlist/` — and Naruto's
 * equivalent path is the one thing missing. When
 * `https://www.naruto-cardgame.com/en/cardlist/` stops returning 404, this
 * module gets a `fetchNarutoCardList` that walks its `?series=` pages into
 * `NarutoCard`s and hands them to the normalizer below, which does not
 * change. `narutoUpstreamReady()` is that check, one HTTP request.
 *
 * WHAT IS DELIBERATELY MISSING. Bandai has said a deck's cards are "determined
 * by the color of their Leader" but has never published the colour names.
 * Sampling the printed frames finds at least three families (magenta, cyan,
 * a purple), and every other Bandai game uses Red/Blue/Green/Purple/Black/
 * Yellow — but guessing would put invented ids into saved room settings that
 * a real release would then contradict. So `colors` stays empty until the
 * card list names them, and the registry gives the game no identity options.
 *
 * Do not confuse colour with the trait line: its first token is the chakra
 * nature (Wind, Fire, Lightning, Water, Taijutsu, Illusion, Special), and it
 * does not track the frame colour — Naruto is Wind on magenta, Ino is Special
 * on purple, Shikamaru is Special on magenta.
 *
 * LEGAL. The official site's footer reads "All images, text and data on this
 * website may not be reproduced without permission", with no fan-content
 * policy to work under. Card art would be hotlinked from Bandai's own CDN,
 * the way this repo already hotlinks Scryfall and TCGdex, and the catalog
 * file is gitignored and rebuilt at deploy — nothing is mirrored into git.
 *
 * Everything above the `Network` heading is pure.
 */
import { SourcePendingError, compact, compactExtra, step, type SourceOptions } from '../fetch'
import type { CatalogSet, GameCatalogFile, OverlayCard } from '../types'

export const NARUTO_SITE = 'https://www.naruto-cardgame.com'

/** The 404 that becomes a 200 when this game is implementable. */
export const NARUTO_CARD_LIST_URL = `${NARUTO_SITE}/en/cardlist/`

export const NARUTO_SOURCE = {
  name: 'NARUTO CARD GAME official card list',
  url: NARUTO_CARD_LIST_URL,
  attribution:
    'NARUTO CARD GAME © Masashi Kishimoto, Scott / SHUEISHA · © BANDAI. ' +
    'Inkwell Overlay is an unofficial fan project, not affiliated with or endorsed by Bandai or Shueisha.',
} as const

/**
 * The five card types printed on the sample cards. A Character's stat line is
 * DMG / POW / HP; a Leader's is DMG / POW / LIFE.
 */
export const NARUTO_TYPES: readonly string[] = [
  'Leader', 'Character', 'EX Character', 'Chakra', 'Summon',
] as const

/**
 * Starting Life, from the Leader card face — both spoiled Leaders print 15,
 * and the game is won by taking the opponent's Leader to 0 (JP calls the
 * track LP). Used as the registry's `score.start`; a Leader that prints a
 * different value would carry it in `extra.life`.
 */
export const NARUTO_DEFAULT_LIFE = 15

// ---------------------------------------------------------------------------
// Raw shapes
// ---------------------------------------------------------------------------

/**
 * One card as the official list will describe it — modelled on the fields
 * actually printed on the released sample art, and on the shape Bandai's
 * other card-list pages already publish (a card block per card, with a
 * labelled row per stat). The network half converts whatever the site
 * eventually serves into this; the normalizer below only ever sees this.
 */
export interface NarutoCard {
  /** 'N-001', 'C-001', 'S-001'. A set prefix is expected before release. */
  id: string
  name: string
  /** One of NARUTO_TYPES, as printed in the card's type box. */
  type: string
  /** Slash-delimited on the card: 'Wind/Jinchuriki/Hidden Leaf Village/Team 7'. */
  traits?: string[] | null
  /** The frame colour, once Bandai names it. Empty until then. */
  colors?: string[] | null
  rarity?: string | null
  /** Printed on every card with a stat line. */
  damage?: number | null
  power?: number | null
  /** Characters. */
  hp?: number | null
  /** Leaders only — the LIFE box. */
  life?: number | null
  /** Chakra cost, where the card prints one. */
  cost?: number | null
  effect?: string | null
  artist?: string | null
  /** Absolute URL on Bandai's CDN. */
  imageUrl?: string | null
  setCode?: string | null
  setName?: string | null
}

// ---------------------------------------------------------------------------
// Pure normalization
// ---------------------------------------------------------------------------

/**
 * 'N-001' -> 'N'. Today's spoiled numbers carry only a type letter, but
 * Bandai's other games all prefix a set ('OP01-001', 'GD01-001'), so this
 * takes whatever is before the last dash and falls back to the letter.
 */
export function narutoSetCode(cardId: string, explicit?: string | null): string {
  const given = explicit?.trim()
  if (given) return given.toUpperCase()
  const id = cardId.trim().toUpperCase()
  const dash = id.lastIndexOf('-')
  return dash === -1 ? id : id.slice(0, dash)
}

/** 'N-001' -> '001'. */
export function narutoNumber(cardId: string): string {
  const id = cardId.trim()
  const dash = id.lastIndexOf('-')
  return dash === -1 ? id : id.slice(dash + 1)
}

/** A Leader's Life box, a Character's HP box, or nothing. */
export function narutoLife(raw: NarutoCard): number | null {
  if (typeof raw.life === 'number') return raw.life
  return raw.type.trim().toLowerCase() === 'leader' ? NARUTO_DEFAULT_LIFE : null
}

export type NarutoSkipReason = 'no_id' | 'no_name' | 'no_image'

export function normalizeNarutoCard(raw: NarutoCard): OverlayCard | NarutoSkipReason {
  const id = (raw.id ?? '').trim()
  if (id === '') return 'no_id'
  const name = (raw.name ?? '').trim()
  if (name === '') return 'no_name'
  const image = (raw.imageUrl ?? '').trim()
  if (image === '') return 'no_image'

  const setCode = narutoSetCode(id, raw.setCode)
  const isLeader = raw.type.trim().toLowerCase() === 'leader'

  const extra = compactExtra({
    damage: raw.damage ?? undefined,
    power: raw.power ?? undefined,
    hp: raw.hp ?? undefined,
    life: narutoLife(raw) ?? undefined,
    artist: raw.artist?.trim() || undefined,
    // Chakra and Summon cards sit outside the 50-card deck and carry no
    // colour, so they can never be what a deck is built around.
    identityIgnored: ['chakra', 'summon'].includes(raw.type.trim().toLowerCase()) ? true : undefined,
  })

  return compact<OverlayCard>({
    id,
    name,
    setCode,
    setName: raw.setName?.trim() || setCode,
    number: narutoNumber(id),
    rarity: raw.rarity?.trim() || undefined,
    type: raw.type.trim() || 'Card',
    subtypes: (raw.traits ?? []).length > 0 ? [...(raw.traits ?? [])] : undefined,
    // A Leader's box is Life, never a cost.
    cost: isLeader ? null : (raw.cost ?? null),
    colors: (raw.colors ?? []).map((color) => color.trim().toLowerCase()).filter((color) => color !== ''),
    text: raw.effect?.trim() || undefined,
    artist: raw.artist?.trim() || undefined,
    imageSmall: image,
    imageLarge: image,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  })
}

export function normalizeNarutoSets(cards: readonly OverlayCard[]): CatalogSet[] {
  const counts = new Map<string, { name: string; count: number }>()
  for (const card of cards) {
    const entry = counts.get(card.setCode) ?? { name: card.setName, count: 0 }
    entry.count += 1
    counts.set(card.setCode, entry)
  }
  return [...counts.entries()]
    .map(([code, { name, count }]) => compact<CatalogSet>({ code, name, cardCount: count }))
    .sort((a, b) => a.code.localeCompare(b.code))
}

export function normalizeNaruto(
  rawCards: readonly NarutoCard[],
  fetchedAt = new Date().toISOString(),
): { file: GameCatalogFile; skipped: Record<NarutoSkipReason, number> } {
  const cards: OverlayCard[] = []
  const skipped: Record<NarutoSkipReason, number> = { no_id: 0, no_name: 0, no_image: 0 }

  for (const raw of rawCards) {
    const normalized = normalizeNarutoCard(raw)
    if (typeof normalized === 'string') skipped[normalized] += 1
    else cards.push(normalized)
  }

  return {
    file: {
      gameId: 'naruto',
      version: 1,
      fetchedAt,
      source: { ...NARUTO_SOURCE },
      sets: normalizeNarutoSets(cards),
      cards,
    },
    skipped,
  }
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/**
 * True once Bandai publishes the card list — the one thing standing between
 * this module and a real catalog (see the file header).
 *
 * Deliberately NOT called by `fetchNaruto`: a 200 here would not produce a
 * catalog on its own (the parser still has to be written), so making the
 * request would only slow down every `catalogs fetch all` in the Docker build
 * to learn something nobody acts on automatically. Run it by hand, or from a
 * scheduled check, when you want to know whether it is time.
 */
export async function narutoUpstreamReady(): Promise<boolean> {
  try {
    const response = await fetch(NARUTO_CARD_LIST_URL, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    })
    return response.ok
  } catch {
    return false
  }
}

export async function fetchNaruto(_options: SourceOptions = {}): Promise<GameCatalogFile> {
  // No request: there is nothing to fetch and nothing a response would change.
  // `normalizeNaruto` above is ready; what is missing is Bandai's card list
  // and the parser that will feed it.
  step('no upstream yet — see the module header')
  throw new SourcePendingError(
    'naruto',
    `Bandai has published no card list; check ${NARUTO_CARD_LIST_URL} (worldwide release Summer 2027), ` +
      'then write the card-list parser and feed it to normalizeNaruto()',
  )
}
