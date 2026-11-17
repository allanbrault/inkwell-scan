/**
 * Recognition zones for a room's recognition panel.
 *
 * A zone is a user-drawn rectangle over the captured video that (a) restricts
 * recognition to the detections whose bbox center falls inside it and
 * (b) optionally auto-assigns every card recognized inside it to a player
 * slot (the streamer draws one zone per player's play area).
 *
 * Zones are stored in NORMALIZED coordinates (0..1 relative to the captured
 * frame) so they survive resolution changes between captures, and persisted
 * per room in localStorage.
 */
import type { BoundingBox } from './detection-types'

export type ZoneTarget = 1 | 2 | 'caster'

export interface RecognitionZone {
  id: string
  /** Normalized (0..1) rect relative to the captured video frame. */
  x: number
  y: number
  width: number
  height: number
  /** Slot this zone auto-assigns recognized cards to; null = filter-only. */
  target: ZoneTarget | null
  /** Locked zones are click-through on the stage: the body can't be dragged,
   *  so hovering inside the zone reaches the recognized-card tooltips. */
  locked?: boolean
}

/** Smallest committable zone edge, as a fraction of the frame. Drags below
 *  this are treated as accidental clicks and discarded. */
export const MIN_ZONE_SIZE = 0.02

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** Rect from two drag corners (any order), clamped to the frame. */
export function rectFromCorners(
  a: { x: number; y: number },
  b: { x: number; y: number },
): { x: number; y: number; width: number; height: number } {
  const x1 = clamp01(Math.min(a.x, b.x))
  const y1 = clamp01(Math.min(a.y, b.y))
  const x2 = clamp01(Math.max(a.x, b.x))
  const y2 = clamp01(Math.max(a.y, b.y))
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }
}

export function zoneContainsPoint(
  zone: Pick<RecognitionZone, 'x' | 'y' | 'width' | 'height'>,
  nx: number,
  ny: number,
): boolean {
  return nx >= zone.x && nx <= zone.x + zone.width && ny >= zone.y && ny <= zone.y + zone.height
}

/**
 * The most specific (smallest-area) zone containing the bbox center — so a
 * small zone carved out on top of a larger one wins, matching what the user
 * sees painted on top. Ties break toward the later-drawn zone for the same
 * reason. `bbox` is in video pixel coordinates; returns null when the frame
 * size is unknown (nothing can be mapped, so callers should treat every
 * detection as in-zone).
 */
export function findZoneForBbox(
  zones: RecognitionZone[],
  bbox: BoundingBox,
  frameWidth: number,
  frameHeight: number,
): RecognitionZone | null {
  if (!frameWidth || !frameHeight || zones.length === 0) return null
  const nx = (bbox.x + bbox.width / 2) / frameWidth
  const ny = (bbox.y + bbox.height / 2) / frameHeight
  let best: RecognitionZone | null = null
  let bestArea = Infinity
  for (const zone of zones) {
    if (!zoneContainsPoint(zone, nx, ny)) continue
    const area = zone.width * zone.height
    // On an exact-area tie the later zone wins (painted on top) — unless it
    // is untagged and the earlier one is tagged: an accidental duplicate must
    // not silently disable an existing zone's auto-assign.
    if (area < bestArea || (area === bestArea && (zone.target !== null || best?.target == null))) {
      best = zone
      bestArea = area
    }
  }
  return best
}

/** Translate a zone, keeping it fully inside the frame. */
export function moveZone(zone: RecognitionZone, dx: number, dy: number): RecognitionZone {
  const x = Math.min(Math.max(0, zone.x + dx), 1 - zone.width)
  const y = Math.min(Math.max(0, zone.y + dy), 1 - zone.height)
  return { ...zone, x, y }
}

/** Resize a zone from its top-left anchor, clamped to the frame and to the
 *  minimum size. */
export function resizeZone(zone: RecognitionZone, width: number, height: number): RecognitionZone {
  return {
    ...zone,
    width: Math.min(Math.max(MIN_ZONE_SIZE, width), 1 - zone.x),
    height: Math.min(Math.max(MIN_ZONE_SIZE, height), 1 - zone.y),
  }
}

export function createZoneId(): string {
  return `zone-${Math.random().toString(36).slice(2, 10)}`
}

/** An explicitly manual zone must never inherit whole-frame auto-assignment. */
export function zoneAssignmentTarget(
  zone: RecognitionZone | null,
  fallback: ZoneTarget | null,
): ZoneTarget | null {
  return zone ? zone.target : fallback
}

/** Separate play areas with a small center gutter; routing is opt-in. */
export function createPlayerZones(layout: 'side-by-side' | 'top-bottom'): RecognitionZone[] {
  return [0, 1].map((index) => ({
    id: createZoneId(),
    x: layout === 'side-by-side' ? 0.02 + index * 0.49 : 0.02,
    y: layout === 'top-bottom' ? 0.02 + index * 0.49 : 0.02,
    width: layout === 'side-by-side' ? 0.47 : 0.96,
    height: layout === 'top-bottom' ? 0.47 : 0.96,
    target: null,
    locked: false,
  }))
}

// ---------------------------------------------------------------------------
// Persistence (per room, localStorage)

export function zonesStorageKey(roomId: string): string {
  return `inkwell:room:${roomId}:recognition-zones`
}

function isValidTarget(value: unknown): value is ZoneTarget | null {
  return value === null || value === 1 || value === 2 || value === 'caster'
}

function isValidZone(value: unknown): value is RecognitionZone {
  if (typeof value !== 'object' || value === null) return false
  const zone = value as Record<string, unknown>
  return (
    typeof zone.id === 'string' &&
    typeof zone.x === 'number' &&
    typeof zone.y === 'number' &&
    typeof zone.width === 'number' &&
    typeof zone.height === 'number' &&
    zone.x >= 0 &&
    zone.y >= 0 &&
    zone.width > 0 &&
    zone.height > 0 &&
    zone.x + zone.width <= 1.0001 &&
    zone.y + zone.height <= 1.0001 &&
    isValidTarget(zone.target ?? null) &&
    (zone.locked === undefined || typeof zone.locked === 'boolean')
  )
}

export function loadZones(roomId: string): RecognitionZone[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(zonesStorageKey(roomId))
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidZone).map((zone) => ({
      ...zone,
      target: (zone.target ?? null) as ZoneTarget | null,
      locked: zone.locked ?? false,
    }))
  } catch {
    return []
  }
}

export function saveZones(roomId: string, zones: RecognitionZone[]): void {
  if (typeof window === 'undefined') return
  try {
    if (zones.length === 0) window.localStorage.removeItem(zonesStorageKey(roomId))
    else window.localStorage.setItem(zonesStorageKey(roomId), JSON.stringify(zones))
  } catch {
    // Storage full/blocked — zones simply won't persist.
  }
}
