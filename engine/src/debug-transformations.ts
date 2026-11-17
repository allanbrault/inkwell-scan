/**
 * Client-side generation of every recognition transformation for the hash
 * debug page.
 *
 * The *plan* (which transformations exist, what they are called, which ones
 * the worker no longer uses) is pure and unit-tested; `generateTransformations`
 * executes it and needs a browser (OffscreenCanvas via cropImageData /
 * zoomImageData / rotateImageData).
 */
import {
  DEFAULT_HASH_SIZE,
  HashMode,
  cropImageData,
  generateDetectionHashes,
  hashImageData,
  rotateImageData,
  zoomImageData,
  type DetectionHashVariants,
} from './hashing'

export type TransformationKind = 'full' | 'crop' | 'zoom' | 'rotation'

export interface TransformationPlanStep {
  /** Hash-type name as stored in card_hashes_complete.json. */
  name: string
  kind: TransformationKind
  description: string
  /** True for transformations the worker no longer evaluates (left/right). */
  disabled?: boolean
}

export interface TransformationResult extends TransformationPlanStep {
  imageData: ImageData
  hash: string
  timeMs: number
}

/** Tier 5 sweep: 0/2/4% zoom crossed with -2/0/+2 degree rotation. */
export const ZOOM_LEVELS = [0, 2, 4] as const
export const ROTATION_ANGLES = [-2, 0, 2] as const

/** Hash-type name for a (zoom, angle) pair, matching the DB naming. */
export function zoomRotationName(zoomPercent: number, angle: number): string {
  if (zoomPercent === 0 && angle === 0) return 'hash'
  if (angle === 0) return `hash_zoom${zoomPercent}`
  if (zoomPercent === 0) return `hash_rotate${angle}`
  return `hash_zoom${zoomPercent}_rotate${angle}`
}

function zoomRotationDescription(zoomPercent: number, angle: number): string {
  const direction = angle > 0 ? 'clockwise' : 'counter-clockwise'
  if (zoomPercent > 0 && angle !== 0) {
    return `Remove ${zoomPercent}% padding, then rotate ${direction} ${Math.abs(angle)} degrees`
  }
  if (zoomPercent > 0) return `Remove ${zoomPercent}% padding from edges`
  return `Rotate ${direction} ${Math.abs(angle)} degrees`
}

/**
 * The full ordered transformation plan: base hash, the four directional crops
 * (left/right disabled), then the Tier 5 zoom x rotation sweep.
 */
export function transformationPlan(): TransformationPlanStep[] {
  const steps: TransformationPlanStep[] = [
    { name: 'hash', kind: 'full', description: 'Original image, no transformation' },
    { name: 'top_hash', kind: 'crop', description: '68% height from top (normal cards)' },
    {
      name: 'top_hash_flipped',
      kind: 'crop',
      description: '68% height from bottom, rotated 180 degrees',
    },
    {
      name: 'left_hash',
      kind: 'crop',
      description: '67% width from left (location cards)',
      disabled: true,
    },
    {
      name: 'left_hash_flipped',
      kind: 'crop',
      description: '67% width from right, rotated 180 degrees',
      disabled: true,
    },
  ]

  for (const zoom of ZOOM_LEVELS) {
    for (const angle of ROTATION_ANGLES) {
      if (zoom === 0 && angle === 0) continue // identical to the base hash
      steps.push({
        name: zoomRotationName(zoom, angle),
        kind: zoom > 0 ? 'zoom' : 'rotation',
        description: zoomRotationDescription(zoom, angle),
      })
    }
  }

  return steps
}

export interface GeneratedTransformations {
  transformations: TransformationResult[]
  variants: DetectionHashVariants
  totalMs: number
}

/**
 * Run the plan against a cleaned card image. The crop hashes come from
 * `generateDetectionHashes` (the exact values the worker would use); the
 * zoom/rotation sweep is hashed here.
 */
export function generateTransformations(imageData: ImageData): GeneratedTransformations {
  const startedAt = performance.now()
  const variants = generateDetectionHashes(imageData, HashMode.PHASH_ONLY)
  const transformations: TransformationResult[] = []

  const push = (
    step: TransformationPlanStep,
    build: () => ImageData,
    hash: string | undefined,
  ) => {
    if (!hash) return
    const stepStart = performance.now()
    const built = build()
    transformations.push({
      ...step,
      imageData: built,
      hash,
      timeMs: performance.now() - stepStart,
    })
  }

  const plan = transformationPlan()
  const stepFor = (name: string) => plan.find((s) => s.name === name)!

  push(stepFor('hash'), () => imageData, variants.full[0])
  push(stepFor('top_hash'), () => cropImageData(imageData, 1, 0.68, false, false), variants.top[0])
  push(
    stepFor('top_hash_flipped'),
    () => rotateImageData(cropImageData(imageData, 1, 0.68, false, true), 180),
    variants.top[1],
  )
  push(stepFor('left_hash'), () => cropImageData(imageData, 0.67, 1, false, false), variants.left[0])
  push(
    stepFor('left_hash_flipped'),
    () => rotateImageData(cropImageData(imageData, 0.67, 1, true, false), 180),
    variants.left[1],
  )

  for (const zoom of ZOOM_LEVELS) {
    for (const angle of ROTATION_ANGLES) {
      if (zoom === 0 && angle === 0) continue
      const stepStart = performance.now()
      let transformed = imageData
      if (zoom > 0) transformed = zoomImageData(transformed, zoom)
      if (angle !== 0) transformed = rotateImageData(transformed, angle)
      const hash = hashImageData(transformed, DEFAULT_HASH_SIZE, HashMode.PHASH_ONLY)
      transformations.push({
        ...stepFor(zoomRotationName(zoom, angle)),
        imageData: transformed,
        hash,
        timeMs: performance.now() - stepStart,
      })
    }
  }

  return { transformations, variants, totalMs: performance.now() - startedAt }
}
