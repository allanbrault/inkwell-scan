/**
 * Debug-panel metrics: rolling FPS, hash similarity, colour
 * bands, the small formatters used by the panel and stage modal, the
 * per-profile tally, and the row builder both scanning surfaces render.
 */
import { describe, expect, test } from 'bun:test'
import {
  HASH_SIMILARITY_BITS,
  RATE_MIN_SAMPLE,
  RECOGNITION_FPS_WINDOW,
  createDetectorStats,
  createProfileTally,
  formatDuration,
  formatFps,
  formatRate,
  hashSimilarityPercent,
  nearMatchTone,
  rateTone,
  rollingFps,
  scanMetricHeadline,
  scanMetricSections,
  shortDetectionId,
  stageOutcomeKey,
  tallyMeanMs,
  tallyPipelineEntry,
  truncateHash,
  type ScanMetricsInput,
} from './debug-metrics'

describe('rollingFps', () => {
  test('needs at least two samples', () => {
    expect(rollingFps([])).toBe(0)
    expect(rollingFps([1000])).toBe(0)
  })

  test('averages inter-sample intervals', () => {
    expect(rollingFps([0, 200, 400, 600])).toBeCloseTo(5, 5)
    // 100ms then 300ms -> mean 200ms -> 5fps
    expect(rollingFps([0, 100, 400])).toBeCloseTo(5, 5)
  })

  test('only the last `window` intervals count', () => {
    const slowThenFast = [0, 5000, 5100, 5200]
    expect(rollingFps(slowThenFast, 2)).toBeCloseTo(10, 5)
    expect(RECOGNITION_FPS_WINDOW).toBe(10)
  })

  test('degenerate (duplicate / out-of-order) timestamps do not divide by zero', () => {
    expect(rollingFps([500, 500, 500])).toBe(0)
  })
})

describe('hashSimilarityPercent', () => {
  test('(1 - d/512) * 100 over the 512-bit dual comparison', () => {
    expect(HASH_SIMILARITY_BITS).toBe(512)
    expect(hashSimilarityPercent(0)).toBe(100)
    expect(hashSimilarityPercent(256)).toBe(50)
    expect(hashSimilarityPercent(51.2)).toBeCloseTo(90, 5)
  })

  test('clamps out-of-range distances', () => {
    expect(hashSimilarityPercent(1000)).toBe(0)
    expect(hashSimilarityPercent(-5)).toBe(0)
    expect(hashSimilarityPercent(Number.NaN)).toBe(0)
  })
})

describe('nearMatchTone', () => {
  test('85+/75+/below colour bands', () => {
    expect(nearMatchTone(92)).toBe('good')
    expect(nearMatchTone(85)).toBe('good')
    expect(nearMatchTone(84.9)).toBe('warn')
    expect(nearMatchTone(75)).toBe('warn')
    expect(nearMatchTone(74.9)).toBe('poor')
  })
})

describe('formatters', () => {
  test('formatDuration switches to seconds past 1s', () => {
    expect(formatDuration(undefined)).toBe('--')
    expect(formatDuration(Number.NaN)).toBe('--')
    expect(formatDuration(12.4)).toBe('12 ms')
    expect(formatDuration(1240)).toBe('1.24 s')
  })

  test('shortDetectionId keeps the last six characters', () => {
    expect(shortDetectionId('detection-1712345678-abcdef')).toBe('abcdef')
    expect(shortDetectionId('abc')).toBe('abc')
    expect(shortDetectionId(null)).toBe('--')
  })

  test('truncateHash caps at 64 characters', () => {
    expect(truncateHash('a'.repeat(64))).toHaveLength(64)
    expect(truncateHash('a'.repeat(128))).toBe(`${'a'.repeat(64)}...`)
    expect(truncateHash(undefined)).toBe('--')
  })
})

describe('profile tally', () => {
  test('starts empty for the given profile', () => {
    const tally = createProfileTally('scan-default', 1000)
    expect(tally).toEqual({
      profileId: 'scan-default',
      activatedAt: 1000,
      detectionsSeen: 0,
      registrations: 0,
      cleaningCompleted: 0,
      cleaningFailures: 0,
      cleaningMsTotal: 0,
      recognitionCompleted: 0,
      recognitionFailures: 0,
      recognitionMsTotal: 0,
    })
    expect(tallyMeanMs(tally.cleaningMsTotal, tally.cleaningCompleted)).toBe(0)
  })

  test('counts each terminal stage once per detection and returns the same object when nothing changed', () => {
    const tally = createProfileTally('seg-rooms-640', 0)
    const seen = {}
    // A detection is counted as seen the first time it is folded, terminal
    // stage or not: the denominator has to include the ones still in flight,
    // or a stalled pipeline reads as a perfect one.
    const pending = tallyPipelineEntry(
      tally,
      { cleaning: { status: 'processing' }, recognition: { status: 'pending' } },
      seen,
    )
    expect(pending).not.toBe(tally)
    expect(pending.detectionsSeen).toBe(1)
    expect(pending.cleaningCompleted).toBe(0)
    // ...and only that first time.
    expect(
      tallyPipelineEntry(
        pending,
        { cleaning: { status: 'processing' }, recognition: { status: 'pending' } },
        seen,
      ),
    ).toBe(pending)

    const cleaned = tallyPipelineEntry(
      pending,
      { cleaning: { status: 'success', durationMs: 8 }, recognition: { status: 'processing' } },
      seen,
    )
    expect(cleaned).not.toBe(pending)
    expect(cleaned.detectionsSeen).toBe(1)
    expect(cleaned.cleaningCompleted).toBe(1)
    expect(cleaned.cleaningMsTotal).toBe(8)
    expect(cleaned.recognitionCompleted).toBe(0)

    // The same entry re-observed with the same statuses adds nothing.
    const again = tallyPipelineEntry(
      cleaned,
      { cleaning: { status: 'success', durationMs: 8 }, recognition: { status: 'processing' } },
      seen,
    )
    expect(again).toBe(cleaned)

    const recognized = tallyPipelineEntry(
      cleaned,
      { cleaning: { status: 'success', durationMs: 8 }, recognition: { status: 'failed', durationMs: 30 } },
      seen,
    )
    expect(recognized.recognitionCompleted).toBe(1)
    expect(recognized.recognitionFailures).toBe(1)
    expect(recognized.recognitionMsTotal).toBe(30)
    expect(recognized.cleaningCompleted).toBe(1)
  })

  test('a retry of the same detection is a new attempt: three failures then a success read 3/4', () => {
    // The room revalidates a stationary detection under one id; each pass
    // re-enters `processing` and bumps `attempts`. Keyed on status alone the
    // repeated 'failed' would collapse into one.
    let tally = createProfileTally('room-manager', 0)
    const seen = {}
    const cleaned = { status: 'success' as const, durationMs: 5, attempts: 1 }
    for (const attempts of [1, 2, 3]) {
      tally = tallyPipelineEntry(
        tally,
        { cleaning: cleaned, recognition: { status: 'failed', durationMs: 40, attempts } },
        seen,
      )
    }
    // ...re-observed between attempts (status unchanged, attempts unchanged): nothing.
    const before = tally
    tally = tallyPipelineEntry(
      tally,
      { cleaning: cleaned, recognition: { status: 'failed', durationMs: 40, attempts: 3 } },
      seen,
    )
    expect(tally).toBe(before)
    tally = tallyPipelineEntry(
      tally,
      { cleaning: cleaned, recognition: { status: 'success', durationMs: 60, attempts: 4 } },
      seen,
    )
    expect(tally.recognitionCompleted).toBe(4)
    expect(tally.recognitionFailures).toBe(3)
    expect(tally.recognitionMsTotal).toBe(180)
    // Cleaning succeeded once and was only re-observed.
    expect(tally.cleaningCompleted).toBe(1)
    expect(tally.detectionsSeen).toBe(1)
    expect(stageOutcomeKey({ status: 'failed', attempts: 2 })).toBe('failed@2')
    expect(stageOutcomeKey({ status: 'success' })).toBe('success@0')
  })

  test('a failed cleaning counts as a completion and a failure; missing durations count as 0 ms', () => {
    const tally = tallyPipelineEntry(
      createProfileTally('scan-default', 0),
      { cleaning: { status: 'failed' }, recognition: { status: 'pending' } },
      {},
    )
    expect(tally.cleaningCompleted).toBe(1)
    expect(tally.cleaningFailures).toBe(1)
    expect(tally.cleaningMsTotal).toBe(0)
    expect(tally.detectionsSeen).toBe(1)
  })

  test('means are per completed stage', () => {
    let tally = createProfileTally('scan-default', 0)
    tally = tallyPipelineEntry(
      tally,
      { cleaning: { status: 'success', durationMs: 10 }, recognition: { status: 'success', durationMs: 100 } },
      {},
    )
    tally = tallyPipelineEntry(
      tally,
      { cleaning: { status: 'success', durationMs: 30 }, recognition: { status: 'failed', durationMs: 50 } },
      {},
    )
    expect(tallyMeanMs(tally.cleaningMsTotal, tally.cleaningCompleted)).toBe(20)
    expect(tallyMeanMs(tally.recognitionMsTotal, tally.recognitionCompleted)).toBe(75)
  })
})

describe('rates', () => {
  test('formatRate always shows the counts, and no percentage over an empty sample', () => {
    expect(formatRate(0, 0)).toBe('0 / 0')
    expect(formatRate(2, 40)).toBe('2 / 40 · 5.0%')
    expect(formatRate(1, 3)).toBe('1 / 3 · 33.3%')
  })

  test('rateTone is muted below the minimum sample, then banded', () => {
    expect(RATE_MIN_SAMPLE).toBe(10)
    // 1 in 3 would be red as a verdict; as a sample it is nothing yet.
    expect(rateTone(1, 3)).toBe('muted')
    expect(rateTone(9, 9)).toBe('muted')
    expect(rateTone(0, 10)).toBe('good')
    expect(rateTone(0.9, 10)).toBe('good')
    expect(rateTone(1, 10)).toBe('warn')
    expect(rateTone(2, 10)).toBe('warn')
    expect(rateTone(3, 10)).toBe('bad')
    expect(rateTone(5, 10, { warn: 0.2, bad: 0.5 })).toBe('bad')
    expect(rateTone(4, 10, { warn: 0.2, bad: 0.5 })).toBe('warn')
  })

  test('formatFps hides a zero reading', () => {
    expect(formatFps(0)).toBe('--')
    expect(formatFps(4.96)).toBe('5.0')
  })
})

describe('scanMetricSections', () => {
  const base = (): ScanMetricsInput => ({
    profileId: 'scan-default',
    backend: 'webgpu',
    detectorReady: true,
    cameraFps: 30,
    detectionFps: 4.8,
    detectionCadence: 5,
    recognitionFps: 2,
    liveDetections: 1,
    detector: null,
    tally: createProfileTally('scan-default', 0),
  })
  const row = (sections: ReturnType<typeof scanMetricSections>, title: string, label: string) => {
    const section = sections.find((s) => s.title === title)
    if (!section) throw new Error(`no section ${title}`)
    const found = section.rows.find((r) => r.label === label)
    if (!found) throw new Error(`no row ${label} in ${title}`)
    return found
  }

  test('Live and Pipeline are always there; Detector only once stats were read', () => {
    const without = scanMetricSections(base())
    expect(without.map((s) => s.title)).toEqual(['Live', 'Pipeline'])
    const withStats = scanMetricSections({ ...base(), detector: createDetectorStats(200, 0) })
    expect(withStats.map((s) => s.title)).toEqual(['Live', 'Detector', 'Pipeline'])
  })

  test('the live block carries the profile, the backend and the FPS readings', () => {
    const sections = scanMetricSections(base())
    expect(row(sections, 'Live', 'Profile').value).toBe('scan-default')
    expect(row(sections, 'Live', 'Backend')).toEqual({ label: 'Backend', value: 'webgpu', tone: 'default' })
    expect(row(sections, 'Live', 'Camera FPS').value).toBe('30.0')
    expect(row(sections, 'Live', 'Detection FPS').value).toBe('4.8')
    // Cadence is the schedule, FPS what came back: a stall reads 5.0 / --.
    expect(row(sections, 'Live', 'Cadence').value).toBe('5.0')
    expect(row(scanMetricSections({ ...base(), detectionFps: 0 }), 'Live', 'Detection FPS').value).toBe('--')
    expect(row(sections, 'Live', 'In frame').value).toBe('1')
    // WASM is a fallback whoever reads the panel should notice; no backend yet reads as not
    // loaded (idle or loading — the surface's status line says which).
    expect(row(scanMetricSections({ ...base(), backend: 'wasm' }), 'Live', 'Backend').tone).toBe('warn')
    expect(
      row(scanMetricSections({ ...base(), backend: null, detectorReady: false }), 'Live', 'Backend').value,
    ).toBe('not loaded')
  })

  test('failure rates are counts beside the percentage, coloured by sample size', () => {
    const tally = {
      ...createProfileTally('scan-default', 0),
      detectionsSeen: 12,
      cleaningCompleted: 12,
      cleaningFailures: 1,
      cleaningMsTotal: 120,
      recognitionCompleted: 11,
      recognitionFailures: 4,
      recognitionMsTotal: 1100,
      registrations: 5,
    }
    const sections = scanMetricSections({ ...base(), tally })
    expect(row(sections, 'Pipeline', 'Seen').value).toBe('12')
    expect(row(sections, 'Pipeline', 'Clean fail')).toEqual({
      label: 'Clean fail',
      value: '1 / 12 · 8.3%',
      tone: 'good',
    })
    expect(row(sections, 'Pipeline', 'Clean mean').value).toBe('10 ms')
    expect(row(sections, 'Pipeline', 'Recog fail')).toEqual({
      label: 'Recog fail',
      value: '4 / 11 · 36.4%',
      tone: 'bad',
    })
    expect(row(sections, 'Pipeline', 'Recog mean').value).toBe('100 ms')
    // Recognized = completed - failed, never a separate counter that could drift.
    expect(row(sections, 'Pipeline', 'Recognized').value).toBe('7')
    expect(row(sections, 'Pipeline', 'Registered').value).toBe('5')
    // The room calls a registration an assignment.
    expect(
      scanMetricSections({ ...base(), tally, registrationLabel: 'Assigned' })
        .find((s) => s.title === 'Pipeline')!
        .rows.map((r) => r.label),
    ).toContain('Assigned')
  })

  test('the detector block reads the worker counters, flagging stalls and errors', () => {
    const detector = {
      ...createDetectorStats(200, 0),
      framesSent: 50,
      framesReturned: 48,
      emptyFrames: 10,
      detectionsTotal: 60,
      inferenceMsTotal: 4800,
      lastInferenceMs: 90,
      slowFrames: 3,
    }
    const sections = scanMetricSections({ ...base(), detector })
    expect(row(sections, 'Detector', 'Frames').value).toBe('48 / 50')
    expect(row(sections, 'Detector', 'Round trip').value).toBe('100 ms')
    expect(row(sections, 'Detector', 'Last').value).toBe('90 ms')
    expect(row(sections, 'Detector', 'Slow (>200 ms)')).toEqual({
      label: 'Slow (>200 ms)',
      value: '3 / 48 · 6.3%',
      tone: 'good',
    })
    expect(row(sections, 'Detector', 'Empty').value).toBe('10 / 48 · 20.8%')
    expect(row(sections, 'Detector', 'Timeouts').tone).toBe('default')
    expect(row(sections, 'Detector', 'Errors')).toEqual({ label: 'Errors', value: '0', tone: 'default' })
    expect(sections.find((s) => s.title === 'Detector')!.rows.map((r) => r.label)).not.toContain('Last error')

    const failing = scanMetricSections({
      ...base(),
      detector: {
        ...detector,
        timeouts: 2,
        errors: 3,
        consecutiveErrors: 3,
        lastError: 'Error during model inference: boom',
        memoryMB: 42.5,
        tensors: 17,
      },
    })
    expect(row(failing, 'Detector', 'Timeouts')).toEqual({ label: 'Timeouts', value: '2', tone: 'bad' })
    expect(row(failing, 'Detector', 'Errors')).toEqual({ label: 'Errors', value: '3 · 3 in a row', tone: 'bad' })
    expect(row(failing, 'Detector', 'Last error').value).toBe('Error during model inference: boom')
    expect(row(failing, 'Detector', 'TF memory at error').value).toBe('42.5 MB · 17 tensors')
  })

  test('before the first reply or completion every mean reads --, not a fake 0 ms', () => {
    const sections = scanMetricSections({ ...base(), detector: createDetectorStats(200, 0) })
    expect(row(sections, 'Detector', 'Last').value).toBe('--')
    expect(row(sections, 'Detector', 'Round trip').value).toBe('--')
    expect(row(sections, 'Pipeline', 'Clean mean').value).toBe('--')
    expect(row(sections, 'Pipeline', 'Recog mean').value).toBe('--')
  })
})

describe('scanMetricHeadline', () => {
  test('five short rows from the same numbers as the sections', () => {
    const tally = {
      ...createProfileTally('scan-default', 0),
      cleaningCompleted: 20,
      cleaningFailures: 1,
      recognitionCompleted: 19,
      recognitionFailures: 6,
    }
    const rows = scanMetricHeadline({
      profileId: 'scan-default',
      backend: 'webgpu',
      detectorReady: true,
      cameraFps: 29.97,
      detectionFps: 0,
      detectionCadence: 5,
      recognitionFps: 1.5,
      liveDetections: 0,
      detector: null,
      tally,
    })
    expect(rows).toEqual([
      { label: 'cam', value: '30.0' },
      { label: 'det', value: '--' },
      { label: 'rec', value: '1.5' },
      { label: 'clean', value: '1/20', tone: 'good' },
      { label: 'recog', value: '6/19', tone: 'bad' },
    ])
  })
})
