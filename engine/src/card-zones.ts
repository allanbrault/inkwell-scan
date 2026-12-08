/**
 * Where on a card the printings of one picture differ, for "which printing is
 * it?" (print-choice.ts): the chooser shows the scanned card's zone above the
 * same zone of every candidate's catalog image, at the same scale.
 *
 * Every rect is a fraction of the UPRIGHT card (origin top-left, x right, y
 * down; x + w <= 1, y + h <= 1), so it applies alike to a rectified scan and
 * to a catalog image of any size. The native apps copy these numbers.
 *
 * - `setNumber`: the set symbol and the printed number. Pokémon moved them
 *   from the bottom right to the bottom left with Sun & Moon, so the game
 *   keys the rect by layout (`setNumberLayout`): the left half for sets
 *   released on or after `leftSince` (except `rightSets`, later sets printed in
 *   the old layout), the right half before, and the whole bottom band when the
 *   candidates mix both layouts or a release date is unknown. One chooser
 *   uses ONE rect for the scan and every candidate.
 * - `stamp`: where a reprint's stamp sits (a promo logo on the art, a 1st
 *   Edition mark under it). Every game: the lower art window and what is just
 *   under it.
 *
 * Measured on catalog images of each Pokémon layout (WotC, e-card, EX, DP,
 * HGSS, BW, XY Evolutions, Sun & Moon, Sword & Shield, Scarlet & Violet, the
 * McDonald's sets): printed numbers sit at y 0.93-0.975 (lower on DP / EX /
 * HGSS than on modern cards), modern ones at x 0.05-0.30, older ones at x
 * 0.77-0.99 with their set symbol; a McDonald's 2021 anniversary stamp spans
 * x 0.75-0.97, y 0.37-0.49, a Base Set 1st Edition stamp x 0.02-0.10, y
 * 0.53-0.58. Other games get the default: the bottom band for the number,
 * the art window for a stamp.
 */

/** A fraction of the upright card. */
export interface CardZoneRect {
  x: number
  y: number
  w: number
  h: number
}

/** Which of a game's set-number rects a chooser uses. */
export type SetNumberLayout = 'left' | 'right' | 'band'

export interface GameCardZones {
  setNumber: { band: CardZoneRect; left?: CardZoneRect; right?: CardZoneRect }
  stamp: CardZoneRect
  /** Set release date (YYYY-MM-DD) from which the number is printed bottom left (absent: always `band`). */
  leftSince?: string
  /** Set codes released since `leftSince` but printed in the old (right) layout. */
  rightSets?: readonly string[]
}

export const DEFAULT_CARD_ZONES: GameCardZones = {
  setNumber: { band: { x: 0, y: 0.88, w: 1, h: 0.12 } },
  stamp: { x: 0.06, y: 0.1, w: 0.88, h: 0.45 },
}

export const CARD_ZONES: Readonly<Record<string, GameCardZones>> = {
  pokemon: {
    setNumber: {
      band: { x: 0, y: 0.9, w: 1, h: 0.09 },
      left: { x: 0, y: 0.9, w: 0.5, h: 0.09 },
      right: { x: 0.5, y: 0.9, w: 0.5, h: 0.09 },
    },
    stamp: { x: 0, y: 0.3, w: 1, h: 0.32 },
    // The Sun & Moon layout started in Japan (Sun & Moon Promos, 2016-11-01; sm1 in English on
    // 2017-02-03). Evolutions (xy12, 2016-11-02) is the one later set in the XY layout, and
    // Celebrations' Classic Collection (2021) reprints old cards in their old layout.
    leftSince: '2016-11-01',
    rightSets: ['xy12', 'cel25cc'],
  },
}

export function cardZones(game: string): GameCardZones {
  return CARD_ZONES[game] ?? DEFAULT_CARD_ZONES
}

/** The layout of the candidates' sets: one of `left` / `right` when they all share it, else `band`. */
export function setNumberLayout(game: string, sets: ReadonlyArray<{ code: string; releaseDate: string | null | undefined }>): SetNumberLayout {
  const zones = cardZones(game)
  if (!zones.leftSince || !zones.setNumber.left || !zones.setNumber.right || sets.length === 0) return 'band'
  let layout: SetNumberLayout | null = null
  for (const set of sets) {
    if (!set.releaseDate) return 'band'
    const mine: SetNumberLayout = zones.rightSets?.includes(set.code) || set.releaseDate < zones.leftSince ? 'right' : 'left'
    if (layout !== null && layout !== mine) return 'band'
    layout = mine
  }
  return layout ?? 'band'
}

/** The set-number rect a chooser of these candidates' sets uses. */
export function setNumberZone(game: string, sets: ReadonlyArray<{ code: string; releaseDate: string | null | undefined }>): CardZoneRect {
  const zones = cardZones(game)
  const layout = setNumberLayout(game, sets)
  return (layout === 'band' ? undefined : zones.setNumber[layout]) ?? zones.setNumber.band
}
