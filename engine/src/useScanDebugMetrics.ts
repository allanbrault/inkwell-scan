/**
 * The debug panel's numbers, for both scanning surfaces (a camera scanner's
 * overlay and a room's recognition block): the per-profile pipeline tally, and
 * a 1 Hz poll that snapshots the detector's counters and measures detection
 * and recognition throughput from what actually completed.
 *
 * Everything here is gated on `enabled`, and `enabled` is what the surface
 * derives from "the panel is open" (or `?debug=true`): a closed panel
 * runs no effect, holds no interval and folds nothing, so an ordinary user
 * pays for none of it. Opening resets the run — counters that were not being
 * collected while the panel was closed cannot be resumed honestly, so a
 * reopen is a fresh "since HH:MM:SS", not a continuation.
 *
 * The recognizer's own `debugMode` is deliberately NOT part of this: flipping
 * it reinitialises the recognition worker and reloads the hash database. The
 * pipeline map and the stage durations this reads are maintained regardless.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createProfileTally,
  stageOutcomeKey,
  tallyPipelineEntry,
  type DetectorStats,
  type ProfileTally,
  type TalliedStages,
} from './debug-metrics'
import type { DetectionPipelineEntry } from './useCardRecognizer'

/** Detector counters are copied out of their ref this often while the panel is open. */
export const DETECTOR_STATS_POLL_MS = 1000
/**
 * Throughput is the delta over this many polls. One poll at 5 fps would read
 * 4-6 and jitter; four smooths it to a number that changes only when the
 * pipeline does, and a stall reads as `--` within four seconds.
 */
export const THROUGHPUT_WINDOW_POLLS = 4

export interface ScanDebugMetricsOptions {
  enabled: boolean
  /** The active scanner profile; a change resets the tally so two profiles never share a run. */
  profileId: string
  pipeline: Map<string, DetectionPipelineEntry>
  readDetectorStats: () => DetectorStats
  resetDetectorStats: () => void
}

export interface ScanDebugMetrics {
  tally: ProfileTally
  /** Detector replies per second, measured. */
  detectionFps: number
  /** Terminal pipeline outcomes per second, measured (recognized, cleaning failed, recognition failed). */
  recognitionFps: number
  /** null until the first poll (i.e. while disabled). */
  detectorStats: DetectorStats | null
  /** Count one registration (saved by a camera scanner, assigned in a room). A no-op while disabled. */
  recordRegistration: () => void
  /** Start a clean run under the current profile: tally, throughput window and detector counters. */
  reset: () => void
}

interface ThroughputSample {
  at: number
  framesReturned: number
  outcomes: number
}

/** Attempts that reached a terminal stage: a cleaning failure ends one, recognition completing ends the rest. */
function outcomesOf(tally: ProfileTally): number {
  return tally.cleaningFailures + tally.recognitionCompleted
}

function perSecond(samples: ThroughputSample[], pick: (s: ThroughputSample) => number): number {
  if (samples.length < 2) return 0
  const first = samples[0]
  const last = samples[samples.length - 1]
  const elapsed = last.at - first.at
  if (elapsed <= 0) return 0
  return ((pick(last) - pick(first)) * 1000) / elapsed
}

export function useScanDebugMetrics({
  enabled,
  profileId,
  pipeline,
  readDetectorStats,
  resetDetectorStats,
}: ScanDebugMetricsOptions): ScanDebugMetrics {
  // The ref is the source of truth (so folding is pure and never runs inside
  // a state updater); the state mirrors it for rendering.
  const tallyRef = useRef<ProfileTally>(createProfileTally(profileId))
  const [tally, setTally] = useState<ProfileTally>(tallyRef.current)
  const seenRef = useRef<Map<string, TalliedStages>>(new Map())
  const samplesRef = useRef<ThroughputSample[]>([])
  const [detectionFps, setDetectionFps] = useState(0)
  const [recognitionFps, setRecognitionFps] = useState(0)
  const [detectorStats, setDetectorStats] = useState<DetectorStats | null>(null)

  // The detector callbacks are stable in practice (useCallback with no deps),
  // but going through refs keeps reset/poll independent of their identity —
  // and the pipeline ref lets reset baseline what is already in flight.
  const readRef = useRef(readDetectorStats)
  readRef.current = readDetectorStats
  const resetDetectorRef = useRef(resetDetectorStats)
  resetDetectorRef.current = resetDetectorStats
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const pipelineRef = useRef(pipeline)
  pipelineRef.current = pipeline

  const resetTo = useCallback((nextProfileId: string) => {
    tallyRef.current = createProfileTally(nextProfileId)
    // Baseline everything already in the pipeline map: an entry that reached
    // a terminal stage before the reset must not be counted into the new run
    // just because the map still holds it. (A detection still in flight at
    // the reset will count when it completes — a few frames' worth at most;
    // cancelling in-flight recognition work is not something the recognizer
    // offers.)
    const seen = seenRef.current
    seen.clear()
    for (const [id, entry] of pipelineRef.current) {
      seen.set(id, {
        counted: true,
        cleaning: stageOutcomeKey(entry.stages.cleaning),
        recognition: stageOutcomeKey(entry.stages.recognition),
      })
    }
    samplesRef.current = []
    setTally(tallyRef.current)
    setDetectionFps(0)
    setRecognitionFps(0)
    resetDetectorRef.current()
    setDetectorStats(enabledRef.current ? readRef.current() : null)
  }, [])

  // Zero-argument on purpose: both surfaces wire it straight to a button's
  // onClick, and an optional profile parameter would receive the click event.
  const reset = useCallback(() => resetTo(tallyRef.current.profileId), [resetTo])

  const recordRegistration = useCallback(() => {
    // Nothing is being collected while the panel is closed, so a registration
    // then would be a count with no run to belong to (and a render for nothing).
    if (!enabledRef.current) return
    tallyRef.current = { ...tallyRef.current, registrations: tallyRef.current.registrations + 1 }
    setTally(tallyRef.current)
  }, [])

  // A profile switch is a new run, whichever surface switched it and however
  // (picker, stored id applied once the session resolves). Declared before the
  // fold so the same render never folds old-profile entries into the new run.
  useEffect(() => {
    if (tallyRef.current.profileId !== profileId) resetTo(profileId)
  }, [profileId, resetTo])

  // Opening the panel is a new run too (see the module comment).
  useEffect(() => {
    if (enabled) reset()
  }, [enabled, reset])

  useEffect(() => {
    if (!enabled) return
    const seen = seenRef.current
    const current = tallyRef.current
    let next = current
    for (const [id, entry] of pipeline) {
      if (entry.lastUpdatedAt < current.activatedAt) continue
      let stages = seen.get(id)
      if (!stages) {
        stages = {}
        seen.set(id, stages)
      }
      next = tallyPipelineEntry(next, entry.stages, stages)
    }
    // The pipeline map is capped upstream; drop what it no longer holds.
    if (seen.size > pipeline.size + 50) {
      for (const id of seen.keys()) if (!pipeline.has(id)) seen.delete(id)
    }
    if (next !== current) {
      tallyRef.current = next
      setTally(next)
    }
  }, [enabled, pipeline])

  // The poll: detector counters out of their ref, and throughput as deltas
  // over the last few polls. Measured from what completed, so a worker that
  // stopped answering, or a recognizer with nothing to do, reads `--` rather
  // than the cadence it was asked for or the last rate it ever hit.
  useEffect(() => {
    if (!enabled) {
      setDetectorStats(null)
      setDetectionFps(0)
      setRecognitionFps(0)
      return
    }
    const tick = () => {
      const stats = readRef.current()
      const samples = samplesRef.current
      samples.push({ at: performance.now(), framesReturned: stats.framesReturned, outcomes: outcomesOf(tallyRef.current) })
      if (samples.length > THROUGHPUT_WINDOW_POLLS + 1) samples.shift()
      setDetectorStats(stats)
      setDetectionFps(perSecond(samples, (s) => s.framesReturned))
      setRecognitionFps(perSecond(samples, (s) => s.outcomes))
    }
    tick()
    const interval = setInterval(tick, DETECTOR_STATS_POLL_MS)
    return () => clearInterval(interval)
  }, [enabled])

  return { tally, detectionFps, recognitionFps, detectorStats, recordRegistration, reset }
}
