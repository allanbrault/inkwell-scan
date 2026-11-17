/**
 * The overlay: each track's corners (or its box when the detector did not see
 * all four) and a label, on a canvas the size of the scanned frame that CSS
 * stretches over the video. A card back (the engine's `cardBack`) is drawn in
 * grey and labelled as one, never named.
 */
import type { ScanTrack } from '@inkwell/scan-core/scan-engine/engine'
import { cardCode, cardName, type CardNames } from './catalog'

const NAMED = '#22c55e'
const UNKNOWN = '#f59e0b'
const QUEUED = '#94a3b8'
const BACK = '#d4d4d8'

/** What a track's label says: the name with a short code (printed set and number, or a short id), the id alone, a card back, or that it is not named yet. */
export function trackLabel(track: Pick<ScanTrack, 'id' | 'cardId' | 'tried' | 'cardBack'>, names: CardNames): string {
  if (track.cardId) {
    const name = cardName(track.cardId, names)
    if (!name) return track.cardId
    const code = cardCode(track.cardId, names)
    return code ? `${name} (${code})` : name
  }
  if (track.cardBack) return 'card back'
  return track.tried ? `#${track.id} not recognized` : `#${track.id} ...`
}

function trackColor(track: Pick<ScanTrack, 'cardId' | 'tried' | 'cardBack'>): string {
  if (track.cardId) return NAMED
  if (track.cardBack) return BACK
  return track.tried ? UNKNOWN : QUEUED
}

/**
 * Label text size in frame pixels, from the frame's longer side: a portrait
 * frame (a phone video) gets labels as large, relative to the frame, as a
 * landscape one of the same resolution.
 */
export function labelFontSize(width: number, height: number): number {
  return Math.max(14, Math.round(Math.max(width, height) / 64))
}

export function drawTracks(canvas: HTMLCanvasElement, width: number, height: number, tracks: readonly ScanTrack[], names: CardNames): void {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  const context = canvas.getContext('2d')
  if (!context) return
  context.clearRect(0, 0, width, height)
  const line = Math.max(2, Math.round(Math.max(width, height) / 480))
  const font = labelFontSize(width, height)
  context.lineWidth = line
  context.lineJoin = 'round'
  context.font = `600 ${font}px system-ui, sans-serif`
  context.textBaseline = 'top'

  for (const track of tracks) {
    const color = trackColor(track)
    context.strokeStyle = color
    context.beginPath()
    if (track.quad) {
      const [first, ...rest] = track.quad
      context.moveTo(first.x, first.y)
      for (const corner of rest) context.lineTo(corner.x, corner.y)
      context.closePath()
    } else {
      context.rect(track.bbox.x, track.bbox.y, track.bbox.width, track.bbox.height)
    }
    context.stroke()

    // The label sits above the card's top edge, inside the frame.
    const label = trackLabel(track, names)
    const padding = Math.round(font * 0.3)
    const textWidth = context.measureText(label).width
    const boxHeight = font + padding * 2
    const top = track.quad ? Math.min(...track.quad.map((corner) => corner.y)) : track.bbox.y
    const left = track.quad ? Math.min(...track.quad.map((corner) => corner.x)) : track.bbox.x
    const x = Math.max(0, Math.min(left, width - textWidth - padding * 2))
    const y = Math.max(0, top - boxHeight - line)
    context.fillStyle = 'rgba(0, 0, 0, 0.72)'
    context.fillRect(x, y, textWidth + padding * 2, boxHeight)
    context.fillStyle = color
    context.fillText(label, x + padding, y + padding)
  }
}

export function clearOverlay(canvas: HTMLCanvasElement): void {
  canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
}
