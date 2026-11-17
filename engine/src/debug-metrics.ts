/**
 * Pure helpers behind the scan debug panels — a camera scanner's overlay
 * (`?debug=true` or a debug toggle) and a room's recognition debug block:
 * rolling FPS from recognition
 * timestamps, hash similarity, the per-profile tally, the detector's
 * worker-lifetime counters, the colour bands used for near-match candidates
 * and pipeline stages, and the row builder both surfaces render.
 */
import type { DetectionPipelineStageStatus } from './useCardRecognizer'

/** Recognition FPS averages the last N inter-recognition intervals. */
export const RECOGNITION_FPS_WINDOW = 10

/**
 * Rolling FPS from a list of recognition timestamps (ms, ascending).
 * Returns 0 until there are at least two samples or when they are degenerate.
 */
export function rollingFps(
  timestamps: number[],
  window: number = RECOGNITION_FPS_WINDOW,
): number {
  const recent = timestamps.slice(-(window + 1))
  if (recent.length < 2) return 0

  let total = 0
  let intervals = 0
  for (let i = 1; i < recent.length; i++) {
    const delta = recent[i] - recent[i - 1]
    if (delta <= 0) continue
    total += delta
    intervals++
  }
  if (intervals === 0) return 0

  const averageMs = total / intervals
  return averageMs > 0 ? 1000 / averageMs : 0
}

/**
 * The debug panel's similarity reading: hashes are 512 bits across the dual
 * comparison, so `(1 - distance / 512) * 100`, clamped to 0..100.
 */
export const HASH_SIMILARITY_BITS = 512

export function hashSimilarityPercent(
  distance: number,
  bits: number = HASH_SIMILARITY_BITS,
): number {
  if (!Number.isFinite(distance) || distance < 0) return 0
  const value = (1 - distance / bits) * 100
  return Math.min(100, Math.max(0, value))
}

/** Near-match candidate colour bands: >=85 green, >=75 yellow, else orange. */
export function nearMatchTone(similarity: number): 'good' | 'warn' | 'poor' {
  if (similarity >= 85) return 'good'
  if (similarity >= 75) return 'warn'
  return 'poor'
}

export const NEAR_MATCH_TONE_CLASS: Record<ReturnType<typeof nearMatchTone>, string> = {
  good: 'text-emerald-400',
  warn: 'text-amber-400',
  poor: 'text-orange-400',
}

export const STAGE_STATUS_CLASS: Record<DetectionPipelineStageStatus, string> = {
  pending: 'bg-gray-700 text-gray-300',
  processing: 'bg-sky-500/20 text-sky-300',
  success: 'bg-emerald-500/20 text-emerald-300',
  failed: 'bg-red-500/20 text-red-300',
}

/** `123 ms` / `1.24 s` / `--` for the timing chips. */
export function formatDuration(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return '--'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

/**
 * Per-profile tally for the debug panel: what
 * the active scanner profile has done since it was activated. The screen
 * resets it on a profile switch, so someone scanning one stack under two
 * profiles reads two clean blocks.
 */
export interface ProfileTally {
  profileId: string
  activatedAt: number
  /**
   * Distinct detections that entered the pipeline. The denominator every
   * other count is read against: a model that "never fails" because it never
   * detects anything reads as 0 seen, not as 0% failures.
   */
  detectionsSeen: number
  /** Saved to the scan session by a camera scanner; assigned to a slot in a room. */
  registrations: number
  cleaningCompleted: number
  cleaningFailures: number
  cleaningMsTotal: number
  recognitionCompleted: number
  recognitionFailures: number
  recognitionMsTotal: number
}

export function createProfileTally(profileId: string, activatedAt: number = Date.now()): ProfileTally {
  return {
    profileId,
    activatedAt,
    detectionsSeen: 0,
    registrations: 0,
    cleaningCompleted: 0,
    cleaningFailures: 0,
    cleaningMsTotal: 0,
    recognitionCompleted: 0,
    recognitionFailures: 0,
    recognitionMsTotal: 0,
  }
}

/**
 * A stage the tally can count: terminal status, its duration, and the
 * recognizer's attempt counter for that stage (bumped on every `processing`
 * transition, so a retry of the same detection is a new attempt).
 */
export interface TallyStage {
  status: DetectionPipelineStageStatus
  durationMs?: number
  attempts?: number
}

/**
 * Which terminal outcomes of an entry have already been counted, keyed per
 * stage as `status@attempts`. Keying on the attempt is what makes retries
 * count: the room revalidates a stationary detection under the same id, and
 * three failures then a success must read 3/4, not 1/2.
 */
export interface TalliedStages {
  /** The entry itself has been counted in `detectionsSeen`. */
  counted?: true
  cleaning?: string
  recognition?: string
}

/** The dedupe key for one terminal outcome of one attempt. */
export function stageOutcomeKey(stage: TallyStage): string {
  return `${stage.status}@${stage.attempts ?? 0}`
}

/**
 * Fold one pipeline entry into the tally, counting the entry once in
 * `detectionsSeen` and each stage's terminal outcome at most once per
 * attempt. Returns the same tally object when there is nothing new, so
 * callers can skip a state update. `seen` is mutated.
 */
export function tallyPipelineEntry(
  tally: ProfileTally,
  stages: { cleaning: TallyStage; recognition: TallyStage },
  seen: TalliedStages,
): ProfileTally {
  let next = tally
  if (!seen.counted) {
    seen.counted = true
    next = { ...tally, detectionsSeen: tally.detectionsSeen + 1 }
  }
  const fold = (key: 'cleaning' | 'recognition') => {
    const stage = stages[key]
    if (stage.status !== 'success' && stage.status !== 'failed') return
    const outcome = stageOutcomeKey(stage)
    if (seen[key] === outcome) return
    seen[key] = outcome
    if (next === tally) next = { ...tally }
    const ms =
      typeof stage.durationMs === 'number' && Number.isFinite(stage.durationMs) ? stage.durationMs : 0
    if (key === 'cleaning') {
      next.cleaningCompleted++
      next.cleaningMsTotal += ms
      if (stage.status === 'failed') next.cleaningFailures++
    } else {
      next.recognitionCompleted++
      next.recognitionMsTotal += ms
      if (stage.status === 'failed') next.recognitionFailures++
    }
  }
  fold('cleaning')
  fold('recognition')
  return next
}

/** Mean of a stage's durations, or 0 before the first completion. */
export function tallyMeanMs(total: number, count: number): number {
  return count > 0 ? total / count : 0
}

/** The same mean for display: `--` before the first completion, never a fake `0 ms`. */
function formatMean(total: number, count: number): string {
  return formatDuration(count > 0 ? total / count : null)
}

/** Detection ids are long; the panel shows the last six characters. */
export function shortDetectionId(id: string | undefined | null): string {
  if (!id) return '--'
  return id.length <= 6 ? id : id.slice(-6)
}

/** Hashes are truncated to 64 chars in the modal, with an ellipsis marker. */
export function truncateHash(hash: string | undefined | null, max = 64): string {
  if (!hash) return '--'
  return hash.length <= max ? hash : `${hash.slice(0, max)}...`
}

/**
 * What the detector worker has done since it was created (or since the panel
 * last reset it). Kept by useDetector in a ref and copied out on demand: the
 * numbers are cheap enough to count on every reply, but publishing them as
 * React state would re-render the consumer at inference cadence for a panel
 * that is closed almost all of the time.
 */
export interface DetectorStats {
  /**
   * `performance.now()` at creation. A reply or a watchdog for a frame sent
   * before this is not counted: a reset mid-inference would otherwise read
   * "1 / 0" and carry the old frame's latency into the new run.
   */
  since: number
  /** `process_frame` messages posted to the worker. */
  framesSent: number
  /** `detections` replies received. `framesSent - framesReturned` is in flight, timed out, or errored. */
  framesReturned: number
  /** Replies that carried no detection at all. */
  emptyFrames: number
  /** Detections summed over every reply. */
  detectionsTotal: number
  /** Post-to-reply round trip, summed and last. Includes the transfer, not just inference. */
  inferenceMsTotal: number
  lastInferenceMs: number
  /** Replies slower than the cadence the caller asked for (`slowThresholdMs`). */
  slowFrames: number
  slowThresholdMs: number
  /** Times the hook's watchdog gave up waiting for a reply. */
  timeouts: number
  errors: number
  lastError: string | null
  /** From the worker's error telemetry; the worker only reports these on an error. */
  consecutiveErrors: number
  memoryMB: number | null
  tensors: number | null
}

export function createDetectorStats(slowThresholdMs: number, since: number): DetectorStats {
  return {
    since,
    framesSent: 0,
    framesReturned: 0,
    emptyFrames: 0,
    detectionsTotal: 0,
    inferenceMsTotal: 0,
    lastInferenceMs: 0,
    slowFrames: 0,
    slowThresholdMs,
    timeouts: 0,
    errors: 0,
    lastError: null,
    consecutiveErrors: 0,
    memoryMB: null,
    tensors: null,
  }
}

export type MetricTone = 'default' | 'good' | 'warn' | 'bad' | 'muted'

export interface MetricRow {
  label: string
  value: string
  tone?: MetricTone
}

export interface MetricSection {
  title: string
  /** Right-aligned aside, e.g. "since 14:02:11". */
  note?: string
  rows: MetricRow[]
}

/**
 * Below this many completions a rate is shown but not coloured: one failure
 * in three is 33%, and colouring it red would read as a verdict on the model
 * when it is noise.
 */
export const RATE_MIN_SAMPLE = 10

/** `2 / 40 · 5.0%`, or `0 / 0` before anything completed — never a bare percentage. */
export function formatRate(part: number, total: number): string {
  if (total <= 0) return `${part} / 0`
  return `${part} / ${total} · ${((part / total) * 100).toFixed(1)}%`
}

/**
 * Colour band for a failure rate: green under `warn`, amber under `bad`, red
 * at or above it — and muted until the sample is big enough to mean anything.
 */
export function rateTone(
  part: number,
  total: number,
  bands: { warn: number; bad: number } = { warn: 0.1, bad: 0.3 },
): MetricTone {
  if (total < RATE_MIN_SAMPLE) return 'muted'
  const rate = part / total
  if (rate >= bands.bad) return 'bad'
  if (rate >= bands.warn) return 'warn'
  return 'good'
}

/** `--` until there is a reading, one decimal after. */
export function formatFps(value: number): string {
  return value > 0 ? value.toFixed(1) : '--'
}

/** Everything the debug panel reads, gathered by the surface that owns the hooks. */
export interface ScanMetricsInput {
  profileId: string
  backend: string | null
  detectorReady: boolean
  cameraFps: number
  /** Measured: detector replies per second over the last few polls. */
  detectionFps: number
  /** The cadence the detector is scheduling at (useDetector's adaptive interval), not what came back. */
  detectionCadence: number
  /** Measured: terminal pipeline outcomes per second (recognized, cleaning failed, recognition failed). */
  recognitionFps: number
  /** Detections in the current frame. */
  liveDetections: number
  /** null until the first poll; the section is omitted then. */
  detector: DetectorStats | null
  tally: ProfileTally
  /** What a registration is on this surface: "Registered" on a camera scanner, "Assigned" in a room. */
  registrationLabel?: string
}

/**
 * The one metric block both scanning surfaces show, as rows: a camera scanner
 * and a room render it with their own chrome, but the numbers, their order
 * and their colouring come from here so the two never drift apart and a
 * reading means the same thing on a phone over one card and on a captured
 * play area.
 */
export function scanMetricSections(input: ScanMetricsInput): MetricSection[] {
  const { tally, detector } = input
  const sections: MetricSection[] = [
    {
      title: 'Live',
      rows: [
        { label: 'Camera FPS', value: formatFps(input.cameraFps) },
        { label: 'Detection FPS', value: formatFps(input.detectionFps) },
        // Cadence is what the hook asks for; FPS above is what came back. A
        // stalled worker shows as cadence 5.0 / FPS -- , which is the point.
        { label: 'Cadence', value: formatFps(input.detectionCadence) },
        { label: 'Recognition FPS', value: formatFps(input.recognitionFps) },
        {
          label: 'Backend',
          // The worker reports its backend once the model is up; before that it
          // is idle or loading, and the surface's own status line says which.
          value: input.backend ?? (input.detectorReady ? '--' : 'not loaded'),
          tone: input.backend === 'wasm' ? 'warn' : 'default',
        },
        { label: 'Profile', value: input.profileId },
        { label: 'In frame', value: String(input.liveDetections) },
      ],
    },
  ]

  if (detector) {
    const rows: MetricRow[] = [
      { label: 'Frames', value: `${detector.framesReturned} / ${detector.framesSent}` },
      { label: 'Round trip', value: formatMean(detector.inferenceMsTotal, detector.framesReturned) },
      { label: 'Last', value: formatDuration(detector.framesReturned > 0 ? detector.lastInferenceMs : null) },
      {
        label: `Slow (>${Math.round(detector.slowThresholdMs)} ms)`,
        value: formatRate(detector.slowFrames, detector.framesReturned),
        tone: rateTone(detector.slowFrames, detector.framesReturned, { warn: 0.2, bad: 0.5 }),
      },
      { label: 'Empty', value: formatRate(detector.emptyFrames, detector.framesReturned) },
      { label: 'Timeouts', value: String(detector.timeouts), tone: detector.timeouts > 0 ? 'bad' : 'default' },
      {
        label: 'Errors',
        value:
          detector.consecutiveErrors > 1
            ? `${detector.errors} · ${detector.consecutiveErrors} in a row`
            : String(detector.errors),
        tone: detector.errors > 0 ? 'bad' : 'default',
      },
    ]
    if (detector.lastError) rows.push({ label: 'Last error', value: detector.lastError, tone: 'bad' })
    if (detector.memoryMB !== null || detector.tensors !== null) {
      rows.push({
        label: 'TF memory at error',
        value: `${detector.memoryMB ?? '--'} MB · ${detector.tensors ?? '--'} tensors`,
        tone: 'muted',
      })
    }
    sections.push({ title: 'Detector', rows })
  }

  sections.push({
    title: 'Pipeline',
    note: `since ${new Date(tally.activatedAt).toLocaleTimeString()}`,
    rows: [
      { label: 'Seen', value: String(tally.detectionsSeen) },
      {
        label: 'Clean fail',
        value: formatRate(tally.cleaningFailures, tally.cleaningCompleted),
        tone: rateTone(tally.cleaningFailures, tally.cleaningCompleted),
      },
      { label: 'Clean mean', value: formatMean(tally.cleaningMsTotal, tally.cleaningCompleted) },
      {
        label: 'Recog fail',
        value: formatRate(tally.recognitionFailures, tally.recognitionCompleted),
        tone: rateTone(tally.recognitionFailures, tally.recognitionCompleted),
      },
      { label: 'Recog mean', value: formatMean(tally.recognitionMsTotal, tally.recognitionCompleted) },
      { label: 'Recognized', value: String(tally.recognitionCompleted - tally.recognitionFailures) },
      { label: input.registrationLabel ?? 'Registered', value: String(tally.registrations) },
    ],
  })

  return sections
}

/**
 * The five numbers that fit on one line: what the collapsed scanner panel shows
 * so the camera frame guide stays visible on a phone. Same maths as the
 * sections, so the strip and the panel never disagree.
 */
export function scanMetricHeadline(input: ScanMetricsInput): MetricRow[] {
  const { tally } = input
  return [
    { label: 'cam', value: formatFps(input.cameraFps) },
    { label: 'det', value: formatFps(input.detectionFps) },
    { label: 'rec', value: formatFps(input.recognitionFps) },
    {
      label: 'clean',
      value: shortRate(tally.cleaningFailures, tally.cleaningCompleted),
      tone: rateTone(tally.cleaningFailures, tally.cleaningCompleted),
    },
    {
      label: 'recog',
      value: shortRate(tally.recognitionFailures, tally.recognitionCompleted),
      tone: rateTone(tally.recognitionFailures, tally.recognitionCompleted),
    },
  ]
}

/** `2/40` — the strip has no room for the percentage, the counts are the honest part. */
function shortRate(part: number, total: number): string {
  return `${part}/${total}`
}
