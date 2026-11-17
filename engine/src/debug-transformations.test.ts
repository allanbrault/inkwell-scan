/**
 * Hash-debug transformation plan. The executing half needs
 * OffscreenCanvas, so only the plan + naming are covered here.
 */
import { describe, expect, test } from 'bun:test'
import {
  ROTATION_ANGLES,
  ZOOM_LEVELS,
  transformationPlan,
  zoomRotationName,
} from './debug-transformations'
import { validateImageDimensions } from './image-loader'

describe('zoomRotationName', () => {
  test('matches the hash-type names stored in card_hashes_complete.json', () => {
    expect(zoomRotationName(0, 0)).toBe('hash')
    expect(zoomRotationName(2, 0)).toBe('hash_zoom2')
    expect(zoomRotationName(0, -2)).toBe('hash_rotate-2')
    expect(zoomRotationName(4, 2)).toBe('hash_zoom4_rotate2')
  })
})

describe('transformationPlan', () => {
  const plan = transformationPlan()

  test('covers the base hash, four crops and the full zoom x rotation sweep', () => {
    // 5 base steps + (3 zooms * 3 angles) - 1 identity
    expect(plan).toHaveLength(5 + ZOOM_LEVELS.length * ROTATION_ANGLES.length - 1)
    expect(plan[0]).toMatchObject({ name: 'hash', kind: 'full' })
  })

  test('left/right crops are marked disabled, top/bottom are not', () => {
    const byName = new Map(plan.map((s) => [s.name, s]))
    expect(byName.get('left_hash')?.disabled).toBe(true)
    expect(byName.get('left_hash_flipped')?.disabled).toBe(true)
    expect(byName.get('top_hash')?.disabled).toBeUndefined()
    expect(byName.get('top_hash_flipped')?.disabled).toBeUndefined()
  })

  test('the identity zoom/rotation is not duplicated', () => {
    expect(plan.filter((s) => s.name === 'hash')).toHaveLength(1)
    expect(new Set(plan.map((s) => s.name)).size).toBe(plan.length)
  })

  test('zoom steps are kind "zoom", pure rotations are kind "rotation"', () => {
    const byName = new Map(plan.map((s) => [s.name, s]))
    expect(byName.get('hash_zoom2')?.kind).toBe('zoom')
    expect(byName.get('hash_zoom4_rotate-2')?.kind).toBe('zoom')
    expect(byName.get('hash_rotate2')?.kind).toBe('rotation')
  })
})

describe('validateImageDimensions', () => {
  test('accepts realistic card crops', () => {
    expect(validateImageDimensions({ width: 480, height: 670 })).toEqual({ valid: true })
  })

  test('rejects too small and too large images with a message', () => {
    expect(validateImageDimensions({ width: 99, height: 400 }).valid).toBe(false)
    expect(validateImageDimensions({ width: 400, height: 99 }).message).toContain('too small')
    expect(validateImageDimensions({ width: 5000, height: 400 }).message).toContain('too large')
  })
})
