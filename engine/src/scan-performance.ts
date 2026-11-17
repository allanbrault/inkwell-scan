/**
 * Scan performance modes — how hard the scanner is allowed to work.
 *
 * The pipeline has two independent engines, and both ran flat out: the
 * detector fed the GPU a frame every 200ms and re-sampled the motion canvas on
 * every animation frame, and the recognizer dispatched a crop to its worker the
 * instant the previous one came back. On a phone that is a sustained GPU +
 * OpenCV + hashing load with no idle gap at all, which is why an iPhone 13 Pro
 * gets hot within a few minutes of scanning.
 *
 * A mode is a set of pacing knobs, not a quality setting: the model, the
 * confidence filter and every recognition threshold are identical in all three.
 * Slower modes only mean fewer inferences per second, so a card is matched a
 * beat later — nothing is matched worse.
 *
 * `fast` is exactly what every install ran before this existed, and is the
 * default, so an untouched install is unchanged.
 *
 * This module is pure data: no browser globals, no side effects (persistence
 * lives in scan-settings.ts), so a worker could import it if one ever needs to.
 */

export type ScanPerformanceMode = 'slow' | 'medium' | 'fast'

/**
 * The two detector knobs that were module constants in useDetector. Split out
 * so the hook's signature can take them from a preset without the hook having
 * to know what a "mode" is.
 */
export interface ScanPacing {
  /**
   * Forced inference when the frame is still. Motion gating already skips a
   * static scene, but a detection has to be refreshed eventually or a card
   * placed with no visible motion is never seen.
   */
  idleRefreshMs: number
  /**
   * The slowest cadence the adaptive backoff may settle on when inference is
   * running long. Must be >= the mode's own interval or the clamp is a no-op.
   */
  maxDetectionIntervalMs: number
}

export interface ScanPerformancePreset extends ScanPacing {
  id: ScanPerformanceMode
  label: string
  /** One line, shown under the control. */
  description: string
  /** Frames per second handed to the detection worker (the GPU lever). */
  detectionFps: number
  /**
   * Minimum gap between two recognition dispatches, applied at dispatch rather
   * than only after a success (RECOGNITION_SUCCESS_COOLDOWN_MS). 0 keeps the
   * historical back-to-back behaviour.
   */
  recognitionIntervalMs: number
}

export const SCAN_PERFORMANCE_PRESETS: Record<ScanPerformanceMode, ScanPerformancePreset> = {
  slow: {
    id: 'slow',
    label: 'Slow',
    description: 'Coolest and longest battery life. Hold a card still a moment longer.',
    detectionFps: 1.5,
    idleRefreshMs: 2500,
    maxDetectionIntervalMs: 3000,
    recognitionIntervalMs: 500,
  },
  medium: {
    id: 'medium',
    label: 'Medium',
    description: 'About half the work of Fast. Noticeably cooler on a phone.',
    detectionFps: 3,
    idleRefreshMs: 1500,
    maxDetectionIntervalMs: 2000,
    recognitionIntervalMs: 200,
  },
  fast: {
    id: 'fast',
    label: 'Fast',
    description: 'Full speed. Most responsive, and what makes a phone run hot.',
    detectionFps: 5,
    idleRefreshMs: 1000,
    maxDetectionIntervalMs: 1200,
    recognitionIntervalMs: 0,
  },
}

export const DEFAULT_SCAN_PERFORMANCE_MODE: ScanPerformanceMode = 'fast'

/** Slowest first — the order the picker renders. */
export const SCAN_PERFORMANCE_MODES: readonly ScanPerformanceMode[] = ['slow', 'medium', 'fast']

/**
 * The default preset, and what useDetector/useCardRecognizer fall back to when
 * a caller passes nothing — i.e. the pre-existing behaviour.
 */
export const DEFAULT_SCAN_PERFORMANCE = SCAN_PERFORMANCE_PRESETS[DEFAULT_SCAN_PERFORMANCE_MODE]

/** Whatever a stored value or a page script asks for, narrowed to a real mode. */
export function resolveScanPerformance(mode: string | null | undefined): ScanPerformancePreset {
  if (mode === 'slow' || mode === 'medium' || mode === 'fast') {
    return SCAN_PERFORMANCE_PRESETS[mode]
  }
  return DEFAULT_SCAN_PERFORMANCE
}

/** The detector's `DETECTION_PROCESS_INTERVAL` for a preset. */
export function detectionIntervalMs(preset: ScanPacing & { detectionFps: number }): number {
  return 1000 / preset.detectionFps
}
