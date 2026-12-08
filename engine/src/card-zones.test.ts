import { describe, expect, test } from 'bun:test'
import { CARD_ZONES, DEFAULT_CARD_ZONES, cardZones, setNumberLayout, setNumberZone, type CardZoneRect } from './card-zones'

const inside = (rect: CardZoneRect) =>
  rect.x >= 0 && rect.y >= 0 && rect.w > 0 && rect.h > 0 && rect.x + rect.w <= 1 + 1e-9 && rect.y + rect.h <= 1 + 1e-9

describe('card zones', () => {
  test('every rect lies on the card', () => {
    for (const zones of [DEFAULT_CARD_ZONES, ...Object.values(CARD_ZONES)]) {
      for (const rect of [zones.stamp, ...Object.values(zones.setNumber)]) expect(inside(rect!)).toBe(true)
    }
  })

  test('the Pokémon numbers: left half, right half, the whole bottom band (shared with the native apps)', () => {
    expect(CARD_ZONES.pokemon!.setNumber).toEqual({
      band: { x: 0, y: 0.9, w: 1, h: 0.09 },
      left: { x: 0, y: 0.9, w: 0.5, h: 0.09 },
      right: { x: 0.5, y: 0.9, w: 0.5, h: 0.09 },
    })
    expect(CARD_ZONES.pokemon!.stamp).toEqual({ x: 0, y: 0.3, w: 1, h: 0.32 })
  })

  test('the McDonald\'s 2021 Litten and its Sun & Moon original share the left-hand layout', () => {
    const sets = [{ code: 'sm1', releaseDate: '2017-02-03' }, { code: '2017sm', releaseDate: '2017-08-03' }, { code: '2021swsh', releaseDate: '2021-02-09' }]
    expect(setNumberLayout('pokemon', sets)).toBe('left')
    expect(setNumberZone('pokemon', sets)).toEqual(CARD_ZONES.pokemon!.setNumber.left!)
  })

  test('Japan\'s Sun & Moon sets (late 2016) are left-hand too, under the automatic language', () => {
    const japanese = [{ code: 'jp-sma', releaseDate: '2016-12-09' }, { code: 'jp-g23880', releaseDate: '2017-01-27' }, { code: 'jp-sm-p', releaseDate: '2016-11-01' }]
    expect(setNumberLayout('pokemon', japanese)).toBe('left')
    expect(setNumberLayout('pokemon', [{ code: 'jp-cp6', releaseDate: '2016-09-16' }])).toBe('right')
  })

  test('older sets and the Classic Collection are right-hand; a mix or an unknown date is the whole band', () => {
    const base = { code: 'base1', releaseDate: '1999-01-09' }
    const evolutions = { code: 'xy12', releaseDate: '2016-11-02' }
    const classic = { code: 'cel25cc', releaseDate: '2021-10-08' }
    expect(setNumberLayout('pokemon', [base, evolutions, classic])).toBe('right')
    expect(setNumberLayout('pokemon', [base, { code: 'sm1', releaseDate: '2017-02-03' }])).toBe('band')
    expect(setNumberLayout('pokemon', [base, { code: 'x', releaseDate: null }])).toBe('band')
    expect(setNumberLayout('pokemon', [])).toBe('band')
  })

  test('another game gets the default', () => {
    expect(cardZones('lorcana')).toBe(DEFAULT_CARD_ZONES)
    expect(setNumberLayout('mtg', [{ code: 'lea', releaseDate: '1993-08-05' }])).toBe('band')
    expect(setNumberZone('mtg', [])).toEqual(DEFAULT_CARD_ZONES.setNumber.band)
  })
})
