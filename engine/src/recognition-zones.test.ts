import { afterAll, afterEach, describe, expect, test } from 'bun:test'

// --- window/localStorage stub (bun test has no DOM; same pattern as
// scanned-cards-storage.test.ts) ---
const store = new Map<string, string>()
const localStorageStub = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
}
// @ts-expect-error minimal stub
globalThis.window = { localStorage: localStorageStub }

import {
  MIN_ZONE_SIZE,
  clamp01,
  createZoneId,
  createPlayerZones,
  zoneAssignmentTarget,
  findZoneForBbox,
  loadZones,
  moveZone,
  rectFromCorners,
  resizeZone,
  saveZones,
  zoneContainsPoint,
  zonesStorageKey,
  type RecognitionZone,
} from './recognition-zones'

function zone(partial: Partial<RecognitionZone> = {}): RecognitionZone {
  return {
    id: 'z1',
    x: 0.1,
    y: 0.1,
    width: 0.3,
    height: 0.3,
    target: null,
    locked: false,
    ...partial,
  }
}

describe('clamp01', () => {
  test('clamps below 0 and above 1', () => {
    expect(clamp01(-0.5)).toBe(0)
    expect(clamp01(1.5)).toBe(1)
    expect(clamp01(0.42)).toBe(0.42)
  })
})

describe('rectFromCorners', () => {
  test('normalizes corner order', () => {
    const rect = rectFromCorners({ x: 0.8, y: 0.7 }, { x: 0.2, y: 0.1 })
    expect(rect).toEqual({
      x: 0.2,
      y: 0.1,
      width: 0.6000000000000001,
      height: 0.6,
    })
  })

  test('clamps corners outside the frame', () => {
    const rect = rectFromCorners({ x: -0.2, y: 0.5 }, { x: 1.4, y: 0.9 })
    expect(rect.x).toBe(0)
    expect(rect.x + rect.width).toBe(1)
  })
})

describe('zoneContainsPoint', () => {
  test('inside and on edges', () => {
    const z = zone()
    expect(zoneContainsPoint(z, 0.2, 0.2)).toBe(true)
    expect(zoneContainsPoint(z, 0.1, 0.1)).toBe(true)
    expect(zoneContainsPoint(z, 0.4, 0.4)).toBe(true)
  })

  test('outside', () => {
    const z = zone()
    expect(zoneContainsPoint(z, 0.05, 0.2)).toBe(false)
    expect(zoneContainsPoint(z, 0.2, 0.45)).toBe(false)
  })
})

describe('findZoneForBbox', () => {
  const FRAME_W = 1920
  const FRAME_H = 1080

  test('matches the zone containing the bbox center', () => {
    const left = zone({
      id: 'left',
      x: 0,
      y: 0,
      width: 0.5,
      height: 1,
      target: 1,
    })
    const right = zone({
      id: 'right',
      x: 0.5,
      y: 0,
      width: 0.5,
      height: 1,
      target: 2,
    })
    // Center at (0.25, 0.5) → left zone
    const bbox = {
      x: 0.2 * FRAME_W,
      y: 0.4 * FRAME_H,
      width: 0.1 * FRAME_W,
      height: 0.2 * FRAME_H,
    }
    expect(findZoneForBbox([left, right], bbox, FRAME_W, FRAME_H)?.id).toBe('left')
  })

  test('bbox spilling over a zone edge still matches by center', () => {
    const z = zone({ id: 'z', x: 0, y: 0, width: 0.3, height: 0.3 })
    // Center at (0.25, 0.25) inside, but the bbox extends to 0.45
    const bbox = {
      x: 0.05 * FRAME_W,
      y: 0.05 * FRAME_H,
      width: 0.4 * FRAME_W,
      height: 0.4 * FRAME_H,
    }
    expect(findZoneForBbox([z], bbox, FRAME_W, FRAME_H)?.id).toBe('z')
  })

  test('no zone contains the center', () => {
    const z = zone({ x: 0.6, y: 0.6, width: 0.3, height: 0.3 })
    const bbox = { x: 0, y: 0, width: 100, height: 100 }
    expect(findZoneForBbox([z], bbox, FRAME_W, FRAME_H)).toBeNull()
  })

  test('smallest containing zone wins on overlap (zone carved out on top)', () => {
    const big = zone({ id: 'big', x: 0, y: 0, width: 1, height: 1, target: 1 })
    const small = zone({
      id: 'small',
      x: 0,
      y: 0,
      width: 0.3,
      height: 0.3,
      target: 2,
    })
    const bbox = { x: 100, y: 100, width: 50, height: 50 }
    expect(findZoneForBbox([big, small], bbox, FRAME_W, FRAME_H)?.id).toBe('small')
    // outside the small zone the big one still matches
    const outer = { x: 0.6 * FRAME_W, y: 0.6 * FRAME_H, width: 50, height: 50 }
    expect(findZoneForBbox([big, small], outer, FRAME_W, FRAME_H)?.id).toBe('big')
  })

  test('later zone wins an exact-area tie (painted on top)', () => {
    const a = zone({ id: 'a', x: 0, y: 0, width: 1, height: 1 })
    const b = zone({ id: 'b', x: 0, y: 0, width: 1, height: 1 })
    const bbox = { x: 100, y: 100, width: 50, height: 50 }
    expect(findZoneForBbox([a, b], bbox, FRAME_W, FRAME_H)?.id).toBe('b')
  })

  test('an untagged exact duplicate does not steal a tagged zone on a tie', () => {
    const tagged = zone({
      id: 'tagged',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      target: 1,
    })
    const dupe = zone({
      id: 'dupe',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      target: null,
    })
    const bbox = { x: 100, y: 100, width: 50, height: 50 }
    expect(findZoneForBbox([tagged, dupe], bbox, FRAME_W, FRAME_H)?.id).toBe('tagged')
    // ...but a tagged later duplicate still wins (painted on top)
    expect(findZoneForBbox([dupe, tagged], bbox, FRAME_W, FRAME_H)?.id).toBe('tagged')
  })

  test('unknown frame size → null', () => {
    const z = zone({ x: 0, y: 0, width: 1, height: 1 })
    expect(findZoneForBbox([z], { x: 0, y: 0, width: 10, height: 10 }, 0, 0)).toBeNull()
  })
})

describe('moveZone', () => {
  test('translates freely inside the frame', () => {
    const moved = moveZone(zone(), 0.2, 0.1)
    expect(moved.x).toBeCloseTo(0.3)
    expect(moved.y).toBeCloseTo(0.2)
  })

  test('clamps so the zone stays fully in frame', () => {
    const moved = moveZone(zone(), 5, -5)
    expect(moved.x).toBeCloseTo(0.7) // 1 - width
    expect(moved.y).toBe(0)
  })
})

describe('resizeZone', () => {
  test('applies the minimum size', () => {
    const resized = resizeZone(zone(), 0.001, 0.001)
    expect(resized.width).toBe(MIN_ZONE_SIZE)
    expect(resized.height).toBe(MIN_ZONE_SIZE)
  })

  test('clamps to the frame edge from the anchor', () => {
    const resized = resizeZone(zone({ x: 0.8, y: 0.8 }), 0.9, 0.9)
    expect(resized.width).toBeCloseTo(0.2)
    expect(resized.height).toBeCloseTo(0.2)
  })
})

describe('persistence', () => {
  const ROOM = 'test-room'

  afterEach(() => {
    window.localStorage.removeItem(zonesStorageKey(ROOM))
  })

  test('round-trips zones', () => {
    const zones = [zone({ target: 1 }), zone({ id: 'z2', x: 0.5, target: 'caster' })]
    saveZones(ROOM, zones)
    expect(loadZones(ROOM)).toEqual(zones)
  })

  test('empty list clears the key', () => {
    saveZones(ROOM, [zone()])
    saveZones(ROOM, [])
    expect(window.localStorage.getItem(zonesStorageKey(ROOM))).toBeNull()
    expect(loadZones(ROOM)).toEqual([])
  })

  test('drops malformed entries and survives garbage payloads', () => {
    window.localStorage.setItem(
      zonesStorageKey(ROOM),
      JSON.stringify([
        zone({ id: 'good', target: 2 }),
        { id: 'bad-target', x: 0, y: 0, width: 0.5, height: 0.5, target: 'p9' },
        {
          id: 'out-of-frame',
          x: 0.9,
          y: 0,
          width: 0.5,
          height: 0.5,
          target: null,
        },
        { id: 'zero-size', x: 0, y: 0, width: 0, height: 0.5, target: null },
        'not-an-object',
      ]),
    )
    expect(loadZones(ROOM).map((z) => z.id)).toEqual(['good'])

    window.localStorage.setItem(zonesStorageKey(ROOM), '{not json')
    expect(loadZones(ROOM)).toEqual([])
  })

  test('missing target field defaults to null', () => {
    window.localStorage.setItem(
      zonesStorageKey(ROOM),
      JSON.stringify([{ id: 'legacy', x: 0.1, y: 0.1, width: 0.2, height: 0.2 }]),
    )
    expect(loadZones(ROOM)[0]?.target).toBeNull()
  })

  test('locked round-trips, defaults to false, and rejects non-booleans', () => {
    saveZones(ROOM, [zone({ locked: true })])
    expect(loadZones(ROOM)[0]?.locked).toBe(true)

    window.localStorage.setItem(
      zonesStorageKey(ROOM),
      JSON.stringify([
        { id: 'legacy', x: 0.1, y: 0.1, width: 0.2, height: 0.2, target: null },
        {
          id: 'bad-lock',
          x: 0.1,
          y: 0.1,
          width: 0.2,
          height: 0.2,
          target: null,
          locked: 'yes',
        },
      ]),
    )
    const loaded = loadZones(ROOM)
    expect(loaded.map((z) => z.id)).toEqual(['legacy'])
    expect(loaded[0]?.locked).toBe(false)
  })
})

describe('createZoneId', () => {
  test('produces distinct ids', () => {
    expect(createZoneId()).not.toBe(createZoneId())
  })
})

describe('zone assignment', () => {
  test('manual zones never inherit a global automatic destination', () => {
    expect(zoneAssignmentTarget(zone({ target: null }), 1)).toBeNull()
    expect(zoneAssignmentTarget(zone({ target: 2 }), 1)).toBe(2)
    expect(zoneAssignmentTarget(null, 'caster')).toBe('caster')
    expect(zoneAssignmentTarget(null, null)).toBeNull()
  })

  test('an overlapping manual area shields its cards from automatic routing', () => {
    const areas = [zone({ width: 0.8, height: 0.8, target: 1 }), zone({ width: 0.2, height: 0.2 })]
    const match = findZoneForBbox(areas, { x: 120, y: 120, width: 40, height: 40 }, 1000, 1000)
    expect(zoneAssignmentTarget(match, 2)).toBeNull()
  })
})

describe('player zone layouts', () => {
  for (const layout of ['side-by-side', 'top-bottom'] as const) {
    test(`${layout} stays in-frame, separates players and starts manual`, () => {
      const areas = createPlayerZones(layout)
      expect(areas).toHaveLength(2)
      expect(new Set(areas.map((area) => area.id)).size).toBe(2)
      for (const area of areas) {
        expect(area.target).toBeNull()
        expect(area.x).toBeGreaterThanOrEqual(0)
        expect(area.y).toBeGreaterThanOrEqual(0)
        expect(area.x + area.width).toBeLessThanOrEqual(1)
        expect(area.y + area.height).toBeLessThanOrEqual(1)
      }
      const [first, second] = areas
      expect(
        layout === 'side-by-side'
          ? first.x + first.width < second.x
          : first.y + first.height < second.y,
      ).toBe(true)
      saveZones('layout-test', areas)
      expect(loadZones('layout-test')).toEqual(areas)
      saveZones('layout-test', [])
    })
  }
})

// The shims are global and bun runs every test file in one process: leave
// them in place and a later file sees a browser that is not there (OpenCV.js
// then reaches for `document` at import).
afterAll(() => {
  delete (globalThis as Record<string, unknown>).window
})
